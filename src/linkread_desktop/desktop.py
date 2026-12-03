"""JSON Lines interface between the desktop app and its bundled backend."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, nullcontext
from dataclasses import asdict
from hashlib import sha256
import json
import os
import shutil
import signal
import sys
from pathlib import Path
import stat
from threading import Lock, Thread
import time
from typing import TYPE_CHECKING
from urllib.parse import urlsplit
from uuid import uuid4

from .archive_manifest import (
    LEGACY_ARTICLE_FILENAME, MANIFEST_FILENAME, PUBLISHED_MARKER_NAMES, published_article_marker,
)
from .article_state import (
    CHAT_FILENAME, USER_HIGHLIGHTS_FILENAME, archive_mutation, patch_reading_state, reading_state, save_reading_state,
)
from .article_details import DETAILS_FILENAME, detail_value, linked_source_value, read_article_details, save_article_details
from .covers import (
    copy_local_cover, cover_source, display_thumbnail, find_local_cover, local_cover_url,
    remove_local_cover, save_cover_bytes,
)

from .errors import LinkReadError, error_context, error_details
from .fs_safe import file_lock, is_regular_file
from .links import SHORT_HOSTS, canonical_link
from .storage import write_bytes, write_text
from .reading_preferences import (
    normalize_reading_preferences, parse_reading_preferences_json, reading_preferences_signature,
)
from .reader_cache import (
    INDEX_VERSION, LIBRARY_INDEX, archive_signature, cached_reader, implementation_signature,
    library_entry_signature, library_index_signature, library_tags, materialize_dataless_archive,
    read_cache, reader_cache_paths, remember_reader, save_cache,
)

if TYPE_CHECKING:
    from .ai.models import NoteDocument
    from .models import SourceInfo, TranscriptDocument
    from .progress import ProgressCallback, ProgressEvent
    from .renderers.subtitles import SubtitleFormat
    from .translation import PageLanguage

# Resolve command-only dependencies on demand, including when callers patch them.
_desktop = sys.modules[__name__]


def __getattr__(name: str):
    if name == "make_provider":
        from .ai.provider import make_provider
        return make_provider
    if name in ("generate_article", "_DEFAULT_GENERATE_ARTICLE", "_run_note"):
        from . import generation
        return getattr(generation, "generate_article" if name == "_DEFAULT_GENERATE_ARTICLE" else name)
    if name in ("video_metadata", "shownotes_metadata"):
        from . import metadata
        return getattr(metadata, name)
    if name == "render_html":
        from .renderers.html import render_html
        return render_html
    if name == "fetch_cover_bytes":
        from .covers import fetch_cover_bytes
        return fetch_cover_bytes
    if name == "load_transcript":
        from .renderers.site import load_transcript
        return load_transcript
    if name in ("load_extras", "load_reading_overview"):
        from .renderers import extras
        return getattr(extras, name)
    if name == "cleanup_stale_previews":
        from .transcript_previews import cleanup_stale_previews
        return cleanup_stale_previews
    if name == "NoteDocument":
        from .ai.models import NoteDocument
        return NoteDocument
    if name in ("SourceInfo", "TranscriptDocument"):
        from . import models
        return getattr(models, name)
    if name == "load_user_highlights":
        from .user_highlights import load_user_highlights
        return load_user_highlights
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


_STAGING_ONLY_NAMES = frozenset({
    CHAT_FILENAME,
    USER_HIGHLIGHTS_FILENAME,
    ".ai-checkpoints",
    ".generation-identity.json",
    ".reader.html",
    ".reader-cache.json",
    ".DS_Store",
})


def _emit(kind: str, **fields: object) -> None:
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False, separators=(",", ":")), flush=True)


def _video_url(source: str) -> str:
    return canonical_link(source)


def _article_path(library: Path, article_id: str) -> Path:
    folder = library / article_id
    if (library.is_symlink() or not library.is_dir()
            or not article_id or article_id.startswith(".") or Path(article_id).name != article_id
            or folder.is_symlink() or not folder.is_dir()):
        raise LinkReadError("Could not find this generated article")
    marker = published_article_marker(folder)
    if marker is None:
        raise LinkReadError("Could not find this generated article")
    return marker


def _article_source(article: Path) -> tuple[Path, TranscriptDocument | NoteDocument, TranscriptDocument]:
    transcript = article.with_name("transcript.json")
    if transcript.is_symlink():
        raise LinkReadError("The original subtitle path is unavailable")
    raw = _desktop.load_transcript(transcript)
    note_path, note = _desktop._run_note(article.parent, raw)
    return (note_path, note, raw) if note is not None else (transcript, raw, raw)


def _article_chat_inputs(library: Path, article_id: str, cache_dir: Path | None):
    from .ai.models import NoteDocument
    from .article_chat import load_article_chat
    from .renderers.site import article_metadata

    with _library_lock(library, cache_dir):
        article = _article_path(library, article_id)
        history = load_article_chat(article.parent)
        try:
            source, document, raw = _article_source(article)
            extras = _desktop.load_extras(source)
            title = article_metadata(document, source, overview=extras.reading)["title"]
        except LinkReadError as exc:
            # Archive validation messages can include a field's raw input.
            raise LinkReadError("Could not read the saved article materials. Check the article and try again",
                                code="article_chat_source_invalid", action="retry") from exc
    return source.parent, raw, document if isinstance(document, NoteDocument) else None, extras, history, title


def _source_metadata(raw: TranscriptDocument) -> dict:
    return _source_info_metadata(raw.source)


def _user_highlights_command(args: argparse.Namespace, library: Path, cache_dir: Path | None) -> None:
    action = args.command.removeprefix("user-highlights-")
    if action == "load":
        article = _article_path(library, args.article_id)
        try:
            article.with_name(USER_HIGHLIGHTS_FILENAME).lstat()
        except FileNotFoundError:
            _emit("user_highlights", articleId=args.article_id, highlights=[])
            return

    from .user_highlights import (
        _add_locked as _add_highlight_locked,
        delete_user_highlight,
        read_highlight_payload,
        update_user_highlight,
    )

    payload = (read_highlight_payload(args.payload_file, update=action == "update")
               if action in ("add", "update") else {})
    highlight = None
    with (nullcontext() if action == "load" else _library_lock(library, cache_dir)):
        if action == "load":
            document = _desktop.load_user_highlights(article.parent)
            if not document.highlights:
                _emit("user_highlights", articleId=args.article_id, highlights=[])
                return
        else:
            article = _article_path(library, args.article_id)
            archive_signature(article.parent)
        try:
            transcript = article.with_name("transcript.json")
            if not is_regular_file(transcript.lstat()):
                raise LinkReadError("The original subtitle path is unavailable")
            raw = _desktop.load_transcript(transcript)
        except (LinkReadError, OSError) as exc:
            raise LinkReadError("Could not read the saved article materials. Check the article and try again") from exc
        if action == "add":
            highlight, document = _add_highlight_locked(article.parent, raw, **payload)
    if action == "update":
        highlight, document = update_user_highlight(article.parent, args.highlight_id, lock_dir=cache_dir, **payload)
    elif action == "delete":
        document = delete_user_highlight(article.parent, args.highlight_id, lock_dir=cache_dir)
    fields = {"highlight": highlight.grounded(raw).model_dump(by_alias=True)} if highlight is not None else {}
    _emit("user_highlights", articleId=args.article_id,
          highlights=[item.grounded(raw).model_dump(by_alias=True) for item in document.highlights], **fields)


def _source_info_metadata(source: SourceInfo) -> dict:
    from .renderers.formatting import source_info_link

    return {
        "title": source.title,
        "platform": source.platform,
        "sourceUrl": source_info_link(source),
        "author": source.author,
        "publishedAt": source.published_at,
        "durationMs": source.duration_ms,
        "thumbnailUrl": display_thumbnail(source),
    }


def _linked_source(folder: Path, source: SourceInfo) -> dict | None:
    """Only imported subtitles borrow the title and cover of a linked source."""
    if source.platform != "local":
        return None
    return (read_article_details(folder) or {}).get("linkedSource")


def _article_record(article: Path, *, archived: tuple[Path, TranscriptDocument | NoteDocument, TranscriptDocument] | None = None) -> dict:
    from .renderers.reading_state import reading_state_key
    from .renderers.site import article_metadata

    transcript = article.with_name("transcript.json")
    if archived is None:
        if not is_regular_file(transcript.lstat()):
            raise LinkReadError("The original subtitle path is unavailable")
        raw = _desktop.load_transcript(transcript)
        source = transcript
        for name in ("note-polished.json", "note.json"):
            path = article.with_name(name)
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if not is_regular_file(info):
                raise LinkReadError(f"The notes path is unavailable: {path}")
            if source == transcript and info.st_size > 0:
                source = path
        has_analysis = source != transcript
    else:
        from .ai.models import NoteDocument

        source, document, raw = archived
        has_analysis = isinstance(document, NoteDocument)
    details = read_article_details(article.parent)
    metadata = article_metadata(raw, source, overview=None, details=details)
    appearance = _source_metadata(raw)
    linked = details.get("linkedSource") if details and raw.source.platform == "local" else None
    if linked:
        appearance.update(sourceUrl=linked["url"], thumbnailUrl=linked["thumbnailUrl"])
    return {
        **appearance,
        "id": article.parent.name,
        "title": metadata["title"],
        "category": metadata["category"],
        "tags": library_tags(metadata["tags"]),
        "hasAnalysis": has_analysis,
        "updatedAt": int(article.stat().st_mtime * 1000),
        "readingKey": reading_state_key(raw),
        "localCover": local_cover_url(article.parent),
        **reading_state(article.parent),
    }


def _article_details_record(article: Path) -> dict:
    from .renderers.catalog import load_catalog, load_user_metadata
    from .renderers.formatting import display_title
    from .renderers.site import article_metadata

    source, document, raw = _article_source(article)
    metadata = article_metadata(document, source, overview=_desktop.load_extras(source).reading)
    generated = load_catalog(source, include_user=False)
    user = load_user_metadata(source)
    details = read_article_details(article.parent)
    linked = details.get("linkedSource") if details and raw.source.platform == "local" else None
    source_title = display_title(raw)
    return {
        "title": metadata["title"], "category": metadata["category"],
        "originalTitle": linked["title"] if linked else source_title,
        "originalCategory": generated.category if generated else "",
        "titleOverridden": details["title"] is not None if details is not None else bool(user.get("title")),
        "categoryOverridden": details["category"] is not None if details is not None else bool(user.get("category")),
        **({
            "linkedSourceUrl": linked["url"],
            "linkedThumbnailUrl": linked["thumbnailUrl"],
            "subtitleTitle": source_title,
        } if linked else {}),
    }


def _library_lock(library: Path, cache_dir: Path | None):
    return archive_mutation(library) if cache_dir is None else archive_mutation(library, lock_dir=cache_dir)


def _get_article_details(library: Path, article_id: str, *, cache_dir: Path | None = None) -> dict:
    _article_path(library, article_id)
    with _library_lock(library, cache_dir):
        article = _article_path(library, article_id)
        archive_signature(article.parent)
        return _article_details_record(article)


def _linked_appearance(url: str) -> dict[str, str]:
    from .pipeline import video_source_key
    from .renderers.formatting import source_info_link

    try:
        preview = _desktop.video_metadata(url)
        resolved = source_info_link(preview.source)
        key = video_source_key(url)
        if not resolved or (key and key != video_source_key(resolved)):
            raise LinkReadError("The source link does not match the returned video information")
        if urlsplit(url).hostname in SHORT_HOSTS and preview.source.platform != "bilibili":
            raise LinkReadError("The Bilibili short link returned a different platform")
        if preview.source.title == preview.source.video_id:
            raise LinkReadError("The source returned no usable title")
        return linked_source_value({
            "url": canonical_link(resolved),
            "title": " ".join(preview.source.title.split())[:300].strip(),
            "thumbnailUrl": preview.thumbnail_url,
            # Remembered so the reading page gives a linked podcast its square cover.
            "platform": preview.source.platform,
        })
    except LinkReadError as exc:
        raise LinkReadError("Could not load the title or cover for this link. Your article details were kept.", code="linked_source_unavailable") from exc


def _update_article_details(library: Path, article_id: str, values: object, *,
                            cache_dir: Path | None = None) -> dict:
    from .renderers.catalog import load_catalog
    from .renderers.formatting import display_title

    if (not isinstance(values, dict) or not {"title", "category"} <= values.keys()
            or values.keys() - {"title", "category", "sourceUrl"}):
        raise LinkReadError("Provide both title and category; use null to restore the original value")
    title = detail_value(values["title"], "title")
    category = detail_value(values["category"], "category")
    _article_path(library, article_id)
    change_link = "sourceUrl" in values
    source_url = values.get("sourceUrl")
    signature = None
    linked = None
    fetched_cover = None
    if change_link and source_url is not None:
        if not isinstance(source_url, str) or len(source_url) > 4096:
            raise LinkReadError("Enter a valid video or podcast episode link.")
        source_url = source_url.strip()
        if source_url:
            source_url = canonical_link(source_url)
            with _library_lock(library, cache_dir):
                article = _article_path(library, article_id)
                if _article_source(article)[2].source.platform != "local":
                    raise LinkReadError("Only local subtitle articles can link a source")
                signature = archive_signature(article.parent)
            linked = _linked_appearance(source_url)
            fetched_cover = _desktop.fetch_cover_bytes(linked.get("thumbnailUrl")) if linked else None

    with _library_lock(library, cache_dir):
        article = _article_path(library, article_id)
        current_signature = archive_signature(article.parent)
        if signature is not None and signature != current_signature:
            raise LinkReadError("This article changed. Reopen Edit details and save again.", code="linked_source_changed")
        archived = _article_source(article)
        source, _, raw = archived
        if change_link and raw.source.platform != "local":
            raise LinkReadError("Only local subtitle articles can link a source")
        if not change_link:
            previous = read_article_details(article.parent)
            linked = previous.get("linkedSource") if previous else None
        generated = load_catalog(source, include_user=False)
        record = _article_record(article, archived=archived)
        # Prepare the response before the atomic write. A later cache rebuild is
        # optional and must not turn a successful save into an apparent failure.
        default_title = linked["title"] if linked else display_title(raw)
        default_category = generated.category if generated else ""
        record.update(title=default_title if title is None else title,
                      category=default_category if category is None else category)
        if change_link:
            original = _source_metadata(raw)
            record.update(sourceUrl=linked["url"] if linked else original["sourceUrl"],
                          thumbnailUrl=linked["thumbnailUrl"] if linked else original["thumbnailUrl"])
        save_article_details(article.parent, title=title, category=category, linked_source=linked)
        if change_link:
            if fetched_cover is not None:
                save_cover_bytes(article.parent, *fetched_cover)
            else:
                remove_local_cover(article.parent)
        record["localCover"] = local_cover_url(article.parent)
        return record


def _article_markdown(library: Path, article_id: str, *, content: str = "full",
                      include_timestamped: bool = True, cache_dir: Path | None = None) -> str:
    from .renderers.markdown import render_markdown
    from .renderers.site import article_metadata
    from .translation import load_edition

    _article_path(library, article_id)
    with _library_lock(library, cache_dir):
        article = _article_path(library, article_id)
        archive_signature(article.parent)
        source, document, raw = _reader_source(article)
        metadata = article_metadata(document, source, overview=_desktop.load_extras(source).reading)
        return render_markdown(document, content=content, include_timestamped=include_timestamped,
                               title=metadata["title"], category=metadata["category"],
                               edition=load_edition(article.parent, raw),
                               user_highlights=_desktop.load_user_highlights(article.parent).highlights)


def _valid_cached_record(record: object, article_id: str) -> bool:
    if not isinstance(record, dict) or record.get("id") != article_id:
        return False
    if set(record) != {"id", "title", "category", "tags", "hasAnalysis", "updatedAt", "isRead", "isStarred",
                       "platform", "sourceUrl", "author", "publishedAt", "durationMs", "thumbnailUrl",
                       "localCover", "readingKey"}:
        return False
    if not isinstance(record["platform"], str) or record["platform"] not in {"local", "youtube", "bilibili", "apple_podcasts"}:
        return False
    if any(type(record[key]) is not bool for key in ("hasAnalysis", "isRead", "isStarred")):
        return False
    if any(not isinstance(record[key], str) for key in ("title", "category")):
        return False
    if record["tags"] != library_tags(record["tags"]):
        return False
    if not isinstance(record["readingKey"], str) or not 0 < len(record["readingKey"]) <= 2048:
        return False
    if any(record[key] is not None and not isinstance(record[key], str)
           for key in ("sourceUrl", "author", "publishedAt", "thumbnailUrl")):
        return False
    local_cover = record["localCover"]
    if local_cover is not None and (
        not isinstance(local_cover, str)
        or not local_cover.startswith("linkread-reader://localhost/cover/")
        or len(local_cover) > 2048
    ):
        return False
    return (type(record["updatedAt"]) is int and record["updatedAt"] >= 0
            and (record["durationMs"] is None
                 or type(record["durationMs"]) is int and record["durationMs"] >= 0))


def _record_digest(record: dict) -> str:
    return sha256(json.dumps(record, sort_keys=True, ensure_ascii=False,
                             separators=(",", ":")).encode()).hexdigest()


def _library_records(library: Path, *, cache_dir: Path | None = None) -> dict:
    """Reparse changed archives only; every list still checks actual membership."""
    if not library.exists():
        return {"articles": [], "unavailable": 0}
    if library.is_symlink() or not library.is_dir():
        raise LinkReadError("The library folder is unavailable")
    if cache_dir is not None and cache_dir.is_symlink():
        raise LinkReadError("The local cache folder is unavailable")
    path = (cache_dir if cache_dir is not None else library) / LIBRARY_INDEX
    implementation = library_index_signature()
    cached = read_cache(path, limit=32 * 1024 * 1024)
    entries = (cached.get("entries") if cached and cached.get("version") == INDEX_VERSION
               and cached.get("implementation") == implementation else None)
    if not isinstance(entries, dict):
        entries = {}
    updated = {}
    unavailable = 0
    misses = []
    for folder in sorted(library.iterdir(), key=lambda item: item.name):
        article_id = folder.name
        if article_id.startswith("."):
            continue
        if folder.is_symlink():
            if any((folder / name).exists() or (folder / name).is_symlink()
                   for name in PUBLISHED_MARKER_NAMES):
                unavailable += 1
            continue
        if not folder.is_dir():
            continue
        if not any((folder / name).exists() or (folder / name).is_symlink()
                   for name in PUBLISHED_MARKER_NAMES):
            continue
        try:
            article = _article_path(library, article_id)
            signature = library_entry_signature(folder)
            previous = entries.get(article_id)
            record = previous.get("record") if isinstance(previous, dict) else None
            if (isinstance(previous, dict) and previous.get("inputs") == signature
                    and _valid_cached_record(record, article_id)
                    and previous.get("digest") == _record_digest(record)):
                updated[article_id] = previous
            else:
                misses.append((article, signature))
        except (LinkReadError, OSError, ValueError):
            unavailable += 1

    def parse_miss(miss: tuple[Path, str]) -> tuple[str, dict | None]:
        article, signature = miss
        article_id = article.parent.name
        try:
            for attempt in range(3):
                record = _article_record(article)
                after = library_entry_signature(article.parent)
                if after == signature:
                    return article_id, {"inputs": after, "record": record, "digest": _record_digest(record)}
                if attempt == 1:
                    time.sleep(0.15)
                signature = after
                article = _article_path(library, article_id)
        except (LinkReadError, OSError, ValueError):
            pass
        return article_id, None

    if len(misses) > 1:
        with ThreadPoolExecutor(max_workers=min(6, len(misses))) as executor:
            parsed = list(executor.map(parse_miss, misses))
    else:
        parsed = [parse_miss(miss) for miss in misses]
    for article_id, entry in parsed:
        if entry is None:
            unavailable += 1
        else:
            updated[article_id] = entry

    index = {"version": INDEX_VERSION, "implementation": implementation, "entries": updated}
    with ExitStack() as stack:
        try:
            stack.enter_context(_library_lock(library, cache_dir))
        except OSError:
            # Read-only archives remain browsable without acceleration metadata.
            pass
        else:
            if index != cached:
                save_cache(path, index)
            _desktop.cleanup_stale_previews(library, cache_dir=cache_dir)
    articles = [updated[key]["record"] for key in sorted(updated)]
    articles.sort(key=lambda item: (item["updatedAt"], item["title"]), reverse=True)
    return {"articles": articles, "unavailable": unavailable}


def _reader_source(article: Path):
    """Use separately refreshed source notes without changing archived transcripts."""
    from .source_notes import with_source_notes

    source, document, raw = _article_source(article)
    document = with_source_notes(document, article.parent)
    raw = with_source_notes(raw, article.parent)
    return source, document, raw


def _preview_record(library: Path, preview_id: str, raw: TranscriptDocument, *,
                    cache_dir: Path | None = None) -> dict:
    from .transcript_previews import preview_folder

    folder = preview_folder(library, preview_id, cache_dir=cache_dir)
    return {**_source_metadata(raw), "id": "preview-" + preview_id, "previewId": preview_id,
            "category": "", "hasAnalysis": False,
            "updatedAt": int((folder / "transcript.json").stat().st_mtime * 1000),
            "isRead": False, "isStarred": False}


def _prepared_reader(article: Path, *, reading: dict | None = None,
                     cache_dir: Path | None = None) -> dict:
    """Reuse a verified current reader; archived JSON remains untouched."""
    normalized_reading = normalize_reading_preferences(reading)
    reading_sig = reading_preferences_signature(normalized_reading)
    signature = archive_signature(article.parent, reader=True)
    previous = cached_reader(article, signature, reading_signature=reading_sig, cache_dir=cache_dir)
    if previous is not None:
        return previous
    cached, _ = reader_cache_paths(article, cache_dir)
    with ExitStack() as stack:
        if cache_dir is not None:
            cached.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if cached.parent.is_symlink():
                raise LinkReadError("The reading cache path is unavailable")
            try:
                stack.enter_context(file_lock(cached.parent / ".reader.lock"))
            except OSError:
                # An unavailable lock must not prevent reusing an existing cache.
                pass
            signature = archive_signature(article.parent, reader=True)
            previous = cached_reader(article, signature, reading_signature=reading_sig, cache_dir=cache_dir)
            if previous is not None:
                return previous
        if materialize_dataless_archive(article.parent):
            signature = archive_signature(article.parent, reader=True)
            previous = cached_reader(article, signature, reading_signature=reading_sig, cache_dir=cache_dir)
            if previous is not None:
                return previous
        return _render_reader(article, cached, signature, normalized_reading, reading_sig, cache_dir=cache_dir)


def _render_reader(article: Path, cached: Path, signature: str, normalized_reading: dict, reading_sig: str, *,
                   cache_dir: Path | None) -> dict:
    from .renderers.reading_state import reading_state_key
    from .renderers.site import article_metadata
    from .translation import load_edition

    for attempt in range(3):
        source, document, raw = _reader_source(article)
        extras = _desktop.load_extras(source)
        metadata = article_metadata(document, source, overview=extras.reading)
        # Only saved covers and saved cover URLs are read here; opening stays offline.
        linked = _linked_source(article.parent, raw.source)
        cover = cover_source(article.parent, linked["thumbnailUrl"] if linked else _source_metadata(raw)["thumbnailUrl"])
        html = _desktop.render_html(document, title=metadata["title"], category=metadata["category"],
                           description=metadata["description"], extras=extras,
                           reading_state=reading_state(article.parent), edition=load_edition(article.parent, raw),
                           cover_url=cover, cover_platform=linked.get("platform") if linked else None,
                           reading_preferences=normalized_reading,
                           user_highlights=_desktop.load_user_highlights(article.parent).highlights)
        after = archive_signature(article.parent, reader=True)
        if after == signature:
            write_text(cached, html)
            return remember_reader(article, signature, html, reading_state_key(document),
                                   reading_signature=reading_sig, cache_dir=cache_dir)
        signature = after
        previous = cached_reader(article, signature, reading_signature=reading_sig, cache_dir=cache_dir)
        if previous is not None:
            return previous
        if attempt == 1:
            time.sleep(0.15)
    raise LinkReadError("The article is being updated. Reopen it later")


def _refresh_shownotes(
    article: Path, *, cookies_from_browser: str | None = None, cookies_file: Path | None = None,
    reading: dict | None = None, cache_dir: Path | None = None,
) -> dict:
    from .pipeline import video_source_key
    from .renderers.formatting import source_info_link
    from .renderers.shownotes import description_html
    from .source_notes import MAX_SOURCE_NOTES_BYTES
    from .workspace import _source_key

    _, _, raw = _article_source(article)
    url = source_info_link(raw.source)
    key = video_source_key(url) if url else None
    if not url or not key:
        raise LinkReadError("This article has no source from which to fetch Shownotes.", code="shownotes_source_missing")
    auth = _youtube_auth_options(url, local_file=False, cookies_from_browser=cookies_from_browser, cookies_file=cookies_file)
    with error_context("shownotes"):
        source = _desktop.shownotes_metadata(url, **auth) if auth else _desktop.shownotes_metadata(url)
    refreshed_url = source_info_link(source)
    if (source.platform != raw.source.platform or not refreshed_url
            or key != video_source_key(refreshed_url)):
        raise LinkReadError("The description did not match this article's source. Existing Shownotes were kept.", code="shownotes_source_mismatch")
    if not source.description or not source.description.strip():
        return {"status": "empty"}
    overlay = article.with_name(".source-metadata.json")
    content = json.dumps({
        "version": 1, "sourceKey": key,
        "description": source.description, "descriptionFormat": source.description_format,
    }, ensure_ascii=False) + "\n"
    if len(content.encode("utf-8")) > MAX_SOURCE_NOTES_BYTES:
        raise LinkReadError("The source description is too large to save. Existing Shownotes were kept.", code="shownotes_too_large")
    if source.description_format == "html" and not description_html(source):
        return {"status": "empty"}
    with _library_lock(article.parent.parent, cache_dir):
        _article_path(article.parent.parent, article.parent.name)
        archive_signature(article.parent)
        if _source_key(_desktop.load_transcript(article.with_name("transcript.json"))) != key:
            raise LinkReadError("The description did not match this article's source. Existing Shownotes were kept.", code="shownotes_source_mismatch")
        write_text(overlay, content)
        return {"status": "updated", **_prepared_reader(article, reading=reading, cache_dir=cache_dir)}



def _resolve_duplicate_source(source: str, *, local_file: bool, session=None) -> tuple[str, str]:
    """Resolve source key and canonical URL (only contacting network for short URLs)."""
    from .extractors.local import extract_local
    from .metadata import canonical_video_url
    from .pipeline import video_source_key
    from .workspace import _source_key

    if local_file:
        path = Path(source)
        if not path.is_absolute() or not path.is_file():
            raise LinkReadError("Subtitle file not found. Select it again.", code="source_missing", stage="extract", action="source")
        document = extract_local(path)
        key = _source_key(document)
        return key, source
    url = _video_url(source)
    if urlsplit(url).hostname in SHORT_HOSTS:
        url = canonical_video_url(url, session=session)
    key = video_source_key(url)
    if key is None:
        raise LinkReadError("The video ID could not be recognized, so duplicates cannot be checked safely")
    return key, url


def _duplicate(source: str, library: Path, *, local_file: bool, session=None) -> dict:
    """Look up an existing completed article using the canonical source key."""
    from .workspace import find_workspace

    key, _ = _resolve_duplicate_source(source, local_file=local_file, session=session)
    folder = find_workspace(library, key) if key else None
    article = None
    if folder is not None and published_article_marker(folder) is not None:
        article = _article_record(_article_path(library, folder.name))
    return {"key": key, "article": article}


def _copy_publishable_archive(source_dir: Path, target_dir: Path) -> None:
    """Copy durable archive files into a same-filesystem staging folder before atomic rename."""
    target_dir.mkdir(parents=False, exist_ok=False)
    for entry in source_dir.iterdir():
        name = entry.name
        if name in _STAGING_ONLY_NAMES or name.startswith(".linkread-"):
            continue
        info = entry.lstat()
        if stat.S_ISLNK(info.st_mode):
            continue
        if stat.S_ISREG(info.st_mode):
            write_bytes(target_dir / name, entry.read_bytes(), replace=True)


def _recover_backups(library: Path, *, cache_dir: Path | None = None) -> None:
    """Repair an interrupted two-rename publication on the next sidecar start."""
    if not library.is_dir() or library.is_symlink():
        return
    backups = library / ".linkread-backups"
    has_backups = backups.is_dir() and not backups.is_symlink()
    orphans = [
        entry for entry in library.iterdir()
        if entry.name.startswith(".linkread-publish-") and not entry.is_symlink() and entry.is_dir()
    ]
    if not has_backups and not orphans:
        return
    with _library_lock(library, cache_dir):
        if backups.is_dir() and not backups.is_symlink():
            for backup in backups.iterdir():
                if backup.is_symlink() or not backup.is_dir():
                    continue
                target = library / backup.name
                if not target.exists() and not target.is_symlink():
                    backup.rename(target)
                # Keep already published articles. A remaining backup is not removed
                # here: the user may inspect it if a power loss happened after swap.
        for entry in library.iterdir():
            if entry.name.startswith(".linkread-publish-") and not entry.is_symlink() and entry.is_dir():
                shutil.rmtree(entry, ignore_errors=True)


def _publish_replacement(generated: Path, library: Path, *, cache_dir: Path | None = None) -> Path:
    """Install only a fully generated article; restore the old one on error."""
    if library.is_symlink() or not library.is_dir():
        raise LinkReadError("The library folder is unavailable")
    with _library_lock(library, cache_dir):
        return _publish_replacement_locked(generated, library, separate_cache=cache_dir is not None)


def _publish_replacement_locked(generated: Path, library: Path, *, separate_cache: bool = False) -> Path:
    from .article_chat import preserve_article_chat
    from .user_highlights import preserve_user_highlights
    from .workspace import _source_key, find_workspace

    if generated.name not in PUBLISHED_MARKER_NAMES:
        raise LinkReadError("The generated article file is unavailable")
    _article_path(generated.parent.parent, generated.parent.name)
    archive_signature(generated.parent)
    raw = _desktop.load_transcript(generated.parent / "transcript.json")
    key = _source_key(raw)
    previous = find_workspace(library, key)
    destination = previous or library / generated.parent.name
    if generated.parent.resolve() == destination.resolve():
        raise LinkReadError("Regenerating must use a separate staging folder. The existing article was kept")
    publish_source = generated.parent
    temp_publish: Path | None = None
    if separate_cache:
        temp_publish = library / f".linkread-publish-{uuid4().hex}"
        try:
            _copy_publishable_archive(generated.parent, temp_publish)
        except BaseException:
            shutil.rmtree(temp_publish, ignore_errors=True)
            raise
        publish_source = temp_publish
    try:
        backup: Path | None = None
        if destination.exists():
            backups = library / ".linkread-backups"
            backups.mkdir(exist_ok=True)
            if backups.is_symlink():
                raise LinkReadError("The library backup folder is unavailable")
            backup = backups / destination.name
            if backup.is_symlink():
                raise LinkReadError("Unprocessed legacy article backups were found. Check the library first")
            if backup.exists():
                # A completed previous swap may only have left a backup if cleanup after
                # rename failed. Remove stale backup only after verifying destination is intact.
                if (destination.is_symlink() or not destination.is_dir()
                        or published_article_marker(destination) is None
                        or not (destination / "transcript.json").is_file()):
                    raise LinkReadError("Unprocessed legacy article backups were found. Check the library first")
                shutil.rmtree(backup)
            archive_signature(destination)
            old_transcript_path = destination / "transcript.json"
            if old_transcript_path.is_symlink():
                raise LinkReadError("The original subtitle path is unavailable")
            old_raw = _desktop.load_transcript(old_transcript_path)
            if _source_key(old_raw) != key:
                raise LinkReadError("The article archive does not match the original subtitles. The existing article was kept")
            try:
                old_marker = published_article_marker(destination)
                old_source, _, _ = _article_source(old_marker) if old_marker is not None else (old_transcript_path, old_raw, old_raw)
            except LinkReadError:
                old_source = old_transcript_path
            new_source, _, _ = _article_source(generated)
            # Preserve every user metadata object, including fields the app does not
            # edit. The GUI overlay remains last in precedence after regeneration.
            inherited = {}
            for path in destination.iterdir():
                if path.name == "article.json" or path.name.endswith(".article.json") or path.name == DETAILS_FILENAME:
                    if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
                        raise LinkReadError("The article details file is unavailable. The existing details were kept")
                    try:
                        text = path.read_text(encoding="utf-8-sig")
                        if not isinstance(json.loads(text), dict):
                            raise ValueError("metadata must be an object")
                    except (OSError, ValueError, RecursionError) as exc:
                        raise LinkReadError("The article details file is invalid. The existing details were kept") from exc
                    inherited[path.name] = text
            read_article_details(destination)  # Do not publish past a corrupt GUI overlay.
            old_named = old_source.with_suffix(".article.json").name
            new_named = new_source.with_suffix(".article.json").name
            if old_named != new_named and old_named in inherited:
                if new_named in inherited:
                    # The new source may already have an inactive legacy sidecar.
                    # Retain its extra fields while carrying the effective values.
                    try:
                        merged = {**json.loads(inherited[new_named]), **json.loads(inherited[old_named])}
                        inherited[new_named] = json.dumps(merged, ensure_ascii=False, indent=2) + "\n"
                    except (ValueError, RecursionError) as exc:
                        raise LinkReadError("The article details could not be inherited. The existing details were kept") from exc
                else:
                    inherited[new_named] = inherited[old_named]
            for name, text in inherited.items():
                target = publish_source / name
                if target.is_symlink() or target.exists() and not target.is_file():
                    raise LinkReadError("The article details target is unavailable. The existing details were kept")
                write_text(target, text)
            save_reading_state(publish_source, reading_state(destination))
            preserve_article_chat(destination, publish_source)
            preserve_user_highlights(destination, publish_source)
            # A regeneration may use older cached subtitles. Keep explicitly fetched
            # source notes, even when that older transcript has a stale description.
            previous_metadata = destination / ".source-metadata.json"
            if previous_metadata.is_file() and not previous_metadata.is_symlink():
                write_text(publish_source / ".source-metadata.json", previous_metadata.read_text(encoding="utf-8"))
            if find_local_cover(publish_source) is None:
                copy_local_cover(destination, publish_source)
            destination.rename(backup)
        try:
            publish_source.rename(destination)
            temp_publish = None
        except OSError:
            if backup is not None and backup.exists() and not destination.exists():
                backup.rename(destination)
            raise
        # The new page is already visible; an old backup cleanup error should not
        # be reported as an unsuccessful generation.
        if backup is not None and backup.exists():
            try:
                shutil.rmtree(backup)
                backups = library / ".linkread-backups"
                if backups.is_dir() and not any(backups.iterdir()):
                    backups.rmdir()
            except OSError:
                pass
        return destination / generated.name
    finally:
        if temp_publish is not None:
            shutil.rmtree(temp_publish, ignore_errors=True)


def _youtube_auth_options(
    source: str, *, local_file: bool, cookies_from_browser: str | None = None, cookies_file: Path | None = None,
) -> dict:
    from .pipeline import video_source_key

    if local_file or not (video_source_key(source) or "").startswith("youtube-"):
        return {}
    options: dict = {}
    if cookies_from_browser:
        options["cookies_from_browser"] = cookies_from_browser
    if cookies_file is not None:
        options["cookies_file"] = cookies_file
    return options


def _download_subtitles(
    source: str, library: Path, *, cookies_from_browser: str | None = None, cookies_file: Path | None = None,
    cache_dir: Path | None = None,
) -> dict:
    from .pipeline import extract as extract_source
    from .renderers.reading_state import reading_state_key
    from .transcript_previews import save_preview
    from .workspace import _source_key

    url = _video_url(source.strip())
    auth = _youtube_auth_options(url, local_file=False, cookies_from_browser=cookies_from_browser, cookies_file=cookies_file)
    with error_context("extract"):
        # Explicitly disable ASR: downloading subtitles must never download audio or incur transcription charges.
        raw = extract_source(url, asr=None, **auth)
    preview_id = save_preview(library, raw, source=url, local_file=False, cache_dir=cache_dir)
    return {
        "previewId": preview_id,
        "source": url,
        "sourceKey": _source_key(raw),
        "readingKey": reading_state_key(raw),
        "language": raw.language,
        "segmentCount": len(raw.segments),
        "metadata": _source_metadata(raw),
    }


def _export_subtitles(library: Path, target_id: str, *, fmt: SubtitleFormat, preview: bool,
                      cache_dir: Path | None = None) -> dict:
    from .renderers.formatting import display_title
    from .renderers.subtitles import render_subtitles
    from .transcript_previews import load_preview

    if preview:
        _, raw = load_preview(library, target_id, cache_dir=cache_dir)
    else:
        _article_path(library, target_id)
        with _library_lock(library, cache_dir):
            article = _article_path(library, target_id)
            _, _, raw = _article_source(article)
    return {
        "text": render_subtitles(raw, fmt),
        "title": display_title(raw),
        "format": fmt,
    }


def _generate_with_replacement(
    source: str, library: Path, progress: ProgressCallback, *,
    local_file: bool, replace: bool, provider, asr: AsrConfig | None = None, page_language: PageLanguage = "original",
    cookies_from_browser: str | None = None, cookies_file: Path | None = None,
    cache_dir: Path | None = None,
) -> Path:
    # Files and videos share the same enrichment, polish and publication pipeline.
    # ASR is irrelevant to subtitle files and must never be invoked for them.
    from .ai.checkpoints import provider_identity
    from .ai.models import NoteDocument
    from .extractors.local import extract_local
    from .progress import report
    from .renderers.site import load_document
    from .workspace import find_workspace

    stage_base = cache_dir if cache_dir is not None else library
    options: dict = {"asr": asr, "asr_cache_dir": stage_base / ".asr"} if asr and not local_file else {}
    options.update(_youtube_auth_options(
        source, local_file=local_file, cookies_from_browser=cookies_from_browser, cookies_file=cookies_file,
    ))
    resolved_url = None
    if not local_file:
        try:
            resolved_url = _resolve_duplicate_source(source, local_file=False)[1]
        except LinkReadError:
            resolved_url = None
    duplicate = _duplicate(resolved_url or source, library, local_file=local_file)
    effective_source = resolved_url or source
    if duplicate["article"] is not None and not replace:
        raise LinkReadError("This article already exists. Confirm regenerating and replacing it")
    # Incomplete runs can leave a valid note.json even without article.html.
    # Never silently reuse an API-generated note when the user now selects Codex.
    identity = provider_identity(provider)
    if page_language != "original":
        identity = {**identity, "pageLanguage": page_language}
        options["page_language"] = page_language
    if not replace and cache_dir is None and provider is not None and duplicate["key"]:
        old_workspace = find_workspace(library, duplicate["key"])
        if old_workspace is not None:
            saved_identity = old_workspace / ".generation-identity.json"
            if saved_identity.is_symlink():
                raise LinkReadError("The model cache configuration file is unavailable", code="cache_invalid")
            if saved_identity.is_file():
                try:
                    recorded_identity = json.loads(saved_identity.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    recorded_identity = None
            else:
                recorded_identity = None
            for name in ("note-polished.json", "note.json"):
                cached_file = old_workspace / name
                if cached_file.is_symlink():
                    raise LinkReadError("The model notes cache is unavailable", code="cache_invalid")
                if cached_file.is_file():
                    cached = load_document(cached_file)
                    if isinstance(cached, NoteDocument) and (cached.provider != provider.name or recorded_identity != identity):
                        report(progress, "provider_switch", "The model configuration changed or the old cache identity cannot be confirmed. A separate version will be generated with the current AI tool")
                        replace = True
                        break
            if local_file and (old_workspace / "transcript.json").is_file():
                if (old_workspace / "transcript.json").is_symlink():
                    raise LinkReadError("The original transcript cache is unavailable", code="cache_invalid")
                if _desktop.load_transcript(old_workspace / "transcript.json") != extract_local(Path(source)):
                    replace = True

    def persisted_progress(event):
        if event.stage == "saved_transcript" and event.work_dir is not None:
            target = Path(event.work_dir) / ".generation-identity.json"
            if target.is_symlink():
                raise LinkReadError("The model cache configuration file is unavailable", code="cache_invalid")
            write_text(target, json.dumps(identity, ensure_ascii=False, sort_keys=True))
        progress(event)

    if not replace and cache_dir is None:
        return _desktop.generate_article(effective_source, provider, library=library, progress=persisted_progress, **options)

    library.mkdir(parents=True, exist_ok=True)
    if cache_dir is not None:
        if cache_dir.is_symlink():
            raise LinkReadError("The local cache folder is unavailable", code="cache_invalid")
        cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    stages = stage_base / ".generation-staging"
    if library.is_symlink() or stages.is_symlink():
        raise LinkReadError("The staging folder for the separate version is unavailable", code="cache_invalid")
    stages.mkdir(mode=0o700, exist_ok=True)
    # Lock only the individual stage key outside stage_root so two processes do not
    # share one staging workspace, while never holding a global staging lock across
    # archive_mutation(library) calls (preventing cross-process AB-BA deadlocks).
    expected = extract_local(Path(source)) if local_file else None
    stage_key, value = _resolve_generation_stage(stages, duplicate["key"], identity, expected)
    with file_lock(stages / f".{stage_key}.lock"):
        stage_root = _prepare_generation_stage(stages, stage_key, value)
        if replace:
            report(progress, "replace", "Generating a separate version, reusing verified stages for the same source and model. The existing article remains available until completion")
        generate_kwargs = {**options}
        if _desktop.generate_article is _desktop._DEFAULT_GENERATE_ARTICLE:
            generate_kwargs["allow_corrupt_replace"] = True
        generated = _desktop.generate_article(
            effective_source, provider, library=stage_root, progress=persisted_progress,
            **generate_kwargs,
        )
        if replace:
            report(progress, "replace_publish", "The new version is complete. Replacing the existing article")
        result = _publish_replacement(generated, library, cache_dir=cache_dir)
        # Interrupted/failed stages deliberately remain resumable. Only a
        # successful atomic publication retires this stage's metadata.
        try:
            if generated.parent.exists():
                shutil.rmtree(generated.parent, ignore_errors=True)
            (stage_root / "identity.json").unlink(missing_ok=True)
            stage_root.rmdir()
        except OSError:
            pass
        return result


def _stage_hash(value: dict) -> str:
    return sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _resolve_generation_stage(
    stages: Path, source_key: str, identity: dict, expected: TranscriptDocument | None,
) -> tuple[str, dict]:
    from .transcript_previews import snapshot_id
    from .workspace import find_workspace

    value = {"version": 1, "sourceKey": source_key, "provider": identity}
    key = _stage_hash(value)
    if expected is not None:
        with file_lock(stages / f".{key}.lock"):
            stage = stages / key
            if stage.is_symlink():
                raise LinkReadError("The staging folder for the separate version is unavailable", code="cache_invalid")
            if stage.is_dir():
                existing = find_workspace(stage, source_key)
                if existing and (existing / "transcript.json").is_file():
                    if (existing / "transcript.json").is_symlink():
                        raise LinkReadError("The original transcript cache for the separate version is unavailable", code="cache_invalid")
                    if _desktop.load_transcript(existing / "transcript.json") != expected:
                        value = {**value, "transcriptId": snapshot_id(expected)}
                        key = _stage_hash(value)
    return key, value


def _prepare_generation_stage(stages: Path, key: str, value: dict) -> Path:
    stage = stages / key
    if stage.is_symlink():
        raise LinkReadError("The staging folder for the separate version is unavailable", code="cache_invalid")
    stage.mkdir(mode=0o700, exist_ok=True)
    manifest = stage / "identity.json"
    if manifest.is_symlink():
        raise LinkReadError("The configuration file for the separate version is unavailable", code="cache_invalid")
    if manifest.exists():
        try:
            existing = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise LinkReadError("The configuration file for the separate version is corrupted", code="cache_invalid") from exc
        if existing != value:
            raise LinkReadError("The separate version cache does not match the current source or model", code="cache_invalid")
    write_text(manifest, json.dumps(value, ensure_ascii=False, sort_keys=True))
    return stage


def _generation_stage(
    library: Path, source_key: str, identity: dict, expected: TranscriptDocument | None,
) -> Path:
    stages = library / ".generation-staging"
    if library.is_symlink() or stages.is_symlink():
        raise LinkReadError("The staging folder for the separate version is unavailable", code="cache_invalid")
    stages.mkdir(mode=0o700, exist_ok=True)
    key, value = _resolve_generation_stage(stages, source_key, identity, expected)
    return _prepare_generation_stage(stages, key, value)

def _start_parent_watcher() -> None:
    if os.environ.get("LINKREAD_WATCH_PARENT") != "1":
        return
    stdin = getattr(sys, "stdin", None)
    buffer = getattr(stdin, "buffer", None)
    if buffer is None:
        return
    try:
        # Reading sys.stdin.buffer would hold its lock while blocked, and CPython aborts
        # at shutdown when it cannot close sys.stdin. A private descriptor keeps the
        # pipe open for the watcher and never touches buffered state.
        descriptor = os.dup(buffer.fileno())
    except (AttributeError, OSError, ValueError):
        return

    def _watch() -> None:
        try:
            while os.read(descriptor, 1024):
                pass
        except OSError:
            pass
        from .ai.agent_cli import stop_agent_processes

        stop_agent_processes(wait_timeout=3)
        os._exit(1)

    Thread(target=_watch, name="linkread-parent-watch", daemon=True).start()


def _register_shutdown_handler(handler) -> None:
    signal.signal(signal.SIGTERM, handler)
    if os.name == "nt" and hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, handler)


def _stop_article_chat(signum: int, _frame: object) -> None:
    from .ai.agent_cli import stop_agent_processes

    stop_agent_processes()
    raise SystemExit(128 + signum)


class _ProviderChoices:
    def __iter__(self):
        from .ai.tools import tool_ids

        return iter(tool_ids())


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="LinkRead desktop generation and offline reader")
    parser.add_argument("--library", type=Path)
    parser.add_argument("--cache-dir", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    generate = commands.add_parser("generate")
    generate.add_argument("--provider", choices=_ProviderChoices(), default="codex", metavar="PROVIDER")
    generate.add_argument("--base-url")
    generate.add_argument("--model")
    generate.add_argument("--reasoning-effort", choices=("minimal", "low", "medium", "high", "xhigh", "max", "ultra"))
    generate.add_argument("--replace", action="store_true")
    generate.add_argument("--executable")
    generate.add_argument("--local-file", action="store_true")
    generate.add_argument("--resume-preview")
    generate.add_argument("--page-language", choices=("original", "zh-CN", "en"), default="original",
                          help="Language of the generated reading page and transcript edition")
    generate.add_argument("--asr", action="store_true")
    generate.add_argument("--asr-base-url", default="https://dashscope.aliyuncs.com/api/v1")
    generate.add_argument("--asr-model", default="paraformer-v2")
    generate.add_argument("--asr-max-minutes", type=int, default=120)
    generate.add_argument("--asr-chunk-minutes", type=int, default=5)
    generate.add_argument("--ffmpeg-path", default="")
    generate.add_argument("--cookies-from-browser")
    generate.add_argument("--cookies", type=Path)
    generate.add_argument("source")
    check_api = commands.add_parser("test-api")
    check_api.add_argument("--base-url", required=True)
    check_api.add_argument("--model", required=True)
    duplicate = commands.add_parser("duplicate")
    duplicate.add_argument("--local-file", action="store_true")
    duplicate.add_argument("--resume-preview")
    duplicate.add_argument("source")
    commands.add_parser("validate-subtitle").add_argument("source")
    commands.add_parser("preview").add_argument("source")
    source_check = commands.add_parser("check-source")
    source_check.add_argument("--cookies-from-browser")
    source_check.add_argument("--cookies", type=Path)
    source_check.add_argument("source")
    download_sub = commands.add_parser("download-subtitles")
    download_sub.add_argument("--cookies-from-browser")
    download_sub.add_argument("--cookies", type=Path)
    download_sub.add_argument("source")
    export_sub = commands.add_parser("export-subtitles")
    export_sub.add_argument("--format", choices=("srt", "vtt"), default="srt")
    export_sub.add_argument("--preview", action="store_true")
    export_sub.add_argument("target_id")
    test_asr = commands.add_parser("test-asr")
    test_asr.add_argument("--base-url", required=True)
    test_asr.add_argument("--model", default="paraformer-v2")
    test_yt = commands.add_parser("test-youtube-cookies")
    test_yt.add_argument("--cookies-from-browser")
    test_yt.add_argument("--cookies", type=Path)
    commands.add_parser("library")
    search = commands.add_parser("search-library")
    search.add_argument("--library", type=Path, default=argparse.SUPPRESS)
    search.add_argument("--query", required=True)
    search.add_argument("--limit", type=int, default=30)
    markdown = commands.add_parser("markdown")
    markdown.add_argument("--content", choices=("readable", "full"), default="full")
    markdown.add_argument("--include-timestamped", choices=("true", "false"), default="true")
    markdown.add_argument("article_id")
    commands.add_parser("article-details").add_argument("article_id")
    for operation in ("load", "add", "update", "delete"):
        highlights = commands.add_parser(f"user-highlights-{operation}")
        if operation in ("add", "update"):
            highlights.add_argument("--payload-file", required=True, type=Path)
        highlights.add_argument("article_id")
        if operation in ("update", "delete"):
            highlights.add_argument("highlight_id")
    chat_load = commands.add_parser("article-chat-load")
    chat_load.add_argument("--language", choices=("en", "zh-CN"), default="en")
    chat_load.add_argument("article_id")
    commands.add_parser("article-chat-clear").add_argument("article_id")
    chat_ask = commands.add_parser("article-chat-ask")
    chat_ask.add_argument("--provider", choices=_ProviderChoices(), default="codex", metavar="PROVIDER")
    chat_ask.add_argument("--base-url")
    chat_ask.add_argument("--model")
    chat_ask.add_argument("--executable")
    chat_ask.add_argument("--reasoning-effort", choices=("minimal", "low", "medium", "high", "xhigh", "max", "ultra"))
    chat_ask.add_argument("--language", choices=("en", "zh-CN"), default="en")
    chat_ask.add_argument("--payload-file", required=True, type=Path)
    chat_ask.add_argument("--stream", action="store_true")
    chat_ask.add_argument("article_id")
    details = commands.add_parser("update-article-details")
    details.add_argument("--values", required=True)
    details.add_argument("article_id")
    reader_cmd = commands.add_parser("reader")
    reader_cmd.add_argument("--reading-preferences")
    reader_cmd.add_argument("article_id")
    preview_reader_cmd = commands.add_parser("preview-reader")
    preview_reader_cmd.add_argument("--reading-preferences")
    preview_reader_cmd.add_argument("preview_id")
    refresh_shownotes = commands.add_parser("refresh-shownotes")
    refresh_shownotes.add_argument("--cookies-from-browser")
    refresh_shownotes.add_argument("--cookies", type=Path)
    refresh_shownotes.add_argument("--reading-preferences")
    refresh_shownotes.add_argument("article_id")
    state = commands.add_parser("reading-state")
    state.add_argument("--read", choices=("true", "false"))
    state.add_argument("--starred", choices=("true", "false"))
    state.add_argument("article_id")
    return parser


def main() -> int:
    if os.name == "nt" and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    _start_parent_watcher()
    parser = build_parser()
    args = parser.parse_args()
    if args.library is None:
        parser.error("the following arguments are required: --library")
    library = args.library.expanduser()
    cache_dir = args.cache_dir.expanduser() if args.cache_dir is not None else None
    # Pop secret tokens from process env immediately so child processes (codex, claude, ffmpeg, yt-dlp) never inherit them.
    api_token = os.environ.pop("LINKREAD_API_TOKEN", None)
    asr_token = os.environ.pop("LINKREAD_ASR_TOKEN", None)

    try:
        if cache_dir is not None and cache_dir.is_symlink():
            raise LinkReadError("The local cache folder is unavailable")
        if args.command in {"generate", "library"}:
            _recover_backups(library, cache_dir=cache_dir)
        if args.command == "generate":
            from .ai.agent_cli import SPECS as AGENT_CLI_SPECS, stop_agent_processes
            from .asr.config import AsrConfig
            from .transcript_previews import resume_preview, save_preview

            if args.provider in AGENT_CLI_SPECS:
                _register_shutdown_handler(stop_agent_processes)
            lock = Lock()

            def send_progress(event: ProgressEvent) -> None:
                with lock:
                    fields = {key: value for key, value in asdict(event).items()
                              if value is not None and key not in {"work_dir", "source"}}
                    if event.source is not None:
                        fields["metadata"] = _source_info_metadata(event.source)
                    if event.stage == "saved_transcript" and event.work_dir is not None:
                        raw = _desktop.load_transcript(Path(event.work_dir) / "transcript.json")
                        fields["metadata"] = _source_metadata(raw)
                        fields["previewId"] = save_preview(library, raw, source=requested_source,
                                                           local_file=args.local_file, render_preview=False,
                                                           cache_dir=cache_dir)
                    _emit("progress", **fields)

            requested_source = args.source if args.local_file else _video_url(args.source.strip())
            source = requested_source
            if args.resume_preview:
                source = str(resume_preview(library, args.resume_preview, source=requested_source,
                                            local_file=args.local_file, cache_dir=cache_dir))
            local_input = args.local_file or bool(args.resume_preview)
            if local_input and (not Path(source).is_absolute() or not Path(source).is_file()):
                raise LinkReadError("Subtitle file not found. Select it again.", code="source_missing", stage="extract", action="source")
            with error_context("setup"):
                provider_kwargs = {"executable": args.executable, "model": args.model, "base_url": args.base_url}
                if args.reasoning_effort:
                    provider_kwargs["reasoning_effort"] = args.reasoning_effort
                if args.provider == "api" and api_token is not None:
                    provider_kwargs["token"] = api_token
                provider = _desktop.make_provider(args.provider, **provider_kwargs)
            article = _generate_with_replacement(
                source, library, send_progress, local_file=local_input,
                replace=args.replace, provider=provider, page_language=args.page_language,
                cookies_from_browser=args.cookies_from_browser, cookies_file=args.cookies,
                cache_dir=cache_dir,
                asr=(AsrConfig(base_url=args.asr_base_url, model=args.asr_model,
                               max_minutes=args.asr_max_minutes, chunk_minutes=args.asr_chunk_minutes,
                               token=asr_token, ffmpeg_path=args.ffmpeg_path) if args.asr else None))
            _emit("completed", output=article.name, article=_article_record(article, archived=_article_source(article)))
        elif args.command == "preview":
            _emit("preview", **_desktop.video_metadata(args.source).public())
        elif args.command == "check-source":
            from .source_readiness import check_source
            _emit("source_check", **check_source(
                args.source, cookies_from_browser=args.cookies_from_browser, cookies_file=args.cookies,
            ))
        elif args.command == "download-subtitles":
            _emit("subtitles_downloaded", **_download_subtitles(
                args.source, library, cookies_from_browser=args.cookies_from_browser, cookies_file=args.cookies,
                cache_dir=cache_dir,
            ))
        elif args.command == "export-subtitles":
            _emit("subtitles", **_export_subtitles(
                library, args.target_id, fmt=args.format, preview=args.preview, cache_dir=cache_dir,
            ))
        elif args.command == "test-asr":
            from .asr.bailian import BailianAsr
            from .asr.config import AsrConfig

            client = BailianAsr(AsrConfig(base_url=args.base_url, model=args.model, token=asr_token))
            segments = client.test_connection()
            _emit("connection", ok=True, message="Connected", sentences=len(segments))
        elif args.command == "test-youtube-cookies":
            from .extractors.youtube import test_youtube_cookies
            _emit("youtube_cookies_test", **test_youtube_cookies(
                cookies_from_browser=args.cookies_from_browser, cookies_file=args.cookies,
            ))
        elif args.command == "test-api":
            from .ai.openai_compatible import OpenAICompatibleProvider

            api = OpenAICompatibleProvider(base_url=args.base_url, model=args.model, token=api_token)
            api.test_connection()
            _emit("connection", ok=True, message="Connected. The model and Token are available")
        elif args.command == "duplicate":
            from .transcript_previews import resume_preview

            source = args.source
            if args.resume_preview:
                source = str(resume_preview(library, args.resume_preview, source=source, local_file=args.local_file,
                                            cache_dir=cache_dir))
            _emit("duplicate", **_duplicate(source, library, local_file=args.local_file or bool(args.resume_preview)))
        elif args.command == "validate-subtitle":
            from .extractors.local import extract_local

            try:
                extract_local(Path(args.source))
            except (LinkReadError, ValueError, OverflowError) as exc:
                raise LinkReadError("Could not read the pasted subtitles. Check their format and timestamps.", code="invalid_pasted_subtitle") from exc
            _emit("subtitle_validated")
        elif args.command == "library":
            _emit("library", **_library_records(library, cache_dir=cache_dir))
        elif args.command == "search-library":
            from .library_search import search_library

            query = args.query.strip()[:200]
            _emit("library_search", query=query, hits=search_library(library, query, limit=args.limit, cache_dir=cache_dir))
        elif args.command == "article-details":
            _emit("article_details", **_get_article_details(library, args.article_id, cache_dir=cache_dir))
        elif args.command.startswith("user-highlights-"):
            _user_highlights_command(args, library, cache_dir)
        elif args.command == "article-chat-load":
            from .article_chat import suggested_questions

            _, raw, note, extras, history, title = _article_chat_inputs(library, args.article_id, cache_dir)
            _emit("article_chat", articleId=args.article_id,
                  messages=[message.model_dump(mode="json") for message in history.messages],
                  suggestedQuestions=suggested_questions(raw, note, extras, language=args.language, title=title),
                  hasAnalysis=note is not None)
        elif args.command == "article-chat-clear":
            from .article_chat import clear_article_chat

            article = _article_path(library, args.article_id)
            clear_article_chat(article.parent, lock_dir=cache_dir)
            _emit("article_chat_cleared", articleId=args.article_id)
        elif args.command == "article-chat-ask":
            from .ai.agent_cli import SPECS as AGENT_CLI_SPECS
            from .article_chat import ask_article_chat, read_chat_payload

            if args.provider in AGENT_CLI_SPECS or args.stream and args.provider in ("codex", "claude"):
                _register_shutdown_handler(_stop_article_chat)
            payload = read_chat_payload(args.payload_file)
            folder, raw, note, extras, history, title = _article_chat_inputs(library, args.article_id, cache_dir)
            provider = _desktop.make_provider(args.provider, executable=args.executable, model=args.model,
                                     base_url=args.base_url, reasoning_effort=args.reasoning_effort,
                                     token=api_token if args.provider == "api" else None)
            _emit("article_chat_answer", **ask_article_chat(
                folder, raw, note, extras, provider, payload.question, context=payload.context,
                language=args.language, lock_dir=cache_dir, history=history, title=title,
                credential=api_token if args.provider == "api" else None,
                answer_mode=payload.answer_mode, use_cli_tools=payload.use_cli_tools,
                on_delta=(lambda chunk: _emit("article_chat_delta", text=chunk)) if args.stream else None,
            ))
        elif args.command == "update-article-details":
            _emit("article", **_update_article_details(library, args.article_id, json.loads(args.values),
                                                       cache_dir=cache_dir))
        elif args.command == "reading-state":
            article = _article_path(library, args.article_id)
            state = patch_reading_state(article.parent,
                is_read=None if args.read is None else args.read == "true",
                is_starred=None if args.starred is None else args.starred == "true",
                lock_dir=cache_dir)
            _emit("reading_state", **state)
        elif args.command == "reader":
            article = _article_path(library, args.article_id)
            reading = parse_reading_preferences_json(args.reading_preferences)
            prepared = _prepared_reader(article, reading=reading, cache_dir=cache_dir)
            _emit("reader", **prepared)
        elif args.command == "preview-reader":
            from .renderers.reading_state import reading_state_key
            from .transcript_previews import prepare_preview
            from .workspace import _source_key

            reading = parse_reading_preferences_json(args.reading_preferences)
            raw, revision = prepare_preview(library, args.preview_id, reading=reading, cache_dir=cache_dir)
            _emit("reader", previewId=args.preview_id, revision=revision, readingKey=reading_state_key(raw),
                  sourceKey=_source_key(raw), article=_preview_record(library, args.preview_id, raw, cache_dir=cache_dir))
        elif args.command == "refresh-shownotes":
            article = _article_path(library, args.article_id)
            reading = parse_reading_preferences_json(args.reading_preferences)
            _emit("shownotes", **_refresh_shownotes(
                article, cookies_from_browser=args.cookies_from_browser, cookies_file=args.cookies,
                reading=reading, cache_dir=cache_dir,
            ))
        else:
            _emit("markdown", text=_article_markdown(library, args.article_id, content=args.content,
                include_timestamped=args.include_timestamped == "true", cache_dir=cache_dir))
    except (LinkReadError, OSError, ValueError) as exc:
        error = error_details(exc)
        if args.command.startswith("user-highlights-") and not isinstance(exc, LinkReadError):
            error.update(message="Could not read or save the article highlights. Try again.", retryable=True, action="retry")
        if args.command.startswith("article-chat-"):
            from .ai.provider import ProviderError

            if isinstance(exc, ProviderError) and exc.code != "model_output_invalid":
                safe_messages = {
                    "authentication_failed": "The AI tool could not authenticate. Check its credentials",
                    "authentication_missing": "Configure credentials for the AI tool first",
                    "configuration_invalid": "Check the AI tool configuration in Settings",
                    "dependency_missing": "Install and configure the selected AI tool first",
                    "model_timeout": "The AI tool took too long to answer. Try again",
                    "network_error": "Could not reach the AI tool. Check the connection and try again",
                    "permission_denied": "Check the model permissions in Settings",
                    "provider_start_failed": "Could not start the AI tool. Check its executable",
                    "rate_or_quota_limited": "The AI tool reached its rate or quota limit",
                    "service_unavailable": "The AI service is temporarily unavailable. Try again",
                }
                error["message"] = safe_messages.get(exc.code, "The AI tool could not answer the article question")
                if exc.action == "details":
                    error.update(retryable=True, action="retry")
            elif not isinstance(exc, LinkReadError):
                error["message"] = "Could not read or save the article conversation. Try again"
                error.update(retryable=True, action="retry")
            for token in (api_token, asr_token):
                if token:
                    error["message"] = error["message"].replace(token, "[redacted]")
        _emit("error", **error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
