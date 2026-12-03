"""Personal annotations stored independently of generated article content."""

from pathlib import Path
import re
import stat
from time import time_ns
from types import EllipsisType
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator
from pydantic.alias_generators import to_camel

from .article_state import archive_mutation
from .errors import LinkReadError
from .fs_safe import is_regular_file, read_regular_file
from .models import TranscriptDocument
from .renderers.formatting import time_label
from .storage import write_text

USER_HIGHLIGHTS_FILENAME = ".user-highlights.json"
MAX_HIGHLIGHTS_BYTES = 1024 * 1024
MAX_HIGHLIGHTS = 500
HighlightColor = Literal["amber", "blue", "green", "rose"]
HighlightQuote = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
HighlightNote = Annotated[str, StringConstraints(max_length=4000)]
_ID_PATTERN = r"^(?:[a-fA-F0-9]{1,64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$"
HighlightId = Annotated[str, StringConstraints(pattern=_ID_PATTERN)]


class HighlightSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, alias_generator=to_camel, populate_by_name=True)
    quote: HighlightQuote
    note: HighlightNote = ""
    color: HighlightColor = "amber"
    start_segment_index: int | None = Field(default=None, ge=0)
    end_segment_index: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def validate_range(self):
        if self.end_segment_index is not None and (
            self.start_segment_index is None or self.end_segment_index < self.start_segment_index
        ):
            raise ValueError("The highlight subtitle range is invalid")
        return self


class UserHighlight(HighlightSelection):
    id: HighlightId
    time_label: str | None = Field(default=None, max_length=32)
    created_at: int = Field(ge=0)
    updated_at: int = Field(ge=0)

    def grounded(self, transcript: TranscriptDocument) -> "UserHighlight":
        """Derive display and jump data from the current transcript."""
        start, end = self.start_segment_index, self.end_segment_index
        if start is None or max(start, end if end is not None else start) >= len(transcript.segments):
            return self.model_copy(update={"start_segment_index": None, "end_segment_index": None, "time_label": None})
        return self.model_copy(update={"time_label": time_label(transcript.segments[start].start_ms)})


class UserHighlightsDocument(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    document_type: Literal["linkread_user_highlights"] = "linkread_user_highlights"
    version: Literal[1] = 1
    highlights: list[UserHighlight] = Field(default_factory=list, max_length=MAX_HIGHLIGHTS)

    @field_validator("version", mode="before")
    @classmethod
    def validate_version(cls, value):
        if type(value) is not int:
            raise ValueError("The highlights version must be an integer")
        return value

    @model_validator(mode="after")
    def validate_ids(self):
        if len({highlight.id for highlight in self.highlights}) != len(self.highlights):
            raise ValueError("Saved highlight IDs must be unique")
        return self


class HighlightUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    note: HighlightNote = ""
    color: HighlightColor = "amber"

    @model_validator(mode="after")
    def require_changes(self):
        if not self.model_fields_set:
            raise ValueError("Choose a highlight field to update")
        return self


def read_highlight_payload(path: Path, *, update: bool = False) -> dict:
    model = HighlightUpdate if update else HighlightSelection
    try:
        return model.model_validate_json(read_regular_file(path, 64 * 1024)).model_dump(exclude_unset=True)
    except (OSError, ValueError) as exc:
        raise LinkReadError("The highlight text, note, color, or subtitle range is invalid") from exc


def _path(folder: Path) -> Path:
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0):
        raise LinkReadError("The article archive folder is unavailable")
    return folder / USER_HIGHLIGHTS_FILENAME


def _parse(raw: bytes) -> UserHighlightsDocument:
    document = UserHighlightsDocument.model_validate_json(raw)
    if document.model_fields_set != {"document_type", "version", "highlights"}:
        raise ValueError("The saved highlights are missing required fields")
    return document


def load_user_highlights(folder: Path) -> UserHighlightsDocument:
    try:
        path = _path(folder)
        try:
            return _parse(read_regular_file(path, MAX_HIGHLIGHTS_BYTES))
        except FileNotFoundError:
            return UserHighlightsDocument()
    except (OSError, ValueError) as exc:
        raise LinkReadError("Could not read the saved highlights. Check .user-highlights.json in the library") from exc


def _check_target(path: Path) -> None:
    try:
        if not is_regular_file(path.lstat()):
            raise LinkReadError("The article highlights file is unavailable")
    except FileNotFoundError:
        pass


def _save(folder: Path, document: UserHighlightsDocument) -> None:
    path = _path(folder)
    _check_target(path)
    content = document.model_dump_json() + "\n"
    if len(content.encode("utf-8")) > MAX_HIGHLIGHTS_BYTES:
        raise LinkReadError("The article highlights exceed the 1 MiB storage limit")
    write_text(path, content)


def _add_locked(folder: Path, transcript: TranscriptDocument, **values) -> tuple[UserHighlight, UserHighlightsDocument]:
    try:
        selection = HighlightSelection.model_validate(values)
    except ValueError as exc:
        raise LinkReadError("The highlight text, note, color, or subtitle range is invalid") from exc
    now = time_ns() // 1_000_000
    highlight = UserHighlight(id=uuid4().hex, created_at=now, updated_at=now, **selection.model_dump()).grounded(transcript)
    if selection.start_segment_index is not None and highlight.start_segment_index is None:
        raise LinkReadError("The highlight subtitle range is outside the current transcript")
    document = load_user_highlights(folder)
    if len(document.highlights) == MAX_HIGHLIGHTS:
        raise LinkReadError("This article already has 500 highlights")
    document.highlights.append(highlight)
    _save(folder, document)
    return highlight, document


def add_user_highlight(folder: Path, transcript: TranscriptDocument, *, quote: str, note: str = "",
                       color: HighlightColor = "amber", start_segment_index: int | None = None,
                       end_segment_index: int | None = None,
                       lock_dir: Path | None = None) -> tuple[UserHighlight, UserHighlightsDocument]:
    with archive_mutation(folder.parent, lock_dir=lock_dir):
        return _add_locked(folder, transcript, quote=quote, note=note, color=color,
                           start_segment_index=start_segment_index, end_segment_index=end_segment_index)


def _find(document: UserHighlightsDocument, highlight_id: str) -> int:
    if not isinstance(highlight_id, str) or not re.fullmatch(_ID_PATTERN, highlight_id):
        raise LinkReadError("The highlight ID is invalid")
    for index, highlight in enumerate(document.highlights):
        if highlight.id == highlight_id:
            return index
    raise LinkReadError("Could not find this highlight")


def update_user_highlight(folder: Path, highlight_id: str, *, note: HighlightNote | EllipsisType = ...,
                          color: HighlightColor | EllipsisType = ...,
                          lock_dir: Path | None = None) -> tuple[UserHighlight, UserHighlightsDocument]:
    changes = {key: value for key, value in (("note", note), ("color", color)) if value is not ...}
    try:
        patch = HighlightUpdate.model_validate(changes).model_dump(exclude_unset=True)
    except ValueError as exc:
        raise LinkReadError("The highlight note or color is invalid") from exc
    with archive_mutation(folder.parent, lock_dir=lock_dir):
        document = load_user_highlights(folder)
        index = _find(document, highlight_id)
        previous = document.highlights[index]
        highlight = previous.model_copy(update={**patch, "updated_at": max(previous.updated_at, time_ns() // 1_000_000)})
        document.highlights[index] = highlight
        _save(folder, document)
        return highlight, document


def delete_user_highlight(folder: Path, highlight_id: str, *, lock_dir: Path | None = None) -> UserHighlightsDocument:
    with archive_mutation(folder.parent, lock_dir=lock_dir):
        document = load_user_highlights(folder)
        del document.highlights[_find(document, highlight_id)]
        _save(folder, document)
        return document


def preserve_user_highlights(folder: Path, destination: Path) -> None:
    """Copy the saved document under the caller's archive mutation lock."""
    source = _path(folder)
    try:
        raw = read_regular_file(source, MAX_HIGHLIGHTS_BYTES)
        _parse(raw)
    except FileNotFoundError:
        return
    except (OSError, ValueError) as exc:
        raise LinkReadError("The article highlights file is unavailable or invalid. The existing archive was kept") from exc
    target = _path(destination)
    _check_target(target)
    write_text(target, raw.decode("utf-8"))
