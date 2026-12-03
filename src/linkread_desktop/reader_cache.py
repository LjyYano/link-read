"""Disposable offline caches; archived documents remain the source of truth."""

from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from hashlib import sha256
from importlib.resources import files
import json
import os
from pathlib import Path
import sys

from . import __version__
from .archive_manifest import LEGACY_ARTICLE_FILENAME, MANIFEST_FILENAME
from .article_details import DETAILS_FILENAME
from .article_state import CHAT_FILENAME, STATE_FILENAME, USER_HIGHLIGHTS_FILENAME
from .covers import COVER_FILENAMES, MAX_EMBEDDED_COVER_BYTES
from .errors import LinkReadError
from .fs_safe import is_regular_file, open_regular_fd, read_regular_file
from .storage import write_text


# Bump when a packaged renderer algorithm changes without asset changes.
CACHE_VERSION = 29
READER_MANIFEST = ".reader-cache.json"
LIBRARY_INDEX = ".library-index.json"
INDEX_VERSION = 31
_DERIVED = {".reader.html", READER_MANIFEST}
_LIBRARY_INPUTS = COVER_FILENAMES | {
    MANIFEST_FILENAME, LEGACY_ARTICLE_FILENAME, "transcript.json", "note.json", "note-polished.json",
    "catalog.json", "article.json", DETAILS_FILENAME, STATE_FILENAME,
}
_LIBRARY_MODULES = (
    "archive_manifest.py", "article_details.py", "article_state.py", "covers.py", "links.py", "models.py",
    "reader_cache.py", "renderers/catalog.py", "renderers/formatting.py", "renderers/reading_state.py",
    "renderers/site.py",
)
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
    if name in _DERIVED or name in (CHAT_FILENAME, ".performance.json") or name.startswith(".linkread-"):
        return False
    if name == "mindmap-links.json" or name.endswith(".mindmap-links.json"):
        return False
    return Path(name).suffix in {".json", ".md", ".html"} or name in COVER_FILENAMES


def materialize_dataless_archive(folder: Path) -> bool:
    """Hydrate reader inputs concurrently before loading the archive."""
    if sys.platform != "darwin" or folder.is_symlink() or not folder.is_dir():
        return False
    targets = []
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                if (entry.name in (MANIFEST_FILENAME, LEGACY_ARTICLE_FILENAME)
                        or not _is_archive_input_name(entry.name, reader=True)):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if not is_regular_file(info):
                    continue
                if not (getattr(info, "st_flags", 0) & _MACOS_SF_DATALESS):
                    continue
                if entry.name in COVER_FILENAMES and info.st_size > MAX_EMBEDDED_COVER_BYTES:
                    continue
                targets.append(Path(entry.path))
    except OSError:
        pass
    if not targets:
        return False

    def materialize(path: Path) -> bool:
        try:
            with os.fdopen(open_regular_fd(path), "rb", buffering=0) as stream:
                os.read(stream.fileno(), 1)
            return True
        except OSError:
            return False

    with ThreadPoolExecutor(max_workers=min(6, len(targets))) as executor:
        return any(list(executor.map(materialize, targets)))


def is_icloud_drive_path(folder: Path) -> bool:
    if sys.platform != "darwin":
        return False
    root = Path.home() / "Library" / "Mobile Documents" / "com~apple~CloudDocs"
    return root in Path(os.path.normpath(folder)).parents


def archive_signature(folder: Path, *, reader: bool = False) -> str:
    """Fingerprint archive inputs with metadata that survives iCloud hydration."""
    return _input_signature(folder, reader=reader)


def library_entry_signature(folder: Path) -> str:
    """Fingerprint the files that affect one bookshelf entry."""
    return _input_signature(folder, library_entry=True)


def _input_signature(folder: Path, *, reader: bool = False, library_entry: bool = False) -> str:
    if folder.is_symlink() or not folder.is_dir():
        raise LinkReadError("The article archive folder is unavailable")
    rows = []
    icloud = is_icloud_drive_path(folder)
    if not icloud:
        info = folder.stat()
        rows.append(["/", info.st_dev, info.st_ino])
    has_manifest = False
    if reader or library_entry:
        try:
            has_manifest = is_regular_file((folder / MANIFEST_FILENAME).lstat())
        except FileNotFoundError:
            pass
    with os.scandir(folder) as entries:
        for entry in entries:
            name = entry.name
            if has_manifest and name == LEGACY_ARTICLE_FILENAME:
                continue
            if library_entry:
                if name not in _LIBRARY_INPUTS and not name.endswith((".catalog.json", ".article.json")):
                    continue
            elif not _is_archive_input_name(name, reader=reader):
                continue
            # On Windows, DirEntry.stat does not fill in the volume or file ID.
            info = os.lstat(entry.path) if os.name == "nt" else entry.stat(follow_symlinks=False)
            if not is_regular_file(info):
                raise LinkReadError("The article data file is unavailable")
            if icloud or (library_entry and name in COVER_FILENAMES):
                rows.append([name, info.st_size, info.st_mtime_ns, info.st_mode])
            else:
                rows.append([name, info.st_dev, info.st_ino, info.st_size,
                             info.st_mtime_ns, info.st_ctime_ns, info.st_mode])
    return sha256(json.dumps(sorted(rows), separators=(",", ":")).encode()).hexdigest()


@lru_cache(maxsize=1)
def library_index_signature() -> str:
    """Invalidate bookshelf metadata independently of the reading page."""
    digest = sha256(f"linkread-library-index:{INDEX_VERSION}".encode())
    root = files(__package__)
    for name in _LIBRARY_MODULES:
        module = root.joinpath(*name.split("/"))
        if module.is_file():
            source = module.read_bytes()
            if name == "reader_cache.py":
                source = b"\n".join(line for line in source.splitlines() if not line.startswith(b"CACHE_VERSION ="))
            digest.update(name.encode())
            digest.update(source)
    return digest.hexdigest()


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
