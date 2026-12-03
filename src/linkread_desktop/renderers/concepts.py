"""Render the keywords and saved explanations for an article."""

from dataclasses import dataclass
from html import escape
import re
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..ai.models import NoteDocument
from ..models import TranscriptDocument
from .icons import icon
from .labels import page_label

if TYPE_CHECKING:
    from .extras import ArticleExtras


_CJK = r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\U00020000-\U000323af]"
_LATIN_WORD = r"[a-zA-Z0-9_\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02af\u0300-\u036f\u1e00-\u1eff]"
_MIXED_SPACE = re.compile(rf"(?<={_CJK})\s+(?={_LATIN_WORD}|{_CJK})|(?<={_LATIN_WORD})\s+(?={_CJK})")


def _term_key(term: str) -> str:
    return _MIXED_SPACE.sub("", " ".join(term.split())).casefold()


class ConceptItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)

    term: str = Field(min_length=1, max_length=80)
    tier: Literal["core", "related"]
    explanation: str | None = Field(default=None, min_length=1, max_length=240)
    segment_index: int | None = Field(default=None, ge=0)

    @field_validator("term", "explanation")
    @classmethod
    def single_line(cls, value: str | None) -> str | None:
        if value is not None and len(value.splitlines()) != 1:
            raise ValueError("Concept terms and explanations must fit on one line")
        return value


class ConceptsDocument(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    version: Literal[1] = 1
    concepts: list[ConceptItem]

    @field_validator("version", mode="before")
    @classmethod
    def integer_version(cls, value: object) -> object:
        if type(value) is not int:
            raise ValueError("The concepts version must be an integer")
        return value

    @model_validator(mode="after")
    def unique_terms(self) -> "ConceptsDocument":
        if len({_term_key(item.term) for item in self.concepts}) != len(self.concepts):
            raise ValueError("Concept terms must be unique")
        return self

    def verify_source(self, document: TranscriptDocument) -> None:
        if any(item.segment_index is not None and not 0 <= item.segment_index < len(document.segments)
               for item in self.concepts):
            raise ValueError("A concept subtitle index is outside the current transcript")


@dataclass(frozen=True)
class IndexedConcept:
    term: str
    tier: Literal["core", "related"] | None = None
    explanation: str | None = None


def build_concept_index(
    document: TranscriptDocument, note: NoteDocument | None, extras: "ArticleExtras | None" = None,
) -> list[IndexedConcept]:
    curated = extras.concepts if extras else None
    if curated and curated.concepts:
        curated.verify_source(document)
        return [IndexedConcept(item.term, item.tier, item.explanation) for item in curated.concepts]

    result = []
    seen = set()
    for keyword in note.analysis.keywords if note else ():
        term = " ".join(keyword.split())
        key = _term_key(term)
        if key and key not in seen:
            result.append(IndexedConcept(term))
            seen.add(key)
    return result


def concepts_panel(concepts: list[IndexedConcept], *, language: str = "en") -> str:
    if not concepts:
        return ""

    def label(text: str, **values: int | str) -> str:
        return escape(page_label(language, text).format(**values))

    def term_button(item: IndexedConcept) -> str:
        term = escape(item.term)
        explanation = escape(item.explanation or "")
        return (f'<button type="button" class="concept-term-action" data-concept-term="{term}" '
                f'data-concept-explanation="{explanation}">{term}</button>')

    def rows(items: list[IndexedConcept], list_class: str) -> str:
        explained, chips = [], []
        for item in items:
            button = term_button(item)
            if item.explanation is None:
                chips.append(f'<li class="concept-chip">{button}</li>')
                continue
            ask = (f'<button type="button" class="concept-ask-btn concept-desktop-only" data-ask-concept '
                   f'aria-label="{label("Ask AI about {term}", term=item.term)}">'
                   f'{icon("ask", size=13)}{label("Ask AI")}</button>')
            explained.append(f'<li class="concept-item"><div class="concept-item-head">{button}{ask}</div>'
                             f'<p class="concept-explanation">{escape(item.explanation)}</p></li>')
        entries = f'<ul class="{list_class}" role="list">{"".join(explained)}</ul>' if explained else ""
        pills = f'<ul class="concept-chips" role="list">{"".join(chips)}</ul>' if chips else ""
        return entries + pills

    core = [item for item in concepts if item.tier == "core"]
    related = [item for item in concepts if item.tier == "related"]
    has_explanation = any(item.explanation for item in concepts)
    split = has_explanation and bool(core) and bool(related)
    count = label("{total} keywords · {core} core" if split else "{total} keywords",
                  total=len(concepts), core=len(core))
    header = (f'<div class="concepts-header"><span>{count}</span><span class="concept-desktop-only">'
              f'{label("Click a keyword to ask AI")}</span></div>')
    if split:
        body = (
            f'<section class="concept-section"><h2>{label("Core Keywords")}</h2>{rows(core, "concept-list")}</section>'
            f'<section class="concept-section"><h2>{label("Related Keywords")}</h2>'
            f'{rows(related, "concept-related-grid")}</section>'
        )
    else:
        body = rows(concepts, "concept-related-grid" if related and not core else "concept-list")
    legacy_note = ""
    if not has_explanation:
        message = label("Saved explanations are not available for older articles. Click any keyword to ask AI, "
                        "or regenerate to generate explanations.")
        legacy_note = f'<p class="concept-legacy-note concept-desktop-only">{message}</p>'
    return ('<section class="panel" id="panel-keywords" data-panel="keywords" role="tabpanel" '
            'aria-labelledby="tab-keywords" hidden><div class="panel-inner concept-index">'
            f'{header}{body}{legacy_note}</div></section>')
