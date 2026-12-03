"""Build a navigable concept index from saved article data."""

from bisect import bisect_left, bisect_right
from dataclasses import dataclass, replace
from html import escape
import re
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..ai.models import NoteDocument, ReadingParagraph, lexical_character
from ..models import TranscriptDocument
from ..translation import ReadingEdition, join_translation
from .formatting import time_label
from .icons import icon
from .labels import page_label

if TYPE_CHECKING:
    from .extras import ArticleExtras


_CJK = r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\U00020000-\U000323af]"
_LATIN_WORD = r"[a-zA-Z0-9_\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02af\u0300-\u036f\u1e00-\u1eff]"
_MIXED_SPACE = re.compile(rf"(?<={_CJK})\s+(?={_LATIN_WORD}|{_CJK})|(?<={_LATIN_WORD})\s+(?={_CJK})")
_MIXED_BOUNDARY = re.compile(rf"(?<={_CJK})(?={_LATIN_WORD}|{_CJK})|(?<={_LATIN_WORD})(?={_CJK})")
_LATIN_CHAR = re.compile(_LATIN_WORD)
_SENTENCE_END = re.compile(r"[。！？!?]+|\.(?=\s|$)")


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

    @model_validator(mode="after")
    def require_core_explanation(self) -> "ConceptItem":
        if self.tier == "core" and self.explanation is None:
            raise ValueError("Core concepts require an explanation")
        return self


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
class ConceptAnchor:
    segment_index: int
    start_ms: int
    time_label: str
    chapter_title: str | None


@dataclass(frozen=True)
class ConceptExcerpt:
    text: str
    match_start: int
    match_end: int

    @property
    def matched_phrase(self) -> str:
        return self.text[self.match_start:self.match_end]


@dataclass(frozen=True)
class IndexedConcept:
    term: str
    tier: Literal["core", "related"]
    mention_count: int = 0
    anchors: tuple[ConceptAnchor, ...] = ()
    explanation: str | None = None
    excerpt: ConceptExcerpt | None = None
    chapter_summary: str | None = None


def _term_pattern(term: str) -> re.Pattern[str]:
    # Spaces are optional around CJK characters, but Latin words retain their boundaries.
    term = _MIXED_SPACE.sub("", " ".join(term.split()))
    phrase = r"\s+".join(r"\s*".join(map(re.escape, _MIXED_BOUNDARY.split(word))) for word in term.split())
    before = rf"(?<!{_LATIN_WORD})" if _LATIN_CHAR.fullmatch(term[0]) else ""
    after = rf"(?!{_LATIN_WORD})" if _LATIN_CHAR.fullmatch(term[-1]) else ""
    return re.compile(before + phrase + after, re.IGNORECASE)


def _excerpt(text: str, start: int, end: int) -> ConceptExcerpt:
    sentence_left = max((m.end() for m in _SENTENCE_END.finditer(text, 0, start)), default=0)
    next_stop = _SENTENCE_END.search(text, end)
    sentence_right = next_stop.end() if next_stop else len(text)
    if text[end - 1] in "。！？!?.":
        sentence_right = end
    while sentence_left < start and text[sentence_left].isspace():
        sentence_left += 1
    while sentence_right > end and text[sentence_right - 1].isspace():
        sentence_right -= 1

    room = max(0, 160 - (end - start))
    left = max(sentence_left, start - max(room // 2, room - (sentence_right - end)))
    right = min(sentence_right, end + room - (start - left))
    clipped_left = left > sentence_left
    clipped_right = right < sentence_right

    if clipped_left:
        if left < start and _LATIN_CHAR.fullmatch(text[left - 1]) and _LATIN_CHAR.fullmatch(text[left]):
            while left < start and _LATIN_CHAR.fullmatch(text[left]):
                left += 1
        while left < start and text[left].isspace():
            left += 1
    if clipped_right:
        if right > end and _LATIN_CHAR.fullmatch(text[right - 1]) and _LATIN_CHAR.fullmatch(text[right]):
            while right > end and _LATIN_CHAR.fullmatch(text[right - 1]):
                right -= 1
        while right > end and (text[right - 1].isspace() or text[right - 1] in ",;:"):
            right -= 1

    prefix = "…" if clipped_left else ""
    suffix = "…" if clipped_right else ""
    return ConceptExcerpt(prefix + text[left:right] + suffix, start - left + len(prefix), end - left + len(prefix))


@dataclass(frozen=True)
class _CueText:
    text: str
    offsets: list[int]
    cues: list[int]

    @classmethod
    def from_parts(cls, parts: list[tuple[int, str]], *, language: str = "en") -> "_CueText":
        offsets, cues, chunks = [], [], []
        length = 0
        for cue, part in parts:
            if chunks:
                # Use the same cue boundary as the reading edition without copying either text.
                separator = " " if language == "en" else join_translation([chunks[-1][-1:], part[:1]], language)[1:-1]
                chunks.append(separator)
                length += len(separator)
            cues.append(cue)
            offsets.append(length)
            chunks.append(part)
            length += len(part)
        return cls("".join(chunks), offsets, cues)

    def part_at(self, offset: int) -> int:
        return bisect_right(self.offsets, offset) - 1

    def locate(self, start: int, end: int, *, short_context: bool = False) -> ConceptExcerpt:
        first = self.part_at(start)
        last = self.part_at(end - 1)
        if short_context and first == last:
            cue_end = self.offsets[first + 1] if first + 1 < len(self.offsets) else len(self.text)
            cue = self.text[self.offsets[first]:cue_end].rstrip()
            if len(cue) < 48 and not _SENTENCE_END.search(cue):
                first = max(0, first - 1)
                last = min(len(self.offsets) - 1, last + 1)
        left = self.offsets[first]
        right = self.offsets[last + 1] if last + 1 < len(self.offsets) else len(self.text)
        return _excerpt(self.text[left:right], start - left, end - left)


@dataclass(frozen=True)
class _PolishedParagraph:
    text: str
    source_end: int
    source_offsets: list[int]
    edited_offsets: list[int]

    @classmethod
    def from_source(cls, paragraph: ReadingParagraph, raw: _CueText) -> "_PolishedParagraph":
        left = raw.offsets[paragraph.start_segment_index]
        end = paragraph.end_segment_index + 1
        right = raw.offsets[end] if end < len(raw.offsets) else len(raw.text)
        return cls(
            paragraph.text, right,
            [left + i for i, char in enumerate(raw.text[left:right]) if lexical_character(char)],
            [i for i, char in enumerate(paragraph.text) if lexical_character(char)],
        )

    def excerpt_for_source(self, raw_text: str, start: int, end: int) -> ConceptExcerpt | None:
        if end > self.source_end:
            return None
        first = bisect_left(self.source_offsets, start)
        after = bisect_left(self.source_offsets, end)
        if first == after:
            return None
        # NoteDocument verifies that only punctuation and whitespace differ.
        left, right = self.edited_offsets[first], self.edited_offsets[after - 1] + 1
        prefix = raw_text[start:self.source_offsets[first]]
        suffix = raw_text[self.source_offsets[after - 1] + 1:end]
        if prefix and self.text[max(0, left - len(prefix)):left] == prefix:
            left -= len(prefix)
        if suffix and self.text.startswith(suffix, right):
            right += len(suffix)
        return _excerpt(self.text, left, right)


def _polished_mentions(
    pattern: re.Pattern[str], paragraphs: list[_PolishedParagraph], raw: _CueText,
) -> list[tuple[int, ConceptExcerpt]]:
    mentions = []
    for paragraph in paragraphs:
        for match in pattern.finditer(paragraph.text):
            first = bisect_left(paragraph.edited_offsets, match.start())
            after = bisect_left(paragraph.edited_offsets, match.end())
            if first < after:
                cue = raw.part_at(paragraph.source_offsets[first])
                mentions.append((cue, _excerpt(paragraph.text, *match.span())))
    return mentions


def build_concept_index(
    document: TranscriptDocument, note: NoteDocument | None, extras: "ArticleExtras | None" = None,
    *, edition: ReadingEdition | None = None, language: str = "en",
) -> list[IndexedConcept]:
    """Resolve saved concepts to real cues without rewriting article data."""
    curated = extras.concepts if extras else None
    if curated is not None:
        curated.verify_source(document)
    proposals = curated.concepts if curated else []
    if not proposals and note is None:
        return []

    terms: dict[str, ConceptItem | None] = {item.term: item for item in proposals}
    if not terms:
        seen = set()
        for keyword in note.analysis.keywords:
            term = " ".join(keyword.split())
            key = _term_key(term)
            if key and key not in seen:
                terms[term] = None
                seen.add(key)
    if not terms:
        return []

    segments = document.segments
    sections = [section for section in (extras.reading.sections if extras and extras.reading else [])
                if section.start_segment_index < len(segments)]
    chapters = [chapter for chapter in (note.analysis.chapters if note else [])
                if chapter.start_segment_index < len(segments)
                and chapter.start_ms == segments[chapter.start_segment_index].start_ms]
    navigation = sections or chapters
    chapter_starts = [chapter.start_segment_index for chapter in navigation]
    raw = _CueText.from_parts([(i, segment.text) for i, segment in enumerate(segments)])
    reading_paragraphs = note.analysis.reading_paragraphs if note else []
    paragraph_starts = [paragraph.start_segment_index for paragraph in reading_paragraphs]
    polished = [_PolishedParagraph.from_source(paragraph, raw) for paragraph in reading_paragraphs]
    translated = None
    if edition and edition.is_translated:
        edition.verify(document)
        parts = (list(enumerate(edition.cues)) if edition.cues is not None else
                 [(span.start_index, span.text) for span in edition.spans or []])
        translated = _CueText.from_parts(parts, language=edition.language)

    def anchor(index: int, title: str | None = None) -> ConceptAnchor:
        chapter = bisect_right(chapter_starts, index) - 1
        start_ms = segments[index].start_ms
        return ConceptAnchor(index, start_ms, time_label(start_ms),
                             title or (navigation[chapter].title if chapter >= 0 else None))

    result = []
    excerpts_by_term = {}
    for term, item in terms.items():
        pattern = _term_pattern(term)
        mentions = []
        for match in pattern.finditer(raw.text):
            cue = raw.part_at(match.start())
            paragraph = polished[bisect_right(paragraph_starts, cue) - 1] if polished and translated is None else None
            excerpt = paragraph.excerpt_for_source(raw.text, *match.span()) if paragraph else None
            if excerpt is None:
                excerpt = raw.locate(*match.span(), short_context=not polished)
            mentions.append((cue, excerpt))
        if not mentions and translated is not None:
            mentions = [(translated.cues[translated.part_at(match.start())], translated.locate(*match.span()))
                        for match in pattern.finditer(translated.text)]
        if not mentions and polished:
            mentions = _polished_mentions(pattern, polished, raw)
        excerpts_by_term[term] = [excerpt for _, excerpt in mentions]
        anchors = []
        summary = None
        if mentions:
            indices = list(dict.fromkeys(cue for cue, _ in mentions))
            if len(indices) > 3:
                middle = (segments[indices[0]].start_ms + segments[indices[-1]].start_ms) // 2
                indices = [indices[0], min(indices[1:-1], key=lambda i: abs(segments[i].start_ms - middle)), indices[-1]]
            anchors = [anchor(index) for index in indices]
        elif item is not None and item.segment_index is not None:
            anchors = [anchor(item.segment_index)]
        else:
            for chapter in [*sections, *chapters]:
                if any(pattern.search(text) for text in (chapter.title, getattr(chapter, "label", "") or "", chapter.summary)):
                    anchors = [anchor(chapter.start_segment_index, chapter.title)]
                    summary = chapter.summary
                    break
        result.append(IndexedConcept(term, item.tier if item else "core", len(mentions), tuple(anchors),
                                     item.explanation if item else None, mentions[0][1] if mentions else None, summary))
    if not proposals and len(result) > 5:
        # Use source support to select core entries, preserving editorial order within each tier.
        ranked = sorted(range(len(result)), key=lambda i: (bool(result[i].anchors), result[i].mention_count > 1), reverse=True)
        core = set(ranked[:5])
        result = [item if i in core else replace(item, tier="related") for i, item in enumerate(result)]
    displayed = set()
    for i, item in enumerate(result):
        if item.tier != "core" or item.explanation or item.excerpt is None:
            continue
        if item.excerpt.text in displayed:
            distinct = next((excerpt for excerpt in excerpts_by_term[item.term] if excerpt.text not in displayed), None)
            if distinct is not None:
                item = result[i] = replace(item, excerpt=distinct)
        displayed.add(item.excerpt.text)
    return result


def concepts_panel(concepts: list[IndexedConcept], *, language: str = "en") -> str:
    if not concepts:
        return ""

    def label(text: str, **values: int | str) -> str:
        return escape(page_label(language, text).format(**values), quote=True)

    def concept_attributes(item: IndexedConcept) -> str:
        anchor = item.anchors[0] if item.anchors else None
        attributes = {
            "term": item.term, "cue": str(anchor.segment_index) if anchor else "",
            "time": anchor.time_label if anchor else "", "explanation": item.explanation or "",
            "chapter": (anchor.chapter_title or "") if anchor else "",
        }
        return " ".join(f'data-concept-{name}="{escape(value, quote=True)}"' for name, value in attributes.items())

    def locate(item: IndexedConcept, anchor: ConceptAnchor | None) -> str:
        search = f'data-keyword-search="{escape(item.term, quote=True)}"'
        return f'data-go-cue="{anchor.segment_index}" {search}' if anchor else search

    def core_row(item: IndexedConcept) -> str:
        term = escape(item.term, quote=True)
        first = item.anchors[0] if item.anchors else None
        meta = (label("{count} mention" if item.mention_count == 1 else "{count} mentions", count=item.mention_count)
                if item.mention_count else escape(first.chapter_title or "", quote=True) if first else "")
        metadata = f'<span class="concept-meta">{meta}</span>' if meta else ""
        actions = "".join(
            f'<button type="button" class="concept-action" {locate(item, anchor)} '
            f'aria-label="{label("Locate {term} at {time}", term=item.term, time=anchor.time_label)}">'
            f'{anchor.time_label}</button>' for anchor in item.anchors
        ) if item.mention_count else (
            f'<button type="button" class="concept-action" {locate(item, first)}>'
            f'{label("Locate" if first else "Search")}</button>'
        )
        ask = (f'<button type="button" class="concept-ask-btn concept-desktop-only" data-ask-concept="{term}" '
               f'aria-label="{label("Ask AI about {term}", term=item.term)}">{icon("ask", size=13)}{label("Ask AI")}</button>')
        context = ""
        if item.explanation:
            context = f'<p class="concept-explanation">{escape(item.explanation, quote=True)}</p>'
        elif item.excerpt:
            text, start, end = item.excerpt.text, item.excerpt.match_start, item.excerpt.match_end
            context = (f'<p class="concept-excerpt">{escape(text[:start], quote=True)}'
                       f'<strong>{escape(text[start:end], quote=True)}</strong>{escape(text[end:], quote=True)}</p>')
        elif item.chapter_summary:
            context = f'<p class="concept-explanation">{escape(item.chapter_summary, quote=True)}</p>'
        return (f'<li class="concept-item"><div class="concept-item-head"><div class="concept-name">'
                f'<button type="button" class="concept-term-action" {concept_attributes(item)}>{term}</button>'
                f'{metadata}</div><div class="concept-actions">{actions}{ask}</div></div>{context}</li>')

    def chip(item: IndexedConcept) -> str:
        anchor = item.anchors[0] if item.anchors else None
        time = f'<span class="concept-meta">{anchor.time_label}</span>' if anchor else ""
        action = label("Locate {term} in transcript" if anchor else "Search for {term}", term=item.term)
        return (f'<li class="concept-chip"><button type="button" class="concept-term-action" {concept_attributes(item)}>'
                f'<span>{escape(item.term, quote=True)}</span>{time}</button>'
                f'<button type="button" class="concept-chip-locate concept-desktop-only" {locate(item, anchor)} '
                f'title="{action}" aria-label="{action}">↗</button></li>')

    core = [item for item in concepts if item.tier == "core"]
    related = [item for item in concepts if item.tier == "related"]
    count = label("{total} concepts · {core} core" if core and related else "{total} concepts",
                  total=len(concepts), core=len(core))
    header = (f'<div class="concepts-header"><span>{count}</span><span class="concept-desktop-only">'
              f'{label("Click a concept to ask AI, or jump to source")}</span></div>')
    core_section = (f'<section class="concept-section"><h2>{label("Core Concepts")}</h2>'
                    f'<ul class="concept-list" role="list">{"".join(map(core_row, core))}</ul></section>') if core else ""
    related_section = (f'<section class="concept-section"><h2>{label("Related Concepts")}</h2>'
                       f'<ul class="concept-chips" role="list">{"".join(map(chip, related))}</ul></section>') if related else ""
    return ('<section class="panel" id="panel-keywords" data-panel="keywords" role="tabpanel" '
            'aria-labelledby="tab-keywords" hidden><div class="panel-inner concept-index">'
            f'{header}{core_section}{related_section}</div></section>')
