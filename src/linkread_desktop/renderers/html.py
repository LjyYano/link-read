"""Render the html-library article layout with validated LinkRead content."""

from html import escape
from importlib.resources import files
import re

from ..ai.models import NoteDocument, lexical_content
from ..ai.polish import group_source_blocks
from ..errors import LinkReadError
from ..models import TranscriptDocument
from ..quotes import QuoteCard, context_bounds
from ..reading_preferences import normalize_reading_preferences
from ..translation import ReadingEdition, page_locale, source_language
from ..user_highlights import UserHighlight
from .concepts import build_concept_index, concepts_panel
from .emphasis import HighlightRange, render_emphasis
from .extras import ArticleExtras, ReadingSection
from .formatting import display_title, duration_label, group_paragraphs, source_link, time_label, video_link
from .notes import highlights_panel, note_quotes, overview_panel, personal_highlight_card
from .icons import icon
from .labels import ZH, page_label
from .overview import note_overview, section_title
from .reading_state import position_fingerprint, reading_state_key
from .shownotes import shownotes_panel
from .templates import fill_template, json_data


_LABELS = {"bilibili": "Bilibili", "youtube": "YouTube", "apple_podcasts": "Apple Podcasts"}


def _metadata(document: TranscriptDocument, language: str) -> str:
    src = document.source
    parts = [f"<span>{escape(src.author)}</span>"] if src.author else []
    if src.published_at:
        parts.append(f'<span title="{page_label(language, "Published")}">{escape(src.published_at[:10])}</span>')
    if src.duration_ms is not None:
        parts.append(f'<span title="{page_label(language, "Duration")}">{duration_label(src.duration_ms)}</span>')
    if source_link(document):
        parts.append(f'<span>{video_link(document, _LABELS[src.platform])}</span>')
    return '<div class="meta">' + "".join(parts) + '</div>' if parts else ""


def _reading_notice(note: NoteDocument | None, language: str) -> str:
    fallback = sum(not item.edited for item in note.analysis.reading_paragraphs) if note else 0
    label = page_label(language, "Original wording kept in {count} paragraph(s)").format(count=fallback)
    description = page_label(language, "The punctuation pass changed some words, so these paragraphs retain the original text. "
        "Nothing was removed, but punctuation may still need attention. This checks wording, not factual accuracy.")
    return f'<details class="callout reading-fallback"><summary>{label}</summary><p>{description}</p></details>' if fallback else ""


def _reading_paragraphs(document: TranscriptDocument, note: NoteDocument | None):
    if note and note.analysis.reading_paragraphs:
        for paragraph in note.analysis.reading_paragraphs:
            yield (paragraph.start_segment_index, paragraph.end_segment_index, paragraph.text,
                   paragraph.subheading, not paragraph.edited, paragraph.bold, paragraph.red)
        return
    if note:
        for block in group_source_blocks(note):
            yield block.start, block.end, block.text, None, False, [], []
        return
    start = 0
    for paragraph in group_paragraphs(document.segments):
        end = start + paragraph.segment_count - 1
        yield start, end, paragraph.text, None, False, [], []
        start = end + 1


def _paragraph_time(document: TranscriptDocument, start_ms: int, cue_time: str, language: str | None) -> str:
    if document.source.platform not in ("youtube", "bilibili") or not (url := source_link(document, start_ms)):
        return ""
    href = escape(url, quote=True)
    label = escape(page_label(language, "Jump to {time} in original video").format(time=cue_time), quote=True)
    return (f'<a class="para-time" href="{href}" target="_blank" rel="noopener noreferrer" '
            f'data-video-jump="{href}" title="{label}" aria-label="{label}">{cue_time}</a>')


def _user_mark_ranges(parts: list[tuple[tuple[int, int], int, int, str]],
                      highlights: list[UserHighlight]) -> dict[tuple[int, int], list[HighlightRange]]:
    """Find the first exact phrase in its cue range, or the first elsewhere."""
    if not highlights or not parts:
        return {}
    strings = []
    spans = []
    offset = 0
    for key, start, end, text in parts:
        # Each normalized space still maps back to the original whitespace.
        spaces = list(re.finditer(r"\s+", text))
        plain = re.sub(r"\s+", " ", text)
        extra = 0
        boundaries = []
        for space in spaces:
            point = space.start() - extra + 1
            extra += len(space[0]) - 1
            if len(space[0]) > 1:
                boundaries.append((point, extra))
        strings.append(plain)
        spans.append((key, start, end, offset, offset + len(plain), boundaries))
        offset += len(plain) + 1
    body = " ".join(strings)
    result = {}
    for highlight in highlights:
        quote = re.sub(r"\s+", " ", highlight.quote)
        start, end = highlight.start_segment_index, highlight.end_segment_index
        candidates = [span for span in spans if start is not None and span[1] <= (end if end is not None else start)
                      and span[2] >= start]
        found = body.find(quote, candidates[0][3], candidates[-1][4]) if candidates else -1
        if found < 0:
            found = body.find(quote)
        if found < 0:
            continue
        for key, _, _, left, right, boundaries in spans:
            begin, finish = max(found, left) - left, min(found + len(quote), right) - left
            if begin < finish:
                actual_begin = begin + next((extra for point, extra in reversed(boundaries) if point <= begin), 0)
                actual_end = finish + next((extra for point, extra in reversed(boundaries) if point <= finish), 0)
                result.setdefault(key, []).append((actual_begin, actual_end, highlight))
    return result


def _article(
    document: TranscriptDocument, note: NoteDocument | None, chapters: list[ReadingSection],
    cards: list[QuoteCard], edition: ReadingEdition | None = None, *, language: str | None = None,
    user_highlights: list[UserHighlight],
) -> tuple[str, str, str]:
    next_chapter = 0
    sections = []
    toc = []
    source_paragraphs = []
    source_lang = source_language(document)
    original_lang = f' lang="{escape(source_lang, quote=True)}"' if source_lang else ""
    translated = edition is not None and edition.is_translated
    source = _reading_paragraphs(document, note)
    if translated:
        blocks = (
            (start, end, text, None, False, [], [], translation)
            for start, end, text, translation in edition.paragraphs(
                document, ((start, end, text) for start, end, text, *_ in source))
        )
    else:
        blocks = ((*block, None) for block in source)
    blocks = list(blocks)
    chunks = [[text] if translation is not None else [chunk for chunk in text.split("\n\n") if chunk.strip()] or [text]
              for _, _, text, _, _, _, _, translation in blocks]
    original_marks = _user_mark_ranges(
        [((index, number), block[0], block[1], chunk)
         for index, (block, parts) in enumerate(zip(blocks, chunks), 1)
         for number, chunk in enumerate(parts, 1)], user_highlights)
    translated_marks = _user_mark_ranges(
        [((index, 1), start, end, translation)
         for index, (start, end, _, _, _, _, _, translation) in enumerate(blocks, 1)
         if translation is not None], user_highlights)
    marked = [(context_bounds(document, card.start_segment_index, card.end_segment_index), card)
              for card in cards if card.bold or card.red]
    for index, (start, end, text, subheading, fallback, bold, red, translation) in enumerate(blocks, 1):
        start_ms = document.segments[start].start_ms
        cue_time = time_label(start_ms)
        timestamp = _paragraph_time(document, start_ms, cue_time, language)
        # A stored paragraph is indivisible. Put a heading before the first
        # paragraph that reaches its source index, even for older notes.
        while next_chapter < len(chapters) and chapters[next_chapter].start_segment_index <= end:
            chapter = chapters[next_chapter]
            next_chapter += 1
            if sections:
                sections.append("</section>")
            target = f"chapter-{chapter.start_segment_index}"
            title = escape(section_title(next_chapter, chapter.title, language=language))
            sections.append(f'<section class="transcript-section" id="{target}"><h2>{title}</h2>')
            toc.append(f'<button type="button" data-go-section="{target}">{title}</button>')
        if not sections:
            sections.append('<section class="transcript-section" id="opening">')
        if translation is not None:
            original = lexical_content(text.replace("\0", ""))
            source_paragraphs.append(original)
            rendered_translation = render_emphasis(
                translation, [], [], user_marks=translated_marks.get((index, 1), ())).replace("\n\n", "<br><br>")
            rendered_original = render_emphasis(
                text, [], [], user_marks=original_marks.get((index, 1), ())).replace("\n\n", "<br><br>")
            sections.append(
                f'<div class="reading-paragraph is-translated-block" id="para-{index}" data-cue-start="{start}" '
                f'data-cue-end="{end}" data-cue-time="{cue_time}" data-reading-token="{position_fingerprint(original)}">'
                f'{timestamp}<p class="reading-translation" lang="{edition.language}">{rendered_translation}</p>'
                f'<p class="reading-original"{original_lang}>{rendered_original}</p></div>'
            )
            continue
        if subheading:
            sections.append(f"<h3>{escape(subheading)}</h3>")
        css = "reading-paragraph unpolished" if fallback else "reading-paragraph"
        for (first, last), card in marked:
            if start <= last and end >= first:
                bold = bold + card.bold
                red = red + card.red
        for number, chunk in enumerate(chunks[index - 1], 1):
            paragraph_id = f"para-{index}" if number == 1 else f"para-{index}-{number}"
            prose = render_emphasis(chunk, bold, red, match_lexical=True, user_marks=original_marks.get((index, number), ()))
            sections.append(
                f'<p class="{css}" id="{paragraph_id}" data-cue-start="{start}" data-cue-end="{end}" data-cue-time="{cue_time}"{original_lang}>'
                f"{timestamp if number == 1 else ''}{prose}</p>"
            )
    sections.append("</section>")
    signature = position_fingerprint("".join(source_paragraphs)) if translated else ""
    return "\n".join(sections), "".join(toc), signature


def _tab(name: str, label: str, *, active: bool = False, hidden: bool = False) -> str:
    css = "tab active" if active else "tab"
    attrs = f'hidden data-pending-tab="{name}"' if hidden else f'id="tab-{name}" data-tab="{name}"'
    return (f'<button type="button" class="{css}" {attrs} '
            f'role="tab" aria-controls="panel-{name}" aria-selected="{str(active).lower()}" '
            f'tabindex="{0 if active else -1}">{icon(name)}<span>{label}</span></button>')


def _language_controls(language: str, *, transcript_active: bool) -> tuple[str, str]:
    translation = page_label(language, "Translation")
    display_language = page_label(language, "Display language")
    language_label = page_label(language, "Language")
    hidden = "" if transcript_active else " hidden"
    pill = (f'<button type="button" id="reader-language-toggle" class="reader-tool-button reader-language-toggle" '
            f'aria-label="{display_language} · {translation}" title="{display_language}"{hidden}>'
            f'{icon("languages")}<span>{translation}</span></button>')
    options = "".join(
        f'<button type="button" data-lang-choice value="{mode}" aria-pressed="{str(mode == "translated").lower()}">'
        f'{page_label(language, label)}</button>'
        for mode, label in (("translated", "Translation"), ("bilingual", "Bilingual"), ("original", "Original"))
    )
    group = (f'<div class="reader-appearance-group" role="group" aria-label="{language_label}">'
             f'<span class="reader-popover-label">{language_label}</span><div class="reader-segmented">{options}</div></div>')
    return pill, group


# Intrinsic size reserves the cover's box before it decodes; podcasts are square.
_COVER_SIZE = {"apple_podcasts": ("600", "600", " is-square")}


def _cover(platform: str, cover_url: str | None) -> str:
    """Optional decoration beside the title: anything untrusted leaves the text-only header."""
    # covers imports the renderers package, so this import has to stay local.
    from ..covers import valid_cover_source
    source = valid_cover_source(cover_url)
    if source is None:
        return ""
    width, height, square = _COVER_SIZE.get(platform, ("480", "270", ""))
    return (f'<img class="article-cover{square}" src="{escape(source, quote=True)}" alt="" '
            f'width="{width}" height="{height}" decoding="async" referrerpolicy="no-referrer">')


def render_html(
    document: TranscriptDocument | NoteDocument, *, home_href: str | None = None,
    category: str | None = None, description: str | None = None, extras: ArticleExtras | None = None,
    title: str | None = None, reading_state: dict | None = None, edition: ReadingEdition | None = None,
    language: str | None = None, cover_url: str | None = None, cover_platform: str | None = None,
    reading_preferences: dict | None = None, user_highlights: list[UserHighlight] | None = None,
) -> str:
    """Fill the bundled html-library article template for single-file offline use."""
    reading = normalize_reading_preferences(reading_preferences)
    note = document if isinstance(document, NoteDocument) else None
    transcript = note.transcript if note else document
    if edition:
        edition.verify(transcript)
    language = language or (page_locale(transcript, edition.language) if edition else "en")
    def label(text: str) -> str:
        return page_label(language, text)

    title = title if title is not None else display_title(transcript)
    overview = extras.reading if extras else None
    if overview is None and note:
        overview = note_overview(note)
    chapters = overview.sections if overview else []
    if chapters and chapters[-1].start_segment_index >= len(transcript.segments):
        raise LinkReadError("The subtitle indexes in the article contents are outside the current transcript")
    if extras and extras.quotes:
        try:
            extras.quotes.verify_source(transcript)
        except ValueError as exc:
            raise LinkReadError(f"The quotes file is invalid: {exc}") from exc
        cards = extras.quotes.cards
    else:
        cards = note_quotes(note, language=language) if note else []
    personal = [item.grounded(transcript) for item in (user_highlights or [])]
    article, toc, signature = _article(transcript, note, chapters, cards, edition, language=language,
                                       user_highlights=personal)
    translated = edition is not None and edition.is_translated
    panels = {}
    try:
        concepts = build_concept_index(transcript, note, extras)
    except ValueError as exc:
        raise LinkReadError("The concepts file has an invalid subtitle reference") from exc
    if concepts:
        panels["keywords"] = concepts_panel(concepts, language=language)
    initial_tab = "summary" if (reading["defaultTab"] == "summary" and overview is not None) else "transcript"
    if overview:
        panels["summary"] = overview_panel(overview, language=language, active=(initial_tab == "summary"))
    resources = files(__package__)
    mindmap_style = ""
    mindmap_scripts = ""
    if extras and extras.mindmap:
        panels["mindmap"] = fill_template("mindmap.html", {
            "MINDMAP_DATA": json_data(extras.mindmap),
        }, language=language)
        css = resources.joinpath("mindmap.css").read_text(encoding="utf-8")
        mindmap_style = f'<style id="yano-car-cost-mindmap-style">\n{css}</style>'
        vendor = resources.joinpath("vendor")
        notices = "\n\n".join(vendor.joinpath(f"{name}.LICENSE.txt").read_text(encoding="utf-8")
                              for name in ("d3", "markmap", "jsx-dom", "js-yaml"))
        library_sources = [vendor.joinpath(filename) for filename in (
            "d3.min.js", "markmap-lib.min.js", "markmap-view.min.js",
        )]
        libraries = "\n".join(f'<script>\n{resource.read_text(encoding="utf-8")}\n</script>'
                              for resource in library_sources)
        script = resources.joinpath("mindmap.js").read_text(encoding="utf-8")
        mindmap_scripts = (f'<!--\n{notices}\n-->\n{libraries}\n'
                           f'<script id="yano-car-cost-mindmap-init">\n{script}</script>')
    panels["highlights"] = highlights_panel(transcript, cards, title=title, language=language, edition=edition,
                                            user_highlights=personal)
    shownotes = shownotes_panel(transcript.source, transcript=transcript, language=language)
    if shownotes:
        panels["shownotes"] = shownotes
    tabs = {
        "summary": "Summary", "mindmap": "Mindmap", "transcript": "Transcript", "keywords": "Keywords",
        "highlights": "Highlights", "shownotes": "Shownotes",
    }
    tabs_html = "".join(_tab(name, label(text), active=(name == initial_tab),
                             hidden=name == "highlights" and not (cards or personal)) for name, text in tabs.items()
                        if name in panels or name == "transcript")
    home = escape(home_href, quote=True) if home_href is not None else None
    state = reading_state or {}
    read, starred = state.get("isRead") is True, state.get("isStarred") is True
    action = label("Mark Unread" if read else "Mark Complete")
    reading_actions = (
        f'<div class="reading-actions" data-reading-actions data-reading-key="{escape(reading_state_key(transcript), quote=True)}" '
        f'data-is-read="{str(read).lower()}" data-is-starred="{str(starred).lower()}">'
        f'<button type="button" data-reading-complete aria-pressed="{str(read).lower()}" '
        f'aria-label="{action}" title="{action}">{icon("complete")}</button>'
        f'<button type="button" data-reading-star aria-pressed="{str(starred).lower()}">{icon("star")}'
        f'<span>{label("Starred" if starred else "Star")}</span></button></div>'
    )
    strings = json_data(ZH if language == "zh-CN" else {})
    cover = _cover(cover_platform or transcript.source.platform, cover_url) if reading["showCover"] else ""
    html_attr_parts = []
    if reading["theme"] != "auto":
        html_attr_parts.append(f'data-theme="{reading["theme"]}"')
    html_attr_parts.append(f'data-reading-font="{reading["fontFamily"]}"')
    html_attr_parts.append(f'data-reading-width="{reading["lineWidth"]}"')
    html_attr_parts.append(f'data-reading-spacing="{reading["lineSpacing"]}"')
    html_attr_parts.append(f'data-reading-highlights="{"on" if reading["showHighlights"] else "off"}"')
    html_attr_parts.append(f'data-reading-cover="{"show" if reading["showCover"] else "hide"}"')
    if transcript.source.platform in ("youtube", "bilibili") and source_link(transcript):
        html_attr_parts.append("data-video-times")
    if translated:
        html_attr_parts.append('data-has-translation="true" data-lang-view="translated"')
    html_attrs = " " + " ".join(html_attr_parts)
    style_vars = [f"--reading-font-size:{reading['fontSize']}px"]
    if reading["customFont"]:
        style_vars.append(f'--font-reading-custom:"{reading["customFont"]}",var(--font)')
    reading_style = f'<style id="linkread-reading-style">:root{{{";".join(style_vars)}}}</style>'
    transcript_panel_attrs = 'class="panel active"' if initial_tab == "transcript" else 'class="panel" hidden'
    language_tool, language_group = _language_controls(language, transcript_active=initial_tab == "transcript") if translated else ("", "")
    contents = label("Contents")
    contents_tool = ""
    if toc:
        hidden = " hidden" if initial_tab != "transcript" else ""
        contents_tool = (
            f'<div class="reader-tool reader-toc"{hidden}>'
            f'<button type="button" class="reader-tool-button" id="reader-toc-toggle" '
            f'aria-label="{contents}" aria-controls="reader-toc" aria-expanded="false">{icon("contents")}</button>'
            f'<nav class="reader-popover" id="reader-toc" aria-label="{contents}" hidden>{toc}</nav></div>'
        )
    return fill_template("reader.html", {
        "PAGE_LANGUAGE": "zh-CN" if language == "zh-CN" else "en",
        "HTML_ATTRS": html_attrs,
        "READING_STYLE": reading_style,
        "READING_DEFAULTS": json_data(reading),
        "TRANSCRIPT_PANEL_ATTRS": transcript_panel_attrs,
        "TITLE": escape(title),
        "DESCRIPTION": escape(description or (overview.lead if overview else title)),
        "HOME": f'<a href="{home}">{label("Library")}</a>' if home else f'<span>{label("Library")}</span>',
        "CATEGORY": f'<span>/</span><span>{escape(category)}</span>' if category else "",
        "COVER": cover,
        "HERO_CLASS": " has-cover" if cover else "",
        "METADATA": _metadata(transcript, language),
        "READING_ACTIONS": reading_actions,
        "TABS": tabs_html,
        "CONTENTS_TOOL": contents_tool,
        "LANGUAGE_TOOL": language_tool,
        "LANGUAGE_GROUP": language_group,
        "READING_NOTICE": "" if translated else _reading_notice(note, language),
        "READING_SIGNATURE": f' data-reading-signature="{signature}"' if signature else "",
        "ARTICLE": article,
        "SUMMARY_PANEL": panels.get("summary", ""),
        "MINDMAP_PANEL": panels.get("mindmap", ""),
        "MINDMAP_STYLE": mindmap_style,
        "MINDMAP_SCRIPTS": mindmap_scripts,
        "KEYWORDS_PANEL": panels.get("keywords", ""),
        "HIGHLIGHTS_PANEL": panels.get("highlights", ""),
        "USER_HIGHLIGHTS": json_data([item.model_dump(by_alias=True) for item in personal]),
        "USER_HIGHLIGHT_CARD": personal_highlight_card(None, language),
        "SHOWNOTES_PANEL": panels.get("shownotes", ""),
        "READER_LABELS": strings,
        "READER_SCRIPT": (resources.joinpath("reading-position.js").read_text(encoding="utf-8")
                          + "\n" + resources.joinpath("reader.js").read_text(encoding="utf-8")),
    }, language=language)
