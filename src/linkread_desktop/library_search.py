"""Search saved library material without opening reader pages or calling providers."""

from collections.abc import Iterator
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import stat
from typing import NamedTuple
from unicodedata import normalize

from .archive_manifest import LEGACY_ARTICLE_FILENAME, MANIFEST_FILENAME
from .article_details import DETAILS_FILENAME, read_article_details
from .article_state import archive_mutation
from .errors import LinkReadError
from .fs_safe import read_regular_file
from .models import TranscriptDocument
from .reader_cache import library_tags
from .renderers.formatting import display_title, time_label
from .translation import EDITION_FILE, ReadingEdition
from .user_highlights import USER_HIGHLIGHTS_FILENAME, load_user_highlights

_METADATA_LIMIT = 256 * 1024
_TRANSCRIPT_LIMIT = 32 * 1024 * 1024
_NOTE_LIMIT = 64 * 1024 * 1024
_SNIPPET_LIMIT = 160
# Do not hydrate macOS SF_DATALESS or Windows reparse/offline/recall files.
_WINDOWS_NONLOCAL = 0x400 | 0x1000 | 0x40000 | 0x400000
_UNPRINTABLE = re.compile(r"[\x00-\x08\x0e-\x1f\x7f\ud800-\udfff]")
_PRIORITY = {"title": 4, "tag": 3, "keyword": 3, "summary": 2, "highlight": 2, "transcript": 1}


class _Passage(NamedTuple):
    kind: str
    text: object
    cue: int | None = None


def _local_stat(path: Path) -> os.stat_result | None:
    try:
        info = path.lstat()
    except OSError:
        return None
    if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0)
            or getattr(info, "st_flags", 0) & 0x40000000
            or getattr(info, "st_file_attributes", 0) & _WINDOWS_NONLOCAL):
        return None
    return info


def _object(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _items(value: object) -> list:
    return value if isinstance(value, list) else []


def _text(value: object) -> str:
    return " ".join(_UNPRINTABLE.sub("", value).split()) if isinstance(value, str) else ""


def _fold(value: str) -> str:
    return normalize("NFKC", value).casefold()


def _read(path: Path, limit: int = _METADATA_LIMIT) -> dict:
    info = _local_stat(path)
    if info is None or not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        return {}
    try:
        return _object(json.loads(read_regular_file(path, limit).decode("utf-8-sig")))
    except (OSError, ValueError, RecursionError):
        return {}


def _marker(folder: Path) -> os.stat_result | None:
    for name in (MANIFEST_FILENAME, LEGACY_ARTICLE_FILENAME):
        info = _local_stat(folder / name)
        if info is not None and stat.S_ISREG(info.st_mode):
            return info
    return None


def _edition_passages(value: dict, raw: TranscriptDocument) -> Iterator[_Passage]:
    if not value:
        return
    try:
        edition = ReadingEdition.model_validate(value)
        edition.verify(raw)
    except ValueError:
        return
    if edition.cues is not None:
        for index, cue in enumerate(edition.cues):
            yield _Passage("transcript", cue, index)
    elif edition.spans is not None:
        for span in edition.spans:
            yield _Passage("transcript", span.text, span.start_index)


def _passages(folder: Path, raw: TranscriptDocument) -> Iterator[_Passage]:
    notes = [(name, note) for name in ("note-polished", "note")
             if (note := _read(folder / f"{name}.json", _NOTE_LIMIT))]
    # Use the same sidecar precedence as the reader when both editions exist.
    source, note = max(notes, key=lambda item: len(_items(_object(item[1].get("analysis")).get("reading_paragraphs"))),
                       default=("transcript", {}))
    catalog = _read(folder / f"{source}.catalog.json") or _read(folder / "catalog.json")
    user = {**_read(folder / "article.json"), **_read(folder / f"{source}.article.json")}
    details = None
    if _local_stat(folder / DETAILS_FILENAME) is not None:
        try:
            details = read_article_details(folder)
        except LinkReadError:
            pass
    linked = details.get("linkedSource") if details and raw.source.platform == "local" else None
    title = linked["title"] if linked else display_title(raw)
    if details is not None:
        title = details["title"] or title
        category = details["category"] if details["category"] is not None else catalog.get("category")
    else:
        title = _text(user.get("title")) or title
        category = _text(user.get("category")) or catalog.get("category")

    yield _Passage("title", title)
    yield _Passage("tag", raw.source.author)
    yield _Passage("tag", category)
    tags = user.get("tags")
    for tag in library_tags(catalog.get("tags") if tags is None else tags):
        yield _Passage("tag", tag)

    analysis = _object(note.get("analysis"))
    concepts = _read(folder / f"{source}.concepts.json") or _read(folder / "concepts.json")
    for value in _items(concepts.get("concepts")):
        concept = _object(value)
        yield _Passage("keyword", " — ".join(filter(None, (_text(concept.get("term")), _text(concept.get("explanation"))))))
    for keyword in _items(analysis.get("keywords")):
        yield _Passage("keyword", keyword)

    reading = _read(folder / f"{source}.reading.json") or _read(folder / "reading.json")
    yield _Passage("summary", reading.get("lead"))
    yield _Passage("summary", analysis.get("summary"))
    for takeaway in _items(analysis.get("takeaways")) + _items(reading.get("takeaways")):
        yield _Passage("summary", takeaway)
    for value in _items(reading.get("sections")) + _items(analysis.get("chapters")):
        section = _object(value)
        index = section.get("start_segment_index")
        cue = index if (type(index) is int and 0 <= index < len(raw.segments)
                        and section.get("start_ms", raw.segments[index].start_ms) == raw.segments[index].start_ms) else None
        yield _Passage("summary", " — ".join(filter(None, (_text(section.get("title")), _text(section.get("summary"))))), cue)

    info = _local_stat(folder / USER_HIGHLIGHTS_FILENAME)
    if info is not None and stat.S_ISREG(info.st_mode):
        try:
            highlights = load_user_highlights(folder).highlights
        except LinkReadError:
            highlights = []
        for highlight in highlights:
            cue = highlight.grounded(raw).start_segment_index
            yield _Passage("highlight", highlight.quote, cue)
            yield _Passage("highlight", highlight.note, cue)

    for index, segment in enumerate(raw.segments):
        yield _Passage("transcript", segment.text, index)
    edition = _read(folder / EDITION_FILE, _TRANSCRIPT_LIMIT) or _object(note.get("reading_edition"))
    yield from _edition_passages(edition, raw)


def _original_offset(text: str, folded_index: int) -> int:
    # Find the source offset even when a full-width letter, ligature or ß folds differently.
    low, high = 0, len(text)
    while low < high:
        middle = (low + high) // 2
        if len(_fold(text[:middle + 1])) <= folded_index:
            low = middle + 1
        else:
            high = middle
    return low


def _snippet(text: str, start: int, length: int) -> str:
    if len(text) <= _SNIPPET_LIMIT:
        return text
    anchor = _original_offset(text, start)
    match_end = _original_offset(text, start + length - 1) + 1
    room = _SNIPPET_LIMIT - 2
    left = max(0, min(anchor - 42, len(text) - room))
    right = min(len(text), max(left + room, match_end))
    left = max(left, right - room)
    if left > 0 and text[left - 1] != " " and text[left] != " ":
        boundary = text.find(" ", left, anchor + 1)
        if boundary >= 0:
            left = boundary + 1
    if right < len(text) and text[right] != " " and text[right - 1] != " ":
        boundary = text.rfind(" ", max(match_end, left + room // 2), right)
        if boundary >= 0:
            right = boundary
    return ("…" if left else "") + text[left:right].strip() + ("…" if right < len(text) else "")


def _match(folder: Path, phrase: str, tokens: set[str]) -> tuple[tuple[int, int, int, int], dict] | None:
    marker = _marker(folder)
    if marker is None:
        return None
    try:
        raw = TranscriptDocument.model_validate(_read(folder / "transcript.json", _TRANSCRIPT_LIMIT))
    except ValueError:
        return None

    seen: set[str] = set()
    best = None
    for kind, value, cue in _passages(folder, raw):
        text = _text(value)
        folded = _fold(text)
        phrase_offset = folded.find(phrase)
        positions = [(offset, token) for token in tokens if (offset := folded.find(token)) >= 0]
        if not positions:
            continue
        seen.update(token for _, token in positions)
        priority = 5 if kind == "title" and folded == phrase else _PRIORITY[kind]
        score = (int(len(positions) == len(tokens)), priority, int(phrase_offset >= 0), len(positions))
        if best is None or score > best[0]:
            token_start, token = min(positions)
            start, length = (phrase_offset, len(phrase)) if phrase_offset >= 0 else (token_start, len(token))
            best = (score, kind, text, start, length, cue)
        if score[0] and kind == "title":
            break
    if seen != tokens or best is None:
        return None
    score, kind, text, start, length, cue = best
    return (*score[:3], marker.st_mtime_ns), {
        "articleId": folder.name,
        "matchKind": kind,
        "snippet": _snippet(text, start, length),
        "startSegmentIndex": cue,
        "timeLabel": time_label(raw.segments[cue].start_ms) if cue is not None else None,
    }


def search_library(library: Path, query: str, *, limit: int = 30, cache_dir: Path | None = None) -> list[dict]:
    phrase = _fold(_text(query.strip()[:200]))
    info = _local_stat(library)
    if not phrase or info is None or not stat.S_ISDIR(info.st_mode):
        return []
    tokens = set(phrase.split())
    limit = max(1, min(limit, 50))
    hits = []
    with ExitStack() as stack:
        try:
            stack.enter_context(archive_mutation(library, lock_dir=cache_dir))
        except OSError:
            # Read-only libraries can still be searched.
            pass
        with os.scandir(library) as folders:
            for entry in folders:
                if entry.name.startswith("."):
                    continue
                folder = Path(entry.path)
                info = _local_stat(folder)
                if info is not None and stat.S_ISDIR(info.st_mode):
                    if match := _match(folder, phrase, tokens):
                        hits.append(match)
    hits.sort(key=lambda hit: (*(-part for part in hit[0]), hit[1]["articleId"]))
    return [hit for _, hit in hits[:limit]]
