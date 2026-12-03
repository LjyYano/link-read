"""Render verifiable inline emphasis as escaped HTML."""

from collections.abc import Sequence
from html import escape

from ..ai.models import lexical_character, lexical_content
from ..user_highlights import UserHighlight

HighlightRange = tuple[int, int, UserHighlight]


def render_emphasis(text: str, bold: list[str], red: list[str], *, match_lexical: bool = False,
                    user_marks: Sequence[HighlightRange] = ()) -> str:
    if not bold and not red and not user_marks:
        return escape(text)
    marks = []
    if match_lexical and (bold or red):
        positions = [index for index, char in enumerate(text) if lexical_character(char)]
        lexical = "".join(text[i] for i in positions)
    for phrases, is_red in ((bold, False), (red, True)):
        for phrase in phrases:
            start = text.find(phrase)
            if start >= 0:
                marks.append((start, start + len(phrase), is_red))
            elif match_lexical:
                plain_phrase = lexical_content(phrase)
                offset = lexical.find(plain_phrase)
                if plain_phrase and offset >= 0:
                    marks.append((positions[offset], positions[offset + len(plain_phrase) - 1] + 1, is_red))
    points = sorted({0, len(text), *(point for start, end, _ in marks + list(user_marks) for point in (start, end))})
    parts = []
    for left, right in zip(points, points[1:]):
        fragment = escape(text[left:right])
        active = [is_red for start, end, is_red in marks if start <= left and right <= end]
        if active:
            style = ' class="red"' if any(active) else ''
            fragment = f"<strong{style}>{fragment}</strong>"
        for start, end, highlight in user_marks:
            if start <= left and right <= end:
                note = ' data-has-note="true"' if highlight.note.strip() else ""
                fragment = (f'<mark class="user-hl" data-hl-id="{highlight.id}" '
                            f'data-hl-color="{highlight.color}"{note}>{fragment}</mark>')
        parts.append(fragment)
    return "".join(parts)
