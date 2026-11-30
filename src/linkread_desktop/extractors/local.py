"""Local file extraction. These paths work fully offline."""

import json
from pathlib import Path

from pydantic import ValidationError

from ..errors import ExtractionError, UnsupportedSourceError
from ..models import SourceInfo, TranscriptDocument
from ..parsers import has_rolling_caption_markers, parse_bilibili_json, parse_srt_vtt
from ..progress import ProgressCallback, report


def extract_local(path: Path, *, progress: ProgressCallback | None = None) -> TranscriptDocument:
    """Extract a local subtitle file (.srt, .vtt, LinkRead JSON, or Bilibili JSON).

    Preserves all cues and original timestamps by default so overlapping
    dialogue is never dropped. Rolling-caption deduplication is enabled only
    for ``.vtt`` files whose cue payload text contains deterministic YouTube
    auto-caption markers: inline WebVTT cue timestamp tags (``<HH:MM:SS.mmm>``
    or ``<MM:SS.mmm>``) or WebVTT ``<c>`` / ``<c.class>`` tags. Local ``.srt``
    files and plain ``.vtt`` files without these markers are never deduplicated.
    """
    suffix = path.suffix.lower()
    if suffix not in {".srt", ".vtt", ".json"}:
        raise UnsupportedSourceError("Local files currently support only .srt, .vtt, and LinkRead or Bilibili subtitle .json")
    report(progress, "reading", "Reading the local subtitle file")
    try:
        content = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError) as exc:
        raise ExtractionError(f"Could not read the file: {path}") from exc
    if suffix == ".json":
        try:
            data = json.loads(content)
        except ValueError as exc:
            raise ExtractionError(f"The subtitle JSON is malformed: {path}") from exc
        if isinstance(data, dict) and "body" not in data and ("segments" in data or "schema_version" in data):
            try:
                document = TranscriptDocument.model_validate(data)
            except ValidationError as exc:
                raise ExtractionError(f"Not a valid LinkRead TranscriptDocument v1.0: {path.name}") from exc
            report(progress, "parsed", f"Read LinkRead subtitles: {len(document.segments)} segments")
            return document
    report(progress, "parse", "Parsing subtitle text and timestamps")
    if suffix == ".json":
        segments = parse_bilibili_json(content)
    else:
        rolling = suffix == ".vtt" and has_rolling_caption_markers(content)
        segments = parse_srt_vtt(content, rolling=rolling)
    report(progress, "parsed", f"Subtitles parsed: {len(segments)} segments")
    return TranscriptDocument(
        source=SourceInfo(platform="local", title=path.stem),
        transcript_source="local",
        segments=segments,
    )
