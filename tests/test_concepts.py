from html.parser import HTMLParser

import pytest
from pydantic import ValidationError

from linkread_desktop.ai.models import Chapter, NoteAnalysis, NoteDocument, ReadingParagraph
from linkread_desktop.errors import LinkReadError
from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.renderers.concepts import ConceptItem, ConceptsDocument, _excerpt, build_concept_index
from linkread_desktop.renderers.extras import (
    ArticleExtras, ReadingOverview, ReadingSection, is_extra_json, load_extras, save_missing_extras,
)
from linkread_desktop.renderers.html import render_html
from linkread_desktop.translation import ReadingEdition, _digest


def transcript(*texts, language="en"):
    return TranscriptDocument(
        source=SourceInfo(platform="local", title="Saved talk"), transcript_source="local", language=language,
        segments=[TranscriptSegment(start_ms=102_275 + i * 20_000, text=text) for i, text in enumerate(texts)],
    )


def note(raw, keywords, **analysis):
    return NoteDocument(transcript=raw, provider="codex",
                        analysis=NoteAnalysis(summary="Saved summary.", keywords=keywords, **analysis))


def test_legacy_index_preserves_spelling_counts_and_real_timestamps():
    raw = transcript('Someone said the captain picked up this guide.', '开场。试玩 GTA 5线上模式。结束。',
                     'AI 和 AI。界面UI。', 'AI later', 'AI again', 'Final AI check', 'AI closing')
    saved = note(raw, [' GTA 5 线上模式 ', 'GTA 5线上模式', 'gta  5线上模式', 'ai', 'AI', 'IP', 'UI', 'guide'])
    items = {item.term: item for item in build_concept_index(raw, saved)}
    assert list(items) == ['GTA 5 线上模式', 'ai', 'IP', 'UI', 'guide']
    assert all(item.tier == 'core' and item.explanation is None for item in items.values())
    gta = items['GTA 5 线上模式']
    assert gta.mention_count == 1
    assert gta.excerpt.text == '试玩 GTA 5线上模式。'
    assert gta.excerpt.matched_phrase == 'GTA 5线上模式'
    assert gta.anchors[0].start_ms == raw.segments[1].start_ms == 122_275
    assert gta.anchors[0].time_label == '02:02'
    assert items['IP'].mention_count == 0 and items['IP'].anchors == ()
    assert items['ai'].mention_count == 6
    assert [anchor.segment_index for anchor in items['ai'].anchors] == [2, 4, 6]
    assert items['UI'].mention_count == 1
    assert '<strong>GTA 5线上模式</strong>' in render_html(saved)


def test_legacy_ranking_keeps_distinct_terms_and_uses_saved_chapter_context():
    raw = transcript('A web site and a website.', 'Another opening.', 'The article continues.', 'A precise ending.')
    saved = note(raw, ['unknown', 'web site', 'website', 'sketched', 'chapter cue', 'ending', 'opening'], chapters=[
        Chapter(start_segment_index=0, start_ms=raw.segments[0].start_ms, title='Opening', summary='Introduces the piece.'),
        Chapter(start_segment_index=2, start_ms=raw.segments[2].start_ms, title='Sketch', summary='A sketched idea.'),
    ])
    extras = ArticleExtras(reading=ReadingOverview(lead='Lead', sections=[
        ReadingSection(start_segment_index=1, title='Saved section', label='Chapter cue', summary='Saved section copy.'),
    ]))
    items = {item.term: item for item in build_concept_index(raw, saved, extras)}
    assert [term for term, item in items.items() if item.tier == 'core'] == [
        'web site', 'website', 'sketched', 'chapter cue', 'ending',
    ]
    assert [term for term, item in items.items() if item.tier == 'related'] == ['unknown', 'opening']
    assert items['web site'].mention_count == items['website'].mention_count == 1
    legacy, overview = items['sketched'], items['chapter cue']
    assert (legacy.mention_count, legacy.explanation, legacy.excerpt) == (0, None, None)
    assert legacy.chapter_summary == 'A sketched idea.'
    assert legacy.anchors[0].chapter_title == 'Sketch'
    assert legacy.anchors[0].start_ms == raw.segments[2].start_ms
    assert overview.chapter_summary == 'Saved section copy.'
    assert overview.anchors[0].chapter_title == 'Saved section'
    assert overview.anchors[0].segment_index == 1
    unknown = items['unknown']
    assert (unknown.anchors, unknown.explanation, unknown.excerpt, unknown.chapter_summary) == ((), None, None, None)
    page = render_html(saved, extras=extras, language='zh-CN')
    assert '共 7 个概念 · 5 个核心' in page and '相关概念' in page and '概念索引' in page
    assert 'data-go-cue="1" data-keyword-search="chapter cue">定位</button>' in page


def test_polished_only_matches_keep_paragraph_wording_and_original_cue():
    raw = transcript('We introduce it.', 'A period.', 'marks the break.')
    saved = note(raw, ['period marks'], reading_paragraphs=[
        ReadingParagraph(start_segment_index=0, end_segment_index=2, text='We introduce it. A period marks the break.'),
    ])
    item, = build_concept_index(raw, saved)
    assert item.mention_count == 1 and item.anchors[0].segment_index == 1
    assert item.excerpt.matched_phrase == 'period marks'
    assert item.excerpt.text == 'A period marks the break.'


def test_raw_match_uses_punctuated_paragraph_with_the_exact_source_anchor():
    raw = transcript('Earlier in the talk', 'Use', 'runtime verification', 'to catch errors')
    saved = note(raw, ['runtime verification'], reading_paragraphs=[
        ReadingParagraph(start_segment_index=0, end_segment_index=0, text='Earlier in the talk.'),
        ReadingParagraph(start_segment_index=1, end_segment_index=3, text='Use runtime verification to catch errors.'),
    ])
    item, = build_concept_index(raw, saved)
    assert item.mention_count == 1
    assert item.anchors[0].segment_index == 2
    assert item.anchors[0].start_ms == raw.segments[2].start_ms
    assert item.excerpt.text == 'Use runtime verification to catch errors.'
    assert item.excerpt.matched_phrase == 'runtime verification'


def test_short_unpunctuated_raw_match_includes_neighboring_cues():
    raw = transcript('An earlier sentence.', 'We rely on', 'runtime verification', 'to catch errors.', 'Next point.')
    item, = build_concept_index(raw, note(raw, ['runtime verification']))
    assert item.excerpt.text == 'We rely on runtime verification to catch errors.'
    assert item.excerpt.matched_phrase == 'runtime verification'
    assert item.anchors[0].segment_index == 2
    assert item.anchors[0].start_ms == raw.segments[2].start_ms


def test_long_excerpt_trims_partial_words_and_punctuation_at_both_edges():
    phrase = 'Énergy  Storage'
    before = 'measurements ' * 10
    after = ' ' + 'observations,;: ' * 10 + 'continue.'
    raw = transcript(before + phrase + after)
    saved = note(raw, ['énergy storage'])
    item, = build_concept_index(raw, saved)
    excerpt = item.excerpt

    assert excerpt.text == '…' + 'measurements ' * 5 + phrase + ' observations,;:' * 3 + ' observations…'
    assert excerpt.matched_phrase == phrase
    assert f'<strong>{phrase}</strong>' in render_html(saved)


@pytest.mark.parametrize(('before', 'after', 'expected'), [
    ('', ' observations' * 16 + '.', 'Énergy  Storage' + ' observations' * 11 + '…'),
    ('measurements ' * 16, ' works.', '…' + 'measurements ' * 10 + 'Énergy  Storage works.'),
])
def test_long_excerpt_marks_only_the_clipped_edge(before, after, expected):
    phrase = 'Énergy  Storage'
    excerpt = _excerpt(before + phrase + after, len(before), len(before) + len(phrase))

    assert excerpt.text == expected
    assert excerpt.matched_phrase == phrase


@pytest.mark.parametrize('after', [' works.', ' observations' * 11 + ' x.'])
def test_complete_excerpt_omits_ellipses(after):
    before = 'Earlier context.  '
    phrase = 'Énergy Storage'
    start = len(before)
    excerpt = _excerpt(before + phrase + after + ' Next sentence.', start, start + len(phrase))

    assert excerpt.text == phrase + after
    assert excerpt.matched_phrase == phrase


def test_excerpt_trimming_preserves_matched_punctuation():
    phrase = 'Keep it:'
    excerpt = _excerpt(phrase + ',;: ' + 'observations' * 16 + '.', 0, len(phrase))

    assert excerpt.text == phrase + '…'
    assert excerpt.matched_phrase == phrase


def test_core_concepts_prefer_distinct_excerpts_without_reordering_anchors():
    shared = 'GTA 6 让人重新关注 GTA。'
    dedicated = 'GTA 6 的预算创下新高。'
    raw = transcript(shared, shared, dedicated, language='zh')
    gta, sequel = build_concept_index(raw, note(raw, ['GTA', 'GTA 6']))
    assert gta.excerpt.text == shared
    assert sequel.excerpt.text == dedicated
    assert sequel.excerpt.matched_phrase == 'GTA 6'
    assert sequel.mention_count == 3
    assert [anchor.start_ms for anchor in sequel.anchors] == [segment.start_ms for segment in raw.segments]


@pytest.mark.parametrize('version', [1, 2])
def test_translated_mentions_use_the_saved_span_and_source_timestamp(version):
    raw = transcript('Bienvenidos.', 'Anunciamos el proyecto.', 'Este es el plan.', language='es')
    saved = note(raw, ['reading index'])
    edition = ReadingEdition(version=version, language='en', source_digest=_digest(raw), **(
        {'cues': ['Welcome.', 'Meet the reading', 'index.']} if version == 1 else {'spans': [
            {'start_index': 0, 'end_index': 0, 'text': 'Welcome.'},
            {'start_index': 1, 'end_index': 2, 'text': 'Meet the reading index.'},
        ]}
    ))
    item, = build_concept_index(raw, saved, edition=edition)
    assert item.mention_count == 1 and item.anchors[0].segment_index == 1
    assert item.anchors[0].time_label == '02:02'
    assert item.excerpt.text == 'Meet the reading index.'


@pytest.mark.parametrize('value', [
    {'term': ' ', 'tier': 'related'}, {'term': 'a' * 81, 'tier': 'related'},
    {'term': 'Index', 'tier': 'promoted'}, {'term': 'Index', 'tier': 'core'},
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
    items = build_concept_index(raw, saved, extras)
    assert [item.term for item in items] == [term, 'AI']
    assert items[0].mention_count == 0 and items[0].anchors[0].start_ms == raw.segments[1].start_ms
    assert items[1].mention_count == 1 and items[1].anchors[0].segment_index == 1
    html = render_html(saved, extras=load_extras(source))
    tags = Tags(html).tags
    core, related = [attrs for tag, attrs in tags if tag == 'button' and 'data-concept-term' in attrs]
    assert core['data-concept-term'] == term and core['data-concept-explanation'] == explanation
    assert core['data-concept-cue'] == related['data-concept-cue'] == '1'
    assert '2 concepts · 1 core' in html
    assert 'class="concept-ask-btn concept-desktop-only"' in html
    assert any(tag == 'svg' and attrs.get('width') == attrs.get('height') == '13' and attrs.get('aria-hidden') == 'true'
               for tag, attrs in tags)
    assert not any(name.startswith('on') for _, attrs in tags for name in attrs)
    assert not any(attrs.get(name, '').startswith(('http:', 'https:', '//')) for _, attrs in tags for name in ('src', 'href'))
    assert '.concept-desktop-only,.reader-selection-pill{display:none}' in html
    assert '<html class="linkread-desktop"' not in html
    assert 'keyword-cloud' not in html


@pytest.mark.parametrize('keywords', [[], [' ', '', '\t\n']])
def test_raw_and_empty_notes_omit_the_concept_tab_and_panel(keywords):
    raw = transcript('Plain saved transcript.')
    for document in (raw, note(raw, keywords)):
        page = render_html(document)
        assert 'id="tab-keywords"' not in page and 'id="panel-keywords"' not in page
