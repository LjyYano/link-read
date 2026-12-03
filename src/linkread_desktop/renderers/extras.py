"""Read optional presentation data for the html-library article template."""

from dataclasses import dataclass
from pathlib import Path
import re

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..errors import ConstraintError, LinkReadError
from ..quotes import QuoteCards
from ..storage import write_text
from .catalog import CatalogMetadata, load_catalog
from .concepts import ConceptsDocument


_HEADING = re.compile(r"(#{1,6})\s+(.+)")
MAX_READING_SECTIONS = 6


class ReadingSection(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    start_segment_index: int = Field(ge=0)
    title: str = Field(min_length=1, max_length=160)
    label: str | None = Field(default=None, min_length=1, max_length=60)
    summary: str = Field(min_length=1, max_length=400)


class ReadingOverview(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    lead: str = Field(min_length=1, max_length=500)
    sections: list[ReadingSection] = Field(default_factory=list, max_length=MAX_READING_SECTIONS)
    source_note: str | None = Field(default=None, max_length=200)

    @model_validator(mode="after")
    def validate_section_order(self) -> "ReadingOverview":
        if any(a.start_segment_index >= b.start_segment_index for a, b in zip(self.sections, self.sections[1:])):
            raise ValueError("Chapter start points must increase in subtitle order")
        return self


@dataclass(frozen=True)
class ArticleExtras:
    mindmap: str | None = None
    quotes: QuoteCards | None = None
    reading: ReadingOverview | None = None
    catalog: CatalogMetadata | None = None
    concepts: ConceptsDocument | None = None


def validate_mindmap(markdown: str) -> None:
    """A concise heading tree, with depth chosen independently per branch."""
    depths = []
    for line in markdown.splitlines():
        if not line.strip():
            continue
        heading = _HEADING.fullmatch(line.strip())
        if not heading:
            raise ConstraintError(
                "The mindmap supports Markdown headings only",
                prompt_hint='思维导图只支持 Markdown 标题',
            )
        depth, label = len(heading[1]), heading[2]
        if depth > (depths[-1] if depths else 0) + 1 or len(label) > 100:
            raise ConstraintError(
                "Heading levels cannot skip a level, and each node can have at most 100 characters",
                prompt_hint='标题层级不能跳级，每个节点最多 100 字',
            )
        depths.append(depth)
    if len(depths) < 2 or depths[0] != 1 or depths.count(1) != 1:
        raise ConstraintError(
            "The mindmap needs one root node and at least one branch",
            prompt_hint='思维导图需要一个根节点和至少一个分支',
        )


def is_extra_json(path: Path) -> bool:
    # Keep archived navigation sidecars out of article discovery.
    sidecars = ("anki.json", "reading.json", "quotes.json", "catalog.json", "concepts.json", "mindmap-links.json", "manifest.json")
    return path.name in sidecars or path.name.endswith(tuple(f".{name}" for name in sidecars))


def _sidecar(source: Path, name: str) -> Path | None:
    for candidate in (source.with_suffix(f".{name}"), source.with_name(name)):
        if candidate.is_file():
            return candidate
    return None


def load_reading_overview(source: Path) -> ReadingOverview | None:
    reading_path = _sidecar(source, "reading.json")
    if not reading_path:
        return None
    try:
        return ReadingOverview.model_validate_json(reading_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise LinkReadError(f"The article summary and contents file {reading_path} is invalid: {exc}") from exc


def load_extras(source: Path) -> ArticleExtras:
    mindmap_path = _sidecar(source, "mindmap.md")
    quotes_path = _sidecar(source, "quotes.json")
    reading_path = _sidecar(source, "reading.json")
    concepts_path = _sidecar(source, "concepts.json")
    mindmap = None
    quotes = None
    reading = None
    concepts = None
    if mindmap_path:
        try:
            mindmap = mindmap_path.read_text(encoding="utf-8-sig")
            validate_mindmap(mindmap)
        except (OSError, ValueError) as exc:
            raise LinkReadError(f"The mindmap file is invalid: {mindmap_path.name}") from exc
    if quotes_path:
        try:
            quotes = QuoteCards.model_validate_json(quotes_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            raise LinkReadError(f"The quotes file is invalid: {quotes_path.name}") from exc
    if reading_path:
        try:
            reading = ReadingOverview.model_validate_json(reading_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            raise LinkReadError(f"The article summary and contents file is invalid: {reading_path.name}") from exc
    if concepts_path:
        try:
            concepts = ConceptsDocument.model_validate_json(concepts_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            raise LinkReadError(f"The concepts file is invalid: {concepts_path.name}") from exc
    return ArticleExtras(mindmap=mindmap, quotes=quotes, reading=reading, catalog=load_catalog(source), concepts=concepts)


def save_missing_extras(source: Path, previous: ArticleExtras, completed: ArticleExtras) -> None:
    """Keep existing sidecars and publish each new file only after validation."""
    for field, filename in (("reading", "reading.json"), ("mindmap", "mindmap.md"), ("quotes", "quotes.json"),
                            ("concepts", "concepts.json")):
        value = getattr(completed, field)
        if value is None or getattr(previous, field) is not None:
            continue
        content = value if isinstance(value, str) else value.model_dump_json(indent=2, exclude_none=True) + "\n"
        target = source.with_name(filename)
        try:
            write_text(target, content, replace=False)
        except FileExistsError:
            if not target.is_file():
                raise LinkReadError(f"The article data path is unavailable: {target}") from None
