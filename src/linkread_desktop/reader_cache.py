"""Disposable offline caches; archived documents remain the source of truth."""

from functools import lru_cache
from hashlib import sha256
from importlib.resources import files
import json
import os
from pathlib import Path
import sys

from . import __version__
from .covers import COVER_FILENAMES
from .errors import LinkReadError
from .fs_safe import is_regular_file, open_regular_fd, read_regular_file
from .storage import write_text
from .user_highlights import USER_HIGHLIGHTS_FILENAME


# Bump when a packaged metadata/renderer algorithm changes without asset changes.
CACHE_VERSION = 29
READER_MANIFEST = ".reader-cache.json"
LIBRARY_INDEX = ".library-index.json"
INDEX_VERSION = 29
_DERIVED = {".reader.html", READER_MANIFEST}
# macOS <sys/stat.h> SF_DATALESS: iCloud Drive File Provider placeholder file.
_MACOS_SF_DATALESS = 0x40000000
_RENDER_RELEVANT_MODULES = frozenset({
    "__init__.py",
    "ai/models.py",
    "archive_manifest.py",
    "article_details.py",
    "article_state.py",
    "covers.py",
    "errors.py",
    "fs_safe.py",
    "links.py",
    "models.py",
    "quotes.py",
    "reader_cache.py",
    "reading_preferences.py",
    "source_notes.py",
    "storage.py",
    "translation.py",
    "user_highlights.py",
})


def library_tags(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(tag.strip() for tag in value if isinstance(tag, str) and tag.strip()))[:4]


def _is_archive_input_name(name: str, *, reader: bool = False) -> bool:
    if name == USER_HIGHLIGHTS_FILENAME:
        return reader
    if name in _DERIVED or name == ".article-chat.json" or name.startswith(".linkread-"):
        return False
    if name == "mindmap-links.json" or name.endswith(".mindmap-links.json"):
        return False
    return Path(name).suffix in {".json", ".md", ".html"} or name in COVER_FILENAMES


def materialize_dataless_archive(folder: Path) -> bool:
    """Trigger on-demand download of macOS iCloud Drive dataless archive files.

    On modern macOS (File Provider iCloud Drive), synced files appear under their
    real names with SF_DATALESS set until first read; reading them materializes
    the data and updates st_ctime_ns/st_ino. Materializing before capturing the
    pre-render archive signature avoids false concurrent-update errors on first open.
    """
    if sys.platform != "darwin" or folder.is_symlink() or not folder.is_dir():
        return False
    materialized = False
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                if not _is_archive_input_name(entry.name, reader=True):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if not is_regular_file(info):
                    continue
                if not (getattr(info, "st_flags", 0) & _MACOS_SF_DATALESS):
                    continue
                try:
                    fd = open_regular_fd(Path(entry.path))
                    try:
                        os.read(fd, 1)
                        materialized = True
                    finally:
                        os.close(fd)
                except OSError:
                    continue
    except OSError:
        return materialized
    return materialized


def archive_signature(folder: Path, *, reader: bool = False) -> str:
    """Detect changed content, atomic replacement and new/deleted sidecars cheaply.

    ctime/inode accompany mtime and size: an editor preserving mtime or replacing
    a same-sized file must still invalidate cached metadata. No symlink is read.
    """
    if folder.is_symlink() or not folder.is_dir():
        raise LinkReadError("The article archive folder is unavailable")
    rows = []
    info = folder.stat()
    rows.append(["/", info.st_dev, info.st_ino])
    with os.scandir(folder) as entries:
        for entry in entries:
            if not _is_archive_input_name(entry.name, reader=reader):
                continue
            # On Windows, DirEntry.stat does not fill in the volume or file ID.
            info = os.lstat(entry.path) if os.name == "nt" else entry.stat(follow_symlinks=False)
            if not is_regular_file(info):
                raise LinkReadError("The article data file is unavailable")
            rows.append([entry.name, info.st_dev, info.st_ino, info.st_size,
                         info.st_mtime_ns, info.st_ctime_ns, info.st_mode])
    return sha256(json.dumps(sorted(rows), separators=(",", ":")).encode()).hexdigest()


@lru_cache(maxsize=1)
def implementation_signature() -> str:
    """Invalidate on shipped reader assets, Python sources or format changes.

    Resources work in editable installs and frozen sidecars. Frozen builds whose
    Python sources are not resources use CACHE_VERSION for algorithm changes.
    """
    digest = sha256(f"linkread-cache:{CACHE_VERSION}:{__version__}".encode())

    def visit(root, prefix=""):
        for entry in sorted(root.iterdir(), key=lambda item: item.name):
            name = prefix + entry.name
            if entry.is_dir():
                if entry.name != "__pycache__":
                    visit(entry, name + "/")
            elif entry.name.endswith((".html", ".js", ".css", ".LICENSE.txt")):
                digest.update(name.encode())
                digest.update(entry.read_bytes())
            elif entry.name.endswith(".py") and (name.startswith("renderers/") or name in _RENDER_RELEVANT_MODULES):
                digest.update(name.encode())
                digest.update(entry.read_bytes())

    visit(files(__package__))
    return digest.hexdigest()


def read_cache(path: Path, *, limit: int) -> dict | None:
    """Bad or interrupted caches are ignored, never treated as missing articles."""
    try:
        value = json.loads(read_regular_file(path, limit).decode("utf-8"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError, RecursionError):
        return None


def save_cache(path: Path, value: dict) -> None:
    """Failure to save optional acceleration metadata must not block reading."""
    if path.is_symlink():
        return
    try:
        write_text(path, json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")
    except OSError:
        pass


def reader_cache_paths(article: Path, cache_dir: Path | None = None) -> tuple[Path, Path]:
    """Return (html_path, manifest_path) for an article's disposable reader cache."""
    if cache_dir is None:
        return article.with_name(".reader.html"), article.with_name(READER_MANIFEST)
    readers_root = cache_dir / "readers"
    article_hash = sha256(article.parent.name.encode("utf-8")).hexdigest()
    folder = readers_root / article_hash
    if cache_dir.is_symlink() or readers_root.is_symlink() or folder.is_symlink():
        raise LinkReadError("The reading cache path is unavailable")
    return folder / "reader.html", folder / READER_MANIFEST


def cached_reader(article: Path, signature: str, *, reading_signature: str = "",
                  cache_dir: Path | None = None) -> dict | None:
    cached, manifest_path = reader_cache_paths(article, cache_dir)
    if cached.is_symlink():
        raise LinkReadError("The reading cache path is unavailable")
    manifest = read_cache(manifest_path, limit=16384)
    if (not manifest or manifest.get("version") != CACHE_VERSION
            or manifest.get("inputs") != signature
            or manifest.get("implementation") != implementation_signature()
            or manifest.get("reading", "") != reading_signature
            or not isinstance(manifest.get("readingKey"), str)
            or not manifest["readingKey"] or len(manifest["readingKey"]) > 512):
        return None
    try:
        # Validate the materialized file too: a truncated/edited cache is rebuilt.
        digest = sha256()
        with os.fdopen(open_regular_fd(cached), "rb") as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != manifest.get("sha256"):
            return None
    except OSError:
        return None
    return {"revision": digest.hexdigest()[:20], "readingKey": manifest["readingKey"]}


def remember_reader(article: Path, signature: str, html: str, reading_key: str, *,
                    reading_signature: str = "", cache_dir: Path | None = None) -> dict:
    _, manifest_path = reader_cache_paths(article, cache_dir)
    digest = sha256(html.encode("utf-8")).hexdigest()
    save_cache(manifest_path, {
        "version": CACHE_VERSION, "inputs": signature,
        "implementation": implementation_signature(), "reading": reading_signature,
        "sha256": digest,
        "readingKey": reading_key,
    })
    return {"revision": digest[:20], "readingKey": reading_key}
