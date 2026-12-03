"""Map analysis to the html-library summary and quote layouts."""

from html import escape

from ..ai.models import NoteDocument
from ..models import TranscriptDocument
from ..quotes import QuoteCard, context_bounds, cue_text
from ..translation import ReadingEdition
from ..user_highlights import UserHighlight
from .emphasis import render_emphasis
from .extras import ReadingOverview
from .formatting import display_title, source_link, time_label, video_link
from .labels import page_label
from .templates import fill_template


def _panel(name: str, content: str, *, active: bool = False) -> str:
    css = "panel active" if active else "panel"
    hidden = "" if active else " hidden"
    return (f'<section class="{css}" id="panel-{name}" data-panel="{name}" '
            f'role="tabpanel" aria-labelledby="tab-{name}"{hidden}>'
            f'<div class="panel-inner">{content}</div></section>')


def overview_panel(overview: ReadingOverview, *, language: str = "en", active: bool = False) -> str:
    summary = [f'<p class="summary-lead">{escape(overview.lead)}</p>']
    summary.extend(
        f'<a class="summary-line" href="#chapter-{section.start_segment_index}" '
        f'data-go-section="chapter-{section.start_segment_index}" '
        f'title="{page_label(language, "Read section: ")}{escape(section.title, quote=True)}">'
        f'<strong>{escape(section.label or section.title)}</strong>'
        f'<p>{escape(section.summary)}</p></a>' for section in overview.sections
    )
    if overview.source_note:
        summary.append(f'<p class="source-caveat">{escape(overview.source_note)}</p>')
    return _panel("summary", "".join(summary), active=active)


def note_quotes(note: NoteDocument, *, language: str = "en") -> list[QuoteCard]:
    """Render existing exact excerpts with the same cards when no sidecar is present."""
    raw = note.transcript
    return [QuoteCard(
        title=page_label(language, "Excerpt"), start_segment_index=item.start_segment_index, end_segment_index=item.end_segment_index,
        front=item.text, back=cue_text(raw, *context_bounds(raw, item.start_segment_index, item.end_segment_index)),
    ) for item in note.analysis.highlights]


def personal_highlight_card(highlight: UserHighlight | None, language: str) -> str:
    def label(text: str) -> str:
        return page_label(language, text)
    cue = highlight.start_segment_index if highlight else None
    href = f'#cue-{cue}' if cue is not None else ""
    time_attrs = f'href="{href}"' if href else "hidden"
    time = escape(highlight.time_label or "") if highlight else ""
    quote = escape(highlight.quote) if highlight else ""
    note = escape(highlight.note) if highlight and highlight.note.strip() else ""
    return (
        f'<article class="user-hl-card" data-hl-card="{highlight.id if highlight else ""}" '
        f'data-hl-color="{highlight.color if highlight else "amber"}">'
        f'<a class="user-hl-time" {time_attrs}>{time}</a>'
        f'<blockquote>{quote}</blockquote><p class="user-hl-note"{" hidden" if not note else ""}>{note}</p>'
        f'<div class="user-hl-actions"><button type="button" data-hl-copy>{label("Copy with source")}</button>'
        f'<button type="button" class="user-hl-desktop-only" data-hl-edit>{label("Edit")}</button>'
        f'<button type="button" class="user-hl-desktop-only" data-hl-delete>{label("Delete")}</button></div></article>'
    )


def highlights_panel(document: TranscriptDocument, cards: list[QuoteCard], *, title: str | None = None,
                     language: str = "en", edition: ReadingEdition | None = None,
                     user_highlights: list[UserHighlight] | None = None) -> str:
    rendered = []
    for index, card in enumerate(cards, 1):
        start_ms = document.segments[card.start_segment_index].start_ms
        end_ms = document.segments[card.end_segment_index].end_ms
        time = time_label(start_ms)
        if end_ms is not None:
            time += f"–{time_label(end_ms)}"
        source_label = page_label(language, "Original episode" if document.source.platform == "apple_podcasts" else "Original video")
        translation = ""
        excerpt = edition.excerpt(card.start_segment_index, card.end_segment_index) if edition else None
        if excerpt:
            translation = (f'<p class="quote-translation" lang="{edition.language}">'
                           f'<span>{page_label(language, "Translation")}</span>{escape(excerpt)}</p>')
        rendered.append(fill_template("quote-card.html", {
            "COPY_TITLE": escape(title if title is not None else display_title(document), quote=True),
            "COPY_AUTHOR": escape(document.source.author or "", quote=True),
            "COPY_SOURCE": escape(source_link(document, start_ms) or "", quote=True),
            "COPY_SOURCE_LABEL": source_label,
            "COPY_MENU_ID": f"quote-copy-menu-{index}",
            "TITLE": f"{index:02d} · {escape(card.title)}",
            "TIME": escape(time),
            "QUOTE_SOURCE": (f'<div class="small-time quote-source">{video_link(document, source_label + " ↗", start_ms)}</div>'
                             if source_link(document, start_ms) else ""),
            "FRONT": render_emphasis(card.front, card.bold, card.red),
            "BACK": render_emphasis(card.back, card.bold, card.red),
            "QUOTE_TRANSLATION": translation,
            "CUE": str(card.start_segment_index),
        }, language=language))
    user_cards = "".join(personal_highlight_card(item, language) for item in (user_highlights or []))
    identity = escape(" · ".join(filter(None, [title or display_title(document), document.source.author])), quote=True)
    source = escape(source_link(document) or "", quote=True)
    personal = (
        f'<div id="my-highlights" data-copy-identity="{identity}" data-copy-source="{source}"'
        f'{" hidden" if not user_cards else ""}><h2>{page_label(language, "My Highlights")}</h2>'
        f'<div class="user-hl-cards">{user_cards}</div></div>'
    )
    ai = (f'<div id="ai-highlights"><h2{"" if user_cards else " hidden"}>{page_label(language, "AI Highlights")}</h2>'
          f'<div class="anki-cards">{"".join(rendered)}</div></div>') if rendered else ""
    return _panel("highlights", personal + ai)
