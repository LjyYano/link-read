from html.parser import HTMLParser
import re

import pytest
from pydantic import ValidationError

from linkread_desktop.ai.models import Chapter, NoteAnalysis, NoteDocument
from linkread_desktop.errors import LinkReadError
from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.renderers.concepts import ConceptItem, ConceptsDocument, build_concept_index
from linkread_desktop.renderers.extras import (
    ArticleExtras, ReadingOverview, ReadingSection, is_extra_json, load_extras, save_missing_extras,
)
from linkread_desktop.renderers.html import render_html


def transcript(*texts, language="en"):
    return TranscriptDocument(
        source=SourceInfo(platform="local", title="Saved talk"), transcript_source="local", language=language,
        segments=[TranscriptSegment(start_ms=102_275 + i * 20_000, text=text) for i, text in enumerate(texts)],
    )


def note(raw, keywords, **analysis):
    return NoteDocument(transcript=raw, provider="codex",
                        analysis=NoteAnalysis(summary="Saved summary.", keywords=keywords, **analysis))


def keywords_panel(html):
    return html.split('id="panel-keywords"', 1)[1].split('</div></section>', 1)[0]


def assert_no_locations(panel):
    assert not re.search(r'\b\d+:\d\d\b|\d+ 处|\d+ mentions?\b|Locate|定位|>Search<|↗', panel)
    for attribute in ('data-go-cue', 'data-keyword-search', 'data-concept-cue', 'data-concept-time',
                      'data-concept-chapter', 'concept-excerpt', 'concept-meta'):
        assert attribute not in panel


def test_legacy_keywords_deduplicate_without_using_transcript_or_chapters():
    raw = transcript('A transcript line mentions AI.', '试玩 GTA 5线上模式。')
    saved = note(raw, [' GTA 5 线上模式 ', 'GTA 5线上模式', 'gta  5线上模式', 'ai', 'AI', 'IP', 'UI',
                       'chapter cue', 'unknown', ''], chapters=[
        Chapter(start_segment_index=0, start_ms=raw.segments[0].start_ms, title='Saved chapter title',
                summary='This chapter is about AI.'),
    ])
    extras = ArticleExtras(reading=ReadingOverview(lead='Lead', sections=[
        ReadingSection(start_segment_index=1, title='Saved section title', label='Chapter cue', summary='Saved section copy.'),
    ]))
    items = build_concept_index(raw, saved, extras)
    assert [item.term for item in items] == ['GTA 5 线上模式', 'ai', 'IP', 'UI', 'chapter cue', 'unknown']
    assert all(item.tier is None and item.explanation is None for item in items)
    page = render_html(saved, extras=extras, language='zh-CN')
    panel = keywords_panel(page)
    assert '<span>关键词</span></button>' in page
    assert '共 6 个关键词' in panel and '点击关键词向 AI 提问' in panel
    assert panel.count('<li class="concept-chip">') == 6
    assert 'class="concept-legacy-note concept-desktop-only"' in panel
    assert '历史文章暂无已保存解释。点击任意关键词可直接问 AI，或在更多菜单中重新整理以生成解释。' in panel
    for unwanted in ('concept-item', 'concept-explanation"', 'concept-section', 'Saved chapter title',
                     'This chapter is about AI.', 'Saved section title', 'Saved section copy.', *[s.text for s in raw.segments]):
        assert unwanted not in panel
    assert_no_locations(panel)


@pytest.mark.parametrize('language, labels', [
    ('en', ('Keywords', '2 keywords · 1 core', 'Core Keywords', 'Related Keywords', 'Ask AI about Baseline')),
    ('zh-CN', ('关键词', '共 2 个关键词 · 1 个核心', '核心关键词', '相关关键词', '向 AI 提问关于Baseline')),
])
def test_saved_core_and_related_explanations_are_rendered_in_their_own_layout(language, labels):
    raw = transcript('This raw line discusses the Baseline.', 'Another cue mentions the Reference.')
    saved = note(raw, ['legacy'])
    extras = ArticleExtras(concepts=ConceptsDocument(concepts=[
        ConceptItem(term='Baseline', tier='core', explanation='The baseline is the first trial.', segment_index=0),
        ConceptItem(term='Reference', tier='related', explanation='A reference allows comparisons with later trials.'),
    ]))
    page = render_html(saved, extras=extras, language=language)
    panel = keywords_panel(page)
    assert f'<span>{labels[0]}</span></button>' in page
    for label in labels[1:]:
        assert label in panel
    assert '<ul class="concept-list" role="list">' in panel
    assert '<ul class="concept-related-grid" role="list">' in panel
    for item in extras.concepts.concepts:
        assert f'<p class="concept-explanation">{item.explanation}</p>' in panel
    assert panel.count('class="concept-ask-btn concept-desktop-only"') == 2
    assert 'concept-legacy-note' not in panel
    assert all(segment.text not in panel for segment in raw.segments)
    assert_no_locations(panel)


def test_single_tier_with_explanations_has_simple_count():
    raw = transcript('Plain saved transcript.')
    extras = ArticleExtras(concepts=ConceptsDocument(concepts=[
        ConceptItem(term='Baseline', tier='core', explanation='The baseline is the first trial.'),
    ]))
    panel = keywords_panel(render_html(raw, extras=extras))
    assert '1 keywords</span>' in panel
    assert 'concept-section' not in panel and 'concept-list' in panel
    assert 'concept-legacy-note' not in panel


@pytest.mark.parametrize('value', [
    {'term': ' ', 'tier': 'related'}, {'term': 'a' * 81, 'tier': 'related'},
    {'term': 'Index', 'tier': 'promoted'}, {'term': 'Index', 'tier': 'core', 'explanation': '  '},
    {'term': 'Index', 'tier': 'core', 'explanation': 'two\nlines'},
    {'term': 'Index', 'tier': 'core', 'explanation': 'a' * 241},
    {'term': 'Index', 'tier': 'related', 'segment_index': '0'},
    {'term': 'Index', 'tier': 'related', 'segment_index': True},
    {'term': 'Index', 'tier': 'related', 'segment_index': -1},
    {'term': 'Index', 'tier': 'related', 'time': '00:10'},
])
def test_sidecar_rejects_bad_types_and_constraints(value):
    with pytest.raises(ValidationError):
        ConceptItem.model_validate(value)


def test_sidecar_rejects_duplicates_and_out_of_range_reference():
    with pytest.raises(ValidationError, match='unique'):
        ConceptsDocument(concepts=[ConceptItem(term=term, tier='related') for term in ('UI 布局', 'ui布局')])
    with pytest.raises(ValidationError, match='integer'):
        ConceptsDocument(version=True, concepts=[])
    raw = transcript('Only one cue.')
    extras = ArticleExtras(concepts=ConceptsDocument(concepts=[ConceptItem(term='Cue', tier='related', segment_index=1)]))
    with pytest.raises(ValueError, match='outside the current transcript'):
        build_concept_index(raw, None, extras)
    with pytest.raises(LinkReadError, match='invalid subtitle reference'):
        render_html(raw, extras=extras)


class Tags(HTMLParser):
    def __init__(self, page):
        super().__init__()
        self.tags = []
        self.feed(page)

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


def test_sidecar_is_optional_persistent_safe_and_discoverable(tmp_path):
    raw = transcript('Only one cue.', 'AI is mentioned here.')
    saved = note(raw, ['legacy'])
    term = '\'"<svg onload="alert(1)">'
    explanation = '<img src="https://external.example/load" onerror="alert(2)">'
    extras = ArticleExtras(concepts=ConceptsDocument(concepts=[
        ConceptItem(term=term, tier='core', segment_index=1, explanation=explanation),
        ConceptItem(term='AI', tier='related'),
    ]))
    source = tmp_path / 'note.json'
    assert load_extras(source).concepts is None
    save_missing_extras(source, ArticleExtras(), extras)
    assert is_extra_json(tmp_path / 'concepts.json') and is_extra_json(tmp_path / 'note.concepts.json')
    assert load_extras(source) == extras
    save_missing_extras(source, ArticleExtras(), ArticleExtras(concepts=ConceptsDocument(concepts=[])))
    assert load_extras(source) == extras
    html = render_html(saved, extras=load_extras(source))
    panel = keywords_panel(html)
    tags = Tags(panel).tags
    core, related = [attrs for tag, attrs in tags if tag == 'button' and 'data-concept-term' in attrs]
    assert core['data-concept-term'] == term and core['data-concept-explanation'] == explanation
    assert related['data-concept-term'] == 'AI' and related['data-concept-explanation'] == ''
    assert panel.count('<li class="concept-chip">') == 1
    assert 'concept-related-grid' not in panel and 'concept-legacy-note' not in panel
    assert '2 keywords · 1 core' in panel
    assert any(tag == 'svg' and attrs.get('width') == attrs.get('height') == '13' and attrs.get('aria-hidden') == 'true'
               for tag, attrs in tags)
    assert not any(name.startswith('on') for _, attrs in tags for name in attrs)
    assert not any(attrs.get(name, '').startswith(('http:', 'https:', '//')) for _, attrs in tags for name in ('src', 'href'))
    assert '.concept-desktop-only,.reader-selection-pill{display:none}' in html
    assert '<html class="linkread-desktop"' not in html
    assert_no_locations(panel)


@pytest.mark.parametrize('keywords', [[], [' ', '', '\t\n']])
def test_raw_and_empty_notes_omit_the_keywords_tab_and_panel(keywords):
    raw = transcript('Plain saved transcript.')
    for document in (raw, note(raw, keywords)):
        page = render_html(document)
        assert 'id="tab-keywords"' not in page and 'id="panel-keywords"' not in page
