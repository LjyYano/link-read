"""Apply explicitly refreshed source descriptions without modifying transcripts."""

import json
from pathlib import Path

from .ai.models import NoteDocument
from .errors import LinkReadError
from .fs_safe import read_regular_file
from .models import TranscriptDocument
from .pipeline import video_source_key
from .renderers.formatting import source_info_link

MAX_SOURCE_NOTES_BYTES = 2 * 1024**2


def with_source_notes(document: TranscriptDocument | NoteDocument, folder: Path):
    overlay = folder / ".source-metadata.json"
    if overlay.is_symlink():
        raise LinkReadError("The source description file is unavailable")
    raw = document.transcript if isinstance(document, NoteDocument) else document
    url = source_info_link(raw.source)
    key = video_source_key(url) if url else None
    try:
        contents = read_regular_file(overlay, MAX_SOURCE_NOTES_BYTES)
        value = json.loads(contents.decode("utf-8-sig"))
    except FileNotFoundError:
        return document
    except (OSError, ValueError, RecursionError) as exc:
        raise LinkReadError("The source description file is corrupted or unreadable") from exc
    if (not isinstance(value, dict) or type(value.get("version")) is not int
            or value.get("version") != 1 or not key
            or value.get("sourceKey") != key
            or (value.get("description") is not None and not isinstance(value["description"], str))
            or value.get("descriptionFormat") not in (None, "text", "html")):
        raise LinkReadError("The source description does not match this article")
    source = raw.source.model_copy(update={
        "description": value.get("description"),
        "description_format": value.get("descriptionFormat"),
    })
    raw = raw.model_copy(update={"source": source})
    return document.model_copy(update={"transcript": raw}) if isinstance(document, NoteDocument) else raw
