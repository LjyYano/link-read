import json
import re
import subprocess
from html import unescape
from pathlib import Path

import pytest
from pydantic import ValidationError

from linkread_desktop.ai.models import NoteDocument, lexical_content
from linkread_desktop.ai.pipeline import CHUNK_SCHEMA, enrich, split_chunks
from linkread_desktop.ai.polish import POLISH_SCHEMA, polish_reading
from linkread_desktop.ai.provider import ClaudeProvider, CodexProvider, ProviderError
from linkread_desktop.ai.publication import complete_extras
from linkread_desktop.generation import generate_article
from linkread_desktop.errors import LinkReadError
from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.renderers.extras import ArticleExtras, load_extras
from linkread_desktop.renderers.html import render_html
from linkread_desktop.renderers.markdown import render_markdown
from linkread_desktop.renderers.site import build_site, load_document


class FakeProvider:
    name = "codex"

    def __init__(self):
        self.prompts = []
        self.calls = []

    def generate(self, prompt, schema, *, timeout_seconds):
        fields = schema["required"]
        self.calls.append(fields)
        if schema == POLISH_SCHEMA:
            blocks = json.loads(prompt.split("字幕块 JSON（index 只在本次输入中有效）：\n")[1])
            return {"blocks": [{"index": item["index"], "text": item["text"] + "。", "subheading": None,
                                "bold": [], "red": []}
                               for item in blocks]}
        if schema != CHUNK_SCHEMA:
            inputs = json.loads(prompt.split("素材 JSON：\n")[1])
            material = {
                "catalog": {"category": "技术与 AI", "tags": ["字幕阅读", "知识整理"]},
                "reading": {"lead": "一段全文导语。", "sections": [
                    {"index": 0, "title": "主题开场", "label": "开场", "summary": "这个主题的引入。"},
                ]},
                "mindmap": {"root": "全篇主题", "branches": [
                    {"topic": "内容", "details": ["开篇观点"]}, {"topic": "总结", "details": ["收束主题"]},
                ]},
            }
            if "quotes" in fields:
                material["quotes"] = [{
                    "index": 0, "title": "开篇观点", "bold": ["用于学习"], "red": ["原始字幕"],
                }]
            if "concepts" in fields:
                material["concepts"] = [
                    {"term": "视频阅读", "tier": "core", "explanation": "从字幕中提取可阅读的内容。"},
                    {"term": "知识整理", "tier": "related", "explanation": "把内容按主题组织，方便复习。"},
                ]
            assert set(fields) <= material.keys()
            if "reading" in fields and len(inputs["section_candidates"]) > 1:
                material["reading"]["sections"].append({
                    "index": len(inputs["section_candidates"]) - 1, "title": "后半段主题", "label": "收束",
                    "summary": "后续内容。",
                })
            return {name: material[name] for name in fields}
        self.prompts.append(prompt)
        subtitles = json.loads(prompt.split("字幕 JSON（每项为 [index, text]，index 仅在当前分块内有效）：\n")[1])
        assert len(subtitles) > 0
        assert all(item[0] == index and isinstance(item[1], str) for index, item in enumerate(subtitles))
        return {
            "summary": "忠实总结这一段的内容。",
            "takeaways": ["重要观点", "重要观点"],
            "chapters": [{"start_index": 0, "title": "第一节：认识内容", "summary": "这是章节概览。"}],
            "highlights": [{"start_index": 0, "end_index": min(1, len(subtitles)-1)}],
            "keywords": ["视频阅读", "知识整理"],
        }


def make_transcript(num=15, text='<script>alert("hacked")</script>字幕内容'):
    return TranscriptDocument(
        source=SourceInfo(platform="youtube", title="重要内容", video_id="1-Fo8McCD9w",
                          url="https://www.youtube.com/watch?v=1-Fo8McCD9w", duration_ms=num*1000),
        transcript_source="subtitle", language="zh-Hans",
        segments=[TranscriptSegment(start_ms=i*1000, end_ms=i*1000+980,
                                    text=f"{text}，第{i}条。") for i in range(num)],
    )


def test_enrich_grounded_chapters_and_exact_quotes_and_original_unchanged():
    source = make_transcript()
    before = source.model_dump_json()
    provider = FakeProvider()
    note = enrich(source, provider)
    assert note.document_type == "linkread_note"
    assert note.analysis.summary == "忠实总结这一段的内容。"
    assert note.analysis.takeaways == ["重要观点"]
    assert len(note.analysis.chapters) == 1
    assert note.analysis.chapters[0].start_ms == source.segments[0].start_ms
    assert note.analysis.highlights[0].text == source.segments[0].text + " " + source.segments[1].text
    assert NoteDocument.model_validate_json(note.model_dump_json()) == note
    assert source.model_dump_json() == before
    assert 'index' in provider.prompts[0]


def test_long_subtitles_are_processed_completely_and_sequentially():
    source = make_transcript(num=173, text="数据用于验证不丢失的字幕。" * 5)
    provider = FakeProvider()
    note = enrich(source, provider, max_chars=1500)
    assert len(provider.prompts) > 1
    assert len(note.analysis.chapters) == len(provider.prompts)
    assert [x.start_segment_index for x in note.analysis.chapters] == sorted(x.start_segment_index for x in note.analysis.chapters)
    assert len(note.transcript.segments) == 173
    for i in (0, 82, 172):
        assert source.segments[i].text in '\n'.join(provider.prompts)


def test_split_keeps_every_original_cue_without_truncation():
    doc = make_transcript(num=51, text="x" * 800)
    chunks = split_chunks(doc.segments, max_chars=1000)
    assert [seg for chunk in chunks for seg in chunk.segments] == doc.segments
    assert [chunk.offset for chunk in chunks] == list(range(51))
    with pytest.raises(LinkReadError, match="--max-chars"):
        split_chunks(doc.segments, max_chars=99)


def test_split_uses_exact_compact_json_boundary():
    segments = [TranscriptSegment(start_ms=i, text=text) for i, text in enumerate([
        "a" * 400, "中" * 585, "下一个分块",
    ])]
    chunks = split_chunks(segments, max_chars=1000)
    assert [len(chunk.segments) for chunk in chunks] == [2, 1]
    payload = json.dumps([[index, cue.text] for index, cue in enumerate(chunks[0].segments)],
                         ensure_ascii=False, separators=(",", ":"))
    assert len(payload) == 1000
    assert chunks[1].offset == 2


def test_split_counts_json_escapes_and_preserves_oversized_cue():
    segments = [TranscriptSegment(start_ms=i, text=text) for i, text in enumerate([
        '中文"\\\n\t' * 100, "正常字幕", "很长的一句" * 500, "最后一句",
    ])]
    chunks = split_chunks(segments, max_chars=1000)
    assert [cue for chunk in chunks for cue in chunk.segments] == segments
    for chunk in chunks:
        pairs = [[index, cue.text] for index, cue in enumerate(chunk.segments)]
        payload = json.dumps(pairs, ensure_ascii=False, separators=(",", ":"))
        assert json.loads(payload) == pairs
        if len(payload) > 1000:
            assert len(chunk.segments) == 1
    assert chunks[-1].segments == (segments[-1],)


def test_compact_prompt_indexes_map_back_to_all_source_cues():
    source = make_transcript(num=250, text='带有引号"和斜线\\的字幕')
    provider = FakeProvider()
    note = enrich(source, provider, max_chars=1000)
    payloads = [json.loads(prompt.split("字幕 JSON（每项为 [index, text]，index 仅在当前分块内有效）：\n")[1])
                for prompt in provider.prompts]
    assert [text for payload in payloads for _, text in payload] == [cue.text for cue in source.segments]
    offset = 0
    for payload, chapter, highlight in zip(payloads, note.analysis.chapters, note.analysis.highlights):
        assert chapter.start_segment_index == offset
        assert highlight.start_segment_index == offset
        assert highlight.text == " ".join(text for _, text in payload[:2])
        offset += len(payload)


@pytest.mark.parametrize("bad", [
    {"chapters": [{"start_index": 999, "title": "x", "summary": "y"}]},
    {"chapters": [{"start_index": 1, "title": "x", "summary": "y"},
                  {"start_index": 0, "title": "z", "summary": "y"}]},
    {"highlights": [{"start_index": 0, "end_index": 999}]},
    {"highlights": [{"start_index": 5, "end_index": 4}]},
    {"highlights": [{"start_index": 0, "end_index": 18}, {"start_index": 18, "end_index": 19}]},
])
def test_invalid_ai_references_fail_without_writing_anything(bad):
    class BadProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            data = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            data.update(bad)
            return data
    with pytest.raises(ProviderError, match="index constraints"):
        enrich(make_transcript(num=20), BadProvider())


def test_missing_ai_fields_rejected():
    class Missing(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            return {"summary": "too small"}
    with pytest.raises(ProviderError):
        enrich(make_transcript(), Missing())


def test_enrich_accepts_more_entries_and_preserves_full_highlight_through_rendering():
    class DetailedProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            data = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if schema == CHUNK_SCHEMA:
                data.update(
                    chapters=[{"start_index": i, "title": f"主题 {i}", "summary": "章节概览。"} for i in range(5)],
                    takeaways=[f"具体观点 {i}" for i in range(6)],
                    keywords=[f"关键词 {i}" for i in range(9)],
                    highlights=[{"start_index": 0, "end_index": 18}],
                )
            return data

    transcript = make_transcript(num=20, text="用于学习的原始字幕，选取时要完整保留这句话的意思")
    provider = DetailedProvider()
    note = enrich(transcript, provider)
    assert provider.calls == [CHUNK_SCHEMA["required"]]
    assert len(note.analysis.chapters) == 5
    assert len(note.analysis.takeaways) == 6
    assert len(note.analysis.keywords) == 9
    highlight, = note.analysis.highlights
    assert highlight.end_segment_index == 18
    assert highlight.text == " ".join(cue.text for cue in transcript.segments[:19])

    reloaded = NoteDocument.model_validate_json(note.model_dump_json())
    extras = complete_extras(reloaded, ArticleExtras(), provider, timeout_seconds=10)
    card, = extras.quotes.cards
    assert card.end_segment_index == 18
    assert card.front == highlight.text
    html = render_html(reloaded, extras=extras)
    front_html = html.split('<p class="anki-front">', 1)[1].split('</p>', 1)[0]
    assert unescape(re.sub(r"<[^>]+>", "", front_html)) == card.front


def test_enrich_retries_once_with_exact_index_hint_and_caches_recovered_chunk(tmp_path):
    from linkread_desktop.ai.checkpoints import RunProvider

    events = []
    prompts = []

    class RecoveringProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            prompts.append(prompt)
            data = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if len(prompts) == 1:
                data["highlights"] = [{"start_index": 0, "end_index": 20}]
            return data

    transcript = make_transcript(num=20)
    note = enrich(transcript, RecoveringProvider(), progress=events.append, cache_dir=tmp_path)
    assert len(prompts) == 2
    assert "【格式修正重试】" in prompts[1]
    assert "[0, 20]" in prompts[1]
    assert "当前分块有效范围（0~19）" in prompts[1]
    assert any(event.stage == "ai_retry" and "[0, 20]" in event.message for event in events)
    assert note.analysis.highlights[0].start_segment_index == 0

    # A resumed run reuses the validated checkpoint saved from the corrective retry.
    resumed = RunProvider(FakeProvider(), 1)
    note2 = enrich(transcript, resumed, cache_dir=tmp_path)
    assert resumed.cache_hits == 1
    assert resumed.calls == 0
    assert note2 == note


@pytest.mark.parametrize(("language", "legacy_key"), [
    (None, "3834191dd70fcaafc2dd44dd8623b2d1b8ed72d1976fa78596c52dca39d064c8"),
    ("en", "f8a5723abdd0689a0d46bb4c5fc2833c88c4e07567eb40301f496ace4774dcb2"),
])
def test_enrich_reuses_checkpoint_from_before_limit_removal(tmp_path, language, legacy_key):
    from linkread_desktop.ai.checkpoints import RunProvider

    # These keys were generated with the old prompts for make_transcript().
    checkpoint = tmp_path / f"{legacy_key}.json"
    checkpoint.write_text(json.dumps({
        "summary": "Cached summary", "takeaways": [], "chapters": [], "highlights": [], "keywords": [],
    }), encoding="utf-8")
    provider = RunProvider(FakeProvider(), 1)
    note = enrich(make_transcript(), provider, language=language, cache_dir=tmp_path)
    assert note.analysis.summary == "Cached summary"
    assert provider.cache_hits == 1
    assert provider.calls == 0


def test_enrich_persistent_validation_error_reports_specific_safe_reason():
    class OutOfRangeHighlight(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            data = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            data["highlights"] = [{"start_index": 0, "end_index": 20}]
            return data

    with pytest.raises(ProviderError) as caught:
        enrich(make_transcript(num=20, text="秘密字幕文本"), OutOfRangeHighlight())
    assert caught.value.code == "model_output_invalid"
    assert caught.value.stage == "analysis"
    assert "index constraints" in str(caught.value)
    assert "[0, 20]" in str(caught.value)
    assert "outside the valid range for this batch (0-19)" in str(caught.value)
    assert "秘密字幕文本" not in str(caught.value)


def test_source_reference_validation_on_reload():
    note = enrich(make_transcript(), FakeProvider())
    value = note.model_dump()
    value["analysis"]["highlights"][0]["text"] = "这是模型编出来的一句金句"
    with pytest.raises(ValidationError, match="differs from original"):
        NoteDocument.model_validate(value)
    value = note.model_dump()
    value["analysis"]["chapters"][0]["start_ms"] = 987654
    with pytest.raises(ValidationError, match="not grounded"):
        NoteDocument.model_validate(value)


def test_note_rendered_as_offline_html_and_full_markdown():
    note = enrich(make_transcript(), FakeProvider())
    html = render_html(note, home_href="../../index.html")
    assert 'id="tab-summary"' in html and 'id="tab-chapters"' not in html
    assert 'id="tab-highlights"' in html and 'id="tab-keywords"' in html
    assert 'data-go-cue="0"' in html
    assert '一、认识内容' in html
    assert 'https://www.youtube.com/watch?v=1-Fo8McCD9w&amp;t=0s' in html
    assert '<script>alert("hacked")</script>' not in html
    assert '&lt;script&gt;' in html
    assert '<script src=' not in html and 'https://cdn.' not in html
    assert '<!--LR:' not in html
    markdown = render_markdown(note)
    assert '## 摘要' in markdown and '## 核心观点' in markdown
    assert '## 章节导读' in markdown and '## 金句' in markdown
    assert '## 完整字幕' in markdown
    assert note.transcript.segments[-1].text in markdown


def test_site_prefers_note_over_duplicate_transcript(tmp_path):
    src = tmp_path/'inputs'
    src.mkdir()
    doc = make_transcript()
    note = enrich(doc, FakeProvider())
    (src/'transcript.json').write_text(doc.model_dump_json(), encoding='utf-8')
    (src/'note.json').write_text(note.model_dump_json(), encoding='utf-8')
    (src/'note.article.json').write_text('{"title": "编辑显示标题"}', encoding='utf-8')
    target = tmp_path/'site'
    assert build_site(src, target) == 1
    page = next((target/'pages').glob('*/index.html'))
    assert '第一节：认识内容' in page.read_text(encoding='utf-8')
    home = (target/'index.html').read_text(encoding='utf-8')
    assert '忠实总结这一段' in home and '编辑显示标题' in home
    assert isinstance(load_document(src/'note.json'), NoteDocument)


def test_site_handles_distinct_docs_in_same_folder(tmp_path):
    src=tmp_path/'inputs'; src.mkdir()
    first = make_transcript()
    second = make_transcript(text="不同文本")
    (src/'a.json').write_text(first.model_dump_json(), encoding='utf-8')
    (src/'b.json').write_text(second.model_dump_json(), encoding='utf-8')
    assert build_site(src, tmp_path/'site') == 2


def test_generation_render_and_site_without_real_model(tmp_path):
    source = tmp_path/'transcript.json'
    doc = make_transcript()
    source.write_text(doc.model_dump_json(), encoding='utf-8')
    target = tmp_path/'run'
    article = generate_article(str(source), FakeProvider(), library=tmp_path/'library', output=target)
    note = target/'note.json'
    saved_note = load_document(note)
    assert isinstance(saved_note, NoteDocument)
    assert '忠实总结' in saved_note.analysis.summary
    assert source.read_text(encoding='utf-8') == doc.model_dump_json()
    assert '一段全文导语。' in article.read_text(encoding='utf-8')
    assert build_site(target, tmp_path/'site') == 1
    assert (target/'transcript.json').is_file()
    assert (target/'note.json').is_file()
    assert load_extras(target/'note.json').quotes is not None
    assert 'id="tab-summary"' in (target/'index.html').read_text(encoding='utf-8')


def test_run_keeps_transcript_for_retry_and_loads_video_sidecars(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    doc = make_transcript(text="测试原文")
    extracted = []

    def extract(url, **kwargs):
        extracted.append(url)
        return doc

    monkeypatch.setattr('linkread_desktop.generation.extract_document', extract)
    provider = FakeProvider()
    original_generate = provider.generate

    def fail_model(*args, **kwargs):
        raise ProviderError('model unavailable')

    url = 'https://youtu.be/1-Fo8McCD9w'
    monkeypatch.setattr(provider, 'generate', fail_model)
    with pytest.raises(ProviderError, match='model unavailable'):
        generate_article(url, provider, library=tmp_path/'library')
    folder = tmp_path / 'library' / '重要内容 [youtube-1-Fo8McCD9w]'
    source = folder / 'transcript.json'
    before = source.read_bytes()
    assert not (folder / 'note.json').exists()

    outline = '# 主题\n## 第一节\n### 细节一\n## 第二节\n### 细节二\n'
    (folder / 'mindmap.md').write_text(outline, encoding='utf-8')
    doc.segments[0].text = '平台更新的字幕'
    monkeypatch.setattr(provider, 'generate', original_generate)
    generate_article(url, provider, library=tmp_path/'library')
    assert source.read_bytes() == before
    from linkread_desktop import desktop
    note = load_document(folder / 'note.json')
    assert note.transcript == TranscriptDocument.model_validate_json(before)
    assert (folder / 'manifest.json').is_file() and not (folder / 'article.html').exists()
    desktop._prepared_reader(folder / 'manifest.json')
    article = (folder / '.reader.html').read_text(encoding='utf-8')
    assert 'id="tab-mindmap"' in article
    assert '平台更新的字幕' not in article
    assert extracted == ['https://youtu.be/1-Fo8McCD9w']
    # Publication and polishing can run concurrently; completion order is not deterministic.
    assert ['reading', 'quotes', 'catalog', 'concepts'] in provider.calls
    assert (folder / 'mindmap.md').read_text(encoding='utf-8') == outline


def test_run_publishes_all_files_and_refreshes_bookshelf_without_repeating_ai(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    doc = make_transcript(num=30, text="这是用于学习的原始字幕")
    provider = FakeProvider()
    monkeypatch.setattr('linkread_desktop.generation.extract_document', lambda url, **kwargs: doc)
    older = tmp_path / 'library' / '已有文章'
    older.mkdir(parents=True)
    (older / 'transcript.json').write_text(doc.model_copy(update={
        'source': SourceInfo(platform='local', title='书架已有文章'),
    }).model_dump_json(), encoding='utf-8')

    url = 'https://www.youtube.com/watch?v=1-Fo8McCD9w'
    generate_article(url, provider, library=tmp_path/'library', site=tmp_path/'site')
    folder = tmp_path / 'library' / '重要内容 [youtube-1-Fo8McCD9w]'
    from linkread_desktop import desktop
    assert {path.name for path in folder.iterdir() if not path.name.startswith('.')} == {
        'transcript.json', 'note.json', 'reading.json', 'mindmap.md', 'quotes.json', 'catalog.json', 'concepts.json', 'manifest.json',
    }
    desktop._prepared_reader(folder / 'manifest.json')
    article = (folder / '.reader.html').read_text(encoding='utf-8')
    shelf = tmp_path / 'site' / 'index.html'
    home = shelf.read_text(encoding='utf-8')
    assert 'id="article-count">2</span>' in home and '书架已有文章' in home and doc.source.title in home
    shelf_articles = [path.read_text(encoding='utf-8') for path in shelf.parent.glob('pages/*/index.html')]
    for marker in ('一段全文导语。', '一、主题开场', '二、后半段主题', 'id="tab-highlights"', 'id="tab-mindmap"'):
        assert marker in article and any(marker in item for item in shelf_articles)
    assert 'id="tab-anki"' not in article
    extras = load_extras(folder / 'note.json')
    note = load_document(folder / 'note.json')
    assert [s.start_segment_index for s in extras.reading.sections] == [
        0, note.analysis.reading_paragraphs[-1].start_segment_index,
    ]
    assert [(item.tier, item.explanation, item.segment_index) for item in extras.concepts.concepts] == [
        ('core', '从字幕中提取可阅读的内容。', None),
        ('related', '把内容按主题组织，方便复习。', None),
    ]
    card = extras.quotes.cards[0]
    assert card.front == ' '.join(item.text for item in doc.segments[:2])
    assert card.back == ' '.join(item.text for item in doc.segments[:4])
    assert '00:00–00:01' in article
    body = article.split('<article class="article-body">', 1)[1].split('</article>', 1)[0]
    assert '<strong>用于学习</strong>' in body and '<strong class="red">原始字幕</strong>' in body
    assert provider.calls.count(['reading', 'mindmap', 'quotes', 'catalog', 'concepts']) == 1
    ai_count = len(provider.calls)
    saved = {path.name: path.stat().st_mtime_ns for path in folder.iterdir() if path.name != 'manifest.json' and not path.name.startswith('.')}

    def fail_extract(*args, **kwargs):
        pytest.fail('已归档的同一视频不应发起网络请求')

    monkeypatch.setattr('linkread_desktop.generation.extract_document', fail_extract)
    shelf.unlink()
    generate_article('https://youtu.be/1-Fo8McCD9w?si=abc', provider,
                     library=tmp_path/'library', site=tmp_path/'site')
    assert len(provider.calls) == ai_count
    assert {name: (folder / name).stat().st_mtime_ns for name in saved} == saved
    assert shelf.read_text(encoding='utf-8') == home


def test_invalid_article_data_preserves_note_and_retry_only_generates_extras(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)

    class BadPublication(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if 'quotes' in result:
                result['quotes'][0]['index'] = 999
            return result

    raw_path = tmp_path / 'archived.json'
    raw_path.write_text(make_transcript().model_dump_json(), encoding='utf-8')
    bad = BadPublication()
    with pytest.raises(ProviderError, match=r"Quote indexes are duplicated or outside the transcript excerpt range \(valid range 0-.+?"):
        generate_article(str(raw_path), bad, library=tmp_path/'library', site=tmp_path/'site')
    folder = tmp_path / 'library' / '重要内容 [youtube-1-Fo8McCD9w]'
    assert {path.name for path in folder.iterdir() if not path.name.startswith('.')} == {'transcript.json', 'note.json'}
    assert not (tmp_path / 'site' / 'index.html').exists()
    saved_note = (folder / 'note.json').read_bytes()
    working = FakeProvider()
    generate_article(str(raw_path), working, library=tmp_path/'library', site=tmp_path/'site')
    assert (folder / 'note.json').read_bytes() == saved_note
    assert working.calls == [['reading', 'mindmap', 'quotes', 'catalog', 'concepts']]
    assert (tmp_path / 'site' / 'index.html').is_file()


def test_old_run_only_backfills_catalog_once_and_keeps_all_ai_artifacts(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    provider = FakeProvider()
    monkeypatch.setattr('linkread_desktop.generation.extract_document', lambda *args, **kwargs: make_transcript())
    url = 'https://youtu.be/1-Fo8McCD9w'
    generate_article(url, provider, library=tmp_path/'library', site=tmp_path/'site')
    folder = tmp_path / 'library' / '重要内容 [youtube-1-Fo8McCD9w]'
    (folder / 'catalog.json').unlink()  # Simulate an existing, fully generated older article.
    from linkread_desktop import desktop
    originals = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in folder.iterdir()
                 if path.name != 'manifest.json' and not path.name.startswith('.')}
    provider.calls.clear()
    generate_article(url, provider, library=tmp_path/'library', site=tmp_path/'site')
    assert provider.calls == [['catalog']]
    assert {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in originals} == originals
    catalog = (folder / 'catalog.json').read_bytes()
    metadata = json.loads(catalog)
    assert metadata['category'] == '技术与 AI' and metadata['tags'] == ['字幕阅读', '知识整理']
    assert metadata['date'] and metadata['date_source'] == 'archived'
    home = (tmp_path / 'site/index.html').read_text()
    assert '技术与 AI' in home and metadata['date'] in home
    desktop._prepared_reader(folder / 'manifest.json')
    assert '技术与 AI' in (folder / '.reader.html').read_text()
    generate_article(url, provider, library=tmp_path/'library', site=tmp_path/'site')
    assert provider.calls == [['catalog']]
    assert (folder / 'catalog.json').read_bytes() == catalog


def test_manual_catalog_avoids_extra_ai_and_is_never_overwritten(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    folder = tmp_path / 'article'
    folder.mkdir()
    source = tmp_path / 'source.json'
    source.write_text(make_transcript().model_dump_json())
    manual = folder / 'article.json'
    original = '{"category":"用户分类","tags":[],"date":"2025-08-02","custom_field":"保留"}'
    manual.write_text(original)
    provider = FakeProvider()
    generate_article(str(source), provider, library=tmp_path/'library', output=folder)
    assert ['reading', 'mindmap', 'quotes', 'concepts'] in provider.calls
    assert not any('catalog' in fields for fields in provider.calls)
    assert manual.read_text() == original
    assert '用户分类' in (folder / 'index.html').read_text()
    saved = load_extras(folder / 'note.json').catalog
    assert saved.tags == [] and saved.date == '2025-08-02'


@pytest.mark.parametrize('bad_catalog', [
    {'category': '技术', 'tags': []},
    {'category': '技术', 'tags': ['AI', 'ai']},
    {'category': '技术', 'tags': [' ']},
    {'category': '技术', 'tags': ['AI'], 'date': '2099-01-01'},
])
def test_ai_catalog_rejects_empty_tags_duplicates_and_invented_dates(bad_catalog):
    class BadCatalog(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if 'catalog' in result:
                result['catalog'] = bad_catalog
            return result

    note = enrich(make_transcript(), FakeProvider())
    with pytest.raises(ProviderError):
        complete_extras(note, ArticleExtras(), BadCatalog(), timeout_seconds=30)


def test_publication_keeps_top_four_valid_catalog_tags_without_retry():
    class ExcessTags(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            tags = schema["properties"]["catalog"]["properties"]["tags"]
            assert tags["minItems"] == 1 and tags["maxItems"] == 4
            assert tags["items"]["maxLength"] == 60
            assert "标签按相关性从高到低排列" in prompt
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            result["catalog"]["tags"] = ["首选 ", "第二", "第三", "第四", "第五"]
            return result

    note = enrich(make_transcript(), FakeProvider())
    provider = ExcessTags()
    extras = complete_extras(note, ArticleExtras(), provider, timeout_seconds=30)
    assert extras.catalog.tags == ["首选", "第二", "第三", "第四"]
    assert provider.calls == [["reading", "mindmap", "quotes", "catalog", "concepts"]]


def test_generate_quote_without_existing_highlights_for_one_cue():
    doc = make_transcript(num=1, text='一句有时间戳的字幕')
    doc.segments[0].start_ms = 5500
    doc.segments[0].end_ms = None
    provider = FakeProvider()
    note = enrich(doc, provider)
    note.analysis.highlights.clear()
    extras = complete_extras(note, ArticleExtras(), provider, timeout_seconds=30)
    card = extras.quotes.cards[0]
    assert lexical_content(card.front) == lexical_content(card.back) == lexical_content(doc.segments[0].text)
    assert '<span class="small-time quote-time">00:05</span>' in render_html(note, extras=extras)


def test_quote_cards_render_original_wording_and_context_from_indexes():
    class RewrittenQuote(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if 'quotes' in result:
                fields = schema['properties']['quotes']['items']['properties']
                assert set(fields) == {'index', 'title', 'bold', 'red'}
                result['quotes'][0].update(front='编造的原句。', back='编造的上下文。', red=['原始字幕', '编造'])
            return result

    raw = make_transcript(text='原始字幕')
    note = enrich(raw, FakeProvider())
    events = []
    extras = complete_extras(note, ArticleExtras(), RewrittenQuote(), timeout_seconds=30, progress=events.append)
    card = extras.quotes.cards[0]
    assert card.front == ' '.join(segment.text for segment in raw.segments[:2])
    assert card.back == ' '.join(segment.text for segment in raw.segments[:4])
    assert card.red == ['原始字幕']
    assert not any(event.stage == 'quote_warning' for event in events)


@pytest.mark.parametrize("legacy_schema", [False, True])
def test_publication_reuses_legacy_quote_and_catalog_checkpoint(tmp_path, monkeypatch, legacy_schema):
    from linkread_desktop.ai import publication
    from linkread_desktop.ai.checkpoints import RunProvider

    class LegacyProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            assert schema['required'] == ['reading', 'mindmap', 'quotes', 'catalog']
            assert ('front' in schema['properties']['quotes']['items']['required']) == legacy_schema
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if legacy_schema:
                result['quotes'][0].update(front='原始字幕。', back='上下文。')
            return result

    note = enrich(make_transcript(), FakeProvider())
    with monkeypatch.context() as patch:
        old_fields = {key: schema for key, schema in publication._FIELDS.items() if key != "concepts"}
        if legacy_schema:
            old_fields.update({key: schema for key, schema in publication._LEGACY_FIELDS.items() if key != "concepts"})
        patch.setattr(publication, '_FIELDS', old_fields)
        if legacy_schema:
            patch.setattr(publication, '_UPDATED_INSTRUCTIONS', {})
        complete_extras(note, ArticleExtras(), LegacyProvider(), timeout_seconds=30, cache_dir=tmp_path)

    resumed = RunProvider(FakeProvider())
    extras = complete_extras(note, ArticleExtras(), resumed, timeout_seconds=30, cache_dir=tmp_path)
    assert extras.quotes.cards[0].front == ' '.join(cue.text for cue in note.transcript.segments[:2])
    assert extras.catalog.tags == ['字幕阅读', '知识整理']
    assert extras.concepts is None
    assert resumed.calls == 0 and resumed.cache_hits == 1


def test_publication_reuses_legacy_keyword_checkpoint(tmp_path, monkeypatch):
    from linkread_desktop.ai import publication
    from linkread_desktop.ai.checkpoints import RunProvider

    class LegacyProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            assert "related 可填 null" in prompt
            assert "section_index" in schema["properties"]["concepts"]["items"]["required"]
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            result['concepts'][0]['section_index'] = 0
            result['concepts'][1].update(explanation=None, section_index=None)
            return result

    note = enrich(make_transcript(), FakeProvider())
    make_concepts = publication._make_concepts
    with monkeypatch.context() as patch:
        patch.setattr(publication, '_FIELDS', publication._FIELDS | {"concepts": publication._LEGACY_FIELDS["concepts"]})
        patch.setattr(publication, '_UPDATED_INSTRUCTIONS', {
            key: value for key, value in publication._UPDATED_INSTRUCTIONS.items() if key != "concepts"
        })
        patch.setattr(publication, '_make_concepts', lambda value, _: make_concepts(value, [0]))
        previous = complete_extras(note, ArticleExtras(), LegacyProvider(), timeout_seconds=30, cache_dir=tmp_path)

    resumed = RunProvider(FakeProvider())
    extras = complete_extras(note, ArticleExtras(), resumed, timeout_seconds=30, cache_dir=tmp_path)
    assert extras == previous
    assert extras.concepts.concepts[0].segment_index == 0
    assert extras.concepts.concepts[1].explanation is None
    assert resumed.calls == 0 and resumed.cache_hits == 1


def test_publication_accepts_english_lengths_and_retries_only_failed_fields(tmp_path):
    from linkread_desktop.ai.checkpoints import RunProvider

    class FlakyPublication(FakeProvider):
        def __init__(self):
            super().__init__()
            self.pub_prompts = []
            self.pub_schemas = []

        def generate(self, prompt, schema, *, timeout_seconds):
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if 'reading' in result:
                self.pub_prompts.append(prompt)
                self.pub_schemas.append(list(schema['required']))
                if len(self.pub_prompts) == 1:
                    # First response forgets index 0 on reading, while quotes/mindmap/catalog are valid.
                    result['reading']['sections'][0]['index'] = 99
                    result['quotes'][0].pop('bold', None)
                    result['quotes'][0].pop('red', None)
                    return result
                result['reading']['lead'] = (
                    "Lauren Tan shares how her team at SpaceXSI turned AI-generated code from "
                    "unpredictable slop into 3,000 production pull requests per month by investing "
                    "in automated verification loops, review proofs, and deterministic agent sandboxes."
                )
                result['reading']['sections'][0]['label'] = "Shipping 3,000 PRs with Verification Loops"
                result['reading']['sections'][0]['summary'] = (
                    "Explains why code volume alone is not the bottleneck once automated review proofs, "
                    "deterministic test suites, and isolated agent sandboxes replace slow manual line-by-line inspection."
                )
            return result

    note = enrich(make_transcript(), FakeProvider())
    provider = FlakyPublication()
    events = []
    extras = complete_extras(note, ArticleExtras(), provider, timeout_seconds=30, cache_dir=tmp_path, progress=events.append)
    assert len(provider.pub_prompts) == 2
    # Retry only regenerates the failed field, preserving every valid result from attempt 1.
    assert provider.pub_schemas[1] == ['reading']
    assert '【格式修正重试】' in provider.pub_prompts[1]
    assert '目录索引超出候选范围' in provider.pub_prompts[1]
    assert any(event.stage == 'article_ai' and 'Outline index is outside the candidate range' in event.message for event in events)
    assert len(extras.reading.lead) > 180
    assert len(extras.reading.sections[0].summary) > 160
    assert len(extras.reading.sections[0].label) > 30
    assert extras.mindmap is not None and extras.quotes is not None and extras.catalog is not None
    assert len(list(tmp_path.glob('*.json'))) == 1  # Merged validated result is saved as one checkpoint.

    # Subsequent resume hits the merged checkpoint without calling the model again.
    resumed = RunProvider(FakeProvider(), 1)
    extras2 = complete_extras(note, ArticleExtras(), resumed, timeout_seconds=30, cache_dir=tmp_path)
    assert resumed.cache_hits == 1
    assert resumed.calls == 0
    assert extras2.reading == extras.reading
    assert extras2.concepts == extras.concepts


@pytest.mark.parametrize("changes", [{'explanation': None}, {'explanation': ' '}, {'section_index': 0}])
def test_publication_rejects_invalid_keywords_and_retries_only_concepts(changes):
    class InvalidConceptProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            item_schema = schema["properties"]["concepts"]["items"]
            assert item_schema["required"] == ["term", "tier", "explanation"]
            assert item_schema["properties"]["explanation"]["type"] == "string"
            assert "section_index" not in prompt
            assert "每个核心和相关关键词都必须填写 explanation" in prompt
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if len(self.calls) == 1:
                result['concepts'][1].update(changes)
            return result

    note = enrich(make_transcript(), FakeProvider())
    provider = InvalidConceptProvider()
    extras = complete_extras(note, ArticleExtras(), provider, timeout_seconds=30)
    assert provider.calls == [['reading', 'mindmap', 'quotes', 'catalog', 'concepts'], ['concepts']]
    assert all(item.explanation is not None and item.segment_index is None for item in extras.concepts.concepts)


def test_publication_accepts_grounded_sections_skipping_intro_candidate():
    class SkipIntroProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if 'reading' in result and len(result['reading']['sections']) > 1:
                result['reading']['sections'] = [result['reading']['sections'][-1]]
            return result

    raw = make_transcript(num=60, text="播客内容测试文本" * 5)
    note = enrich(raw, FakeProvider(), max_chars=1500)
    extras = complete_extras(note, ArticleExtras(), SkipIntroProvider(), timeout_seconds=30)
    assert extras.reading is not None
    assert extras.reading.sections[0].start_segment_index > 0
    html = render_html(note, extras=extras)
    assert 'id="opening"' in html
    assert raw.segments[0].text in html
    assert raw.segments[-1].text in html


def test_publication_persistent_schema_error_reports_exact_safe_field_reason():
    class LongLeadProvider(FakeProvider):
        def generate(self, prompt, schema, *, timeout_seconds):
            result = super().generate(prompt, schema, timeout_seconds=timeout_seconds)
            if 'reading' in result:
                result['reading']['lead'] = '秘密长摘要' * 120
            return result

    note = enrich(make_transcript(text='秘密原文内容'), FakeProvider())
    with pytest.raises(ProviderError) as caught:
        complete_extras(note, ArticleExtras(), LongLeadProvider(), timeout_seconds=30)
    assert caught.value.code == 'model_output_invalid'
    assert caught.value.stage == 'publication'
    assert 'reading.lead' in str(caught.value)
    assert 'string_too_long' in str(caught.value)
    assert '秘密长摘要' not in str(caught.value)
    assert '秘密原文内容' not in str(caught.value)


def test_run_recovers_after_bookshelf_write_failure(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    doc = make_transcript(num=1)
    provider = FakeProvider()
    monkeypatch.setattr('linkread_desktop.generation.extract_document', lambda url, **kwargs: doc)
    shelf = tmp_path / 'site'
    shelf.mkdir()
    (shelf / 'index.html').write_text('此前的书架', encoding='utf-8')
    blocker = shelf / 'pages'
    blocker.touch()

    url = 'https://youtu.be/1-Fo8McCD9w'
    with pytest.raises(OSError):
        generate_article(url, provider, library=tmp_path/'library', site=shelf)
    assert (shelf / 'index.html').read_text(encoding='utf-8') == '此前的书架'
    assert next((tmp_path / 'library').glob('*/manifest.json')).is_file()
    ai_count = len(provider.calls)
    blocker.unlink()
    generate_article(url, provider, library=tmp_path/'library', site=shelf)
    assert len(provider.calls) == ai_count
    assert 'id="article-count">1</span>' in (shelf / 'index.html').read_text(encoding='utf-8')


def test_failed_generation_preserves_source_and_avoids_partial_note(tmp_path):
    raw=tmp_path/'transcript.json'
    raw.write_text(make_transcript().model_dump_json(),encoding='utf-8')
    original = raw.read_bytes()
    class FailedProvider:
        name = 'codex'
        def generate(self, *args, **kwargs):
            raise ProviderError('missing AI tool')
    library = tmp_path/'library'
    with pytest.raises(ProviderError, match='missing AI tool'):
        generate_article(str(raw), FailedProvider(), library=library)
    assert not list(library.glob('*/note.json'))
    assert raw.read_bytes() == original


def test_codex_cli_schema_output_contract(monkeypatch):
    monkeypatch.setattr('linkread_desktop.ai.provider.shutil.which', lambda name: '/mock/'+name)
    def fake_run(cmd, *, input, text, encoding, errors, cwd, env, stdout, stderr, timeout, check):
        assert cmd[:2] == ['codex', 'exec']
        assert ['--sandbox','read-only'] == cmd[2:4]
        assert '--output-schema' in cmd and '--output-last-message' in cmd
        assert '--search' not in cmd
        assert cmd[-1]=='-'
        assert 'only test prompt' == input
        assert 'LINKREAD_API_TOKEN' not in env and 'LINKREAD_ASR_TOKEN' not in env
        Path(cmd[cmd.index('--output-last-message')+1]).write_text('{"summary":"okay"}',encoding='utf-8')
        return subprocess.CompletedProcess(cmd,0,'','')
    monkeypatch.setattr('linkread_desktop.ai.provider.subprocess.run',fake_run)
    assert CodexProvider(model='custom').generate('only test prompt',CHUNK_SCHEMA,timeout_seconds=60)=={'summary':'okay'}


def test_claude_bare_uses_schema_and_disabled_tools(monkeypatch):
    monkeypatch.setattr('linkread_desktop.ai.provider.shutil.which', lambda name: '/mock/'+name)
    def fake_run(cmd, *, input, text, encoding, errors, cwd, env, stdout, stderr, timeout, check):
        assert cmd[:3]==['claude','--bare','-p']
        assert '--json-schema' in cmd and '--no-session-persistence' in cmd
        assert ['--tools',''] == cmd[cmd.index('--tools'):cmd.index('--tools')+2]
        assert ['--disallowedTools', 'mcp__*'] == cmd[cmd.index('--disallowedTools'):cmd.index('--disallowedTools')+2]
        assert 'LINKREAD_API_TOKEN' not in env and 'LINKREAD_ASR_TOKEN' not in env
        return subprocess.CompletedProcess(cmd,0,json.dumps({'structured_output':{'summary':'okay'}}),'')
    monkeypatch.setattr('linkread_desktop.ai.provider.subprocess.run',fake_run)
    assert ClaudeProvider().generate('prompt',CHUNK_SCHEMA,timeout_seconds=60)=={'summary':'okay'}


def test_cli_failure_and_timeout(monkeypatch):
    monkeypatch.setattr('linkread_desktop.ai.provider.shutil.which', lambda name: '/mock/'+name)
    def fake_timeout(cmd, *, input, text, encoding, errors, cwd, env, stdout, stderr, timeout, check):
        raise subprocess.TimeoutExpired(cmd,timeout)
    monkeypatch.setattr('linkread_desktop.ai.provider.subprocess.run',fake_timeout)
    with pytest.raises(ProviderError,match="exceeded 23 seconds"):
        CodexProvider().generate('test',CHUNK_SCHEMA,timeout_seconds=23)


@pytest.mark.parametrize("capability", ["article", "web", "cli_tools"])
def test_codex_chat_search_and_local_tool_controls(monkeypatch, capability):
    monkeypatch.setattr("linkread_desktop.ai.provider.shutil.which", lambda name: "/mock/" + name)
    monkeypatch.setenv("LINKREAD_API_TOKEN", "secret")
    monkeypatch.setenv("LINKREAD_ASR_TOKEN", "secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "secret")
    calls = []

    def fake_run(cmd, **kwargs):
        if cmd == ["codex", "mcp", "list", "--json"]:
            assert capability != "cli_tools" and kwargs["input"] == "" and kwargs["timeout"] == 5
            assert {"LINKREAD_API_TOKEN", "LINKREAD_ASR_TOKEN", "ANTHROPIC_API_KEY"}.isdisjoint(kwargs["env"])
            servers = '[{"name":"local.tools","enabled":true},{"name":"disabled","enabled":false}]'
            return subprocess.CompletedProcess(cmd, 0, servers, "")
        prefix = ["codex", "exec"] if capability == "article" else ["codex", "--search", "exec"]
        assert cmd[:len(prefix) + 2] == [*prefix, "--sandbox", "read-only"]
        assert ("--search" in cmd) == (capability != "article")
        assert ('web_search="disabled"' in cmd) == (capability == "article")
        assert "--ignore-user-config" not in cmd
        assert ("--ignore-rules" in cmd) == (capability != "cli_tools")
        assert ('approval_policy="never"' in cmd) == (capability != "cli_tools")
        assert ('mcp_servers={ "local.tools" = { enabled = false } }' in cmd) == (capability != "cli_tools")
        disabled = {cmd[index + 1] for index, arg in enumerate(cmd) if arg == "--disable"}
        expected = {"shell_tool", "unified_exec", "apps", "plugins", "hooks", "skill_mcp_dependency_install"}
        assert disabled == (set() if capability == "cli_tools" else expected)
        assert {"--output-schema", "--dangerously-bypass-approvals-and-sandbox"}.isdisjoint(cmd)
        assert cmd[cmd.index("--model") + 1] == "offline-model"
        assert 'model_reasoning_effort="xhigh"' in cmd and cmd[-1] == "-"
        assert kwargs["input"] == "Question?" and kwargs["timeout"] == 60
        assert {"LINKREAD_API_TOKEN", "LINKREAD_ASR_TOKEN", "ANTHROPIC_API_KEY"}.isdisjoint(kwargs["env"])
        answer = Path(cmd[cmd.index("--output-last-message") + 1])
        assert answer.parent == Path(kwargs["cwd"]) and not list(answer.parent.iterdir())
        answer.write_text(" Answer [[cue:0]]. \n", encoding="utf-8")
        calls.append(answer.parent)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_run)
    provider = CodexProvider(model="offline-model", reasoning_effort="xhigh")
    assert provider.chat("Question?", timeout_seconds=60, capability=capability) == "Answer [[cue:0]]."
    assert len(calls) == 1 and not calls[0].exists()


def test_codex_restricted_chat_stops_if_mcp_list_cannot_be_read(monkeypatch):
    monkeypatch.setattr("linkread_desktop.ai.provider.shutil.which", lambda name: "/mock/" + name)

    def fake_run(cmd, **kwargs):
        assert cmd == ["codex", "mcp", "list", "--json"]
        return subprocess.CompletedProcess(cmd, 0, "invalid MCP server list", "")

    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_run)
    with pytest.raises(ProviderError, match="Could not read the Codex MCP server list"):
        CodexProvider().chat("Question?", timeout_seconds=60, capability="web")


@pytest.mark.parametrize("completed_only", [False, True])
def test_codex_chat_streams_only_new_agent_message_text(tmp_path, completed_only):
    import sys
    executable = tmp_path / "codex"
    gate = tmp_path / "delta-received"
    executable.write_text(f"#!{sys.executable}\n" + f"""
import json, sys, time
from pathlib import Path
args = sys.argv[1:]
if args == ["mcp", "list", "--json"]:
    print("[]")
    sys.exit(0)
assert args[:4] == ["--search", "exec", "--sandbox", "read-only"]
assert "--json" in args and args[-1] == "-"
assert sys.stdin.read() == "Question?"
def event(kind, text):
    print(json.dumps({{"type": kind, "item": {{"id": "item-0", "type": "agent_message", "text": text}}}}), flush=True)
if not {completed_only!r}:
    event("item.updated", "Live ")
    gate = Path({str(gate)!r})
    while not gate.exists():
        time.sleep(0.01)
    event("item.updated", "Live ")
    event("item.updated", "Live answer")
event("item.completed", "Live answer.")
if {completed_only!r}:
    Path(args[args.index("--output-last-message") + 1]).write_text("Final answer.")
""", encoding="utf-8")
    executable.chmod(0o700)
    chunks = []

    def record(chunk):
        chunks.append(chunk)
        gate.touch()

    answer = CodexProvider(executable=str(executable)).chat_stream(
        "Question?", timeout_seconds=5, capability="web", on_delta=record,
    )
    assert chunks == ([] if completed_only else ["Live ", "answer", "."])
    assert answer == ("Final answer." if completed_only else "Live answer.")


@pytest.mark.parametrize("failure", ["proxy", "after_delta", "old_cli"])
def test_claude_stream_partial_events_and_web_fallback(tmp_path, failure):
    import sys
    executable = tmp_path / "claude"
    calls = tmp_path / "calls"
    executable.write_text(f"#!{sys.executable}\n" + f"""
import json, sys
from pathlib import Path
args = sys.argv[1:]
with Path({str(calls)!r}).open("a") as file:
    print(json.dumps(args), file=file)
assert sys.stdin.read() == "Question?"
assert "--bare" in args and "--no-session-persistence" in args
assert "--dangerously-skip-permissions" not in args
mode = args[args.index("--output-format") + 1]
if mode == "json":
    print(json.dumps({{"result": "Legacy final."}}))
    sys.exit(0)
assert mode == "stream-json" and "--verbose" in args and "--include-partial-messages" in args
if {failure!r} == "old_cli":
    print("error: unknown option '--include-partial-messages'", file=sys.stderr)
    sys.exit(1)
def delta(text, kind="text_delta"):
    print(json.dumps({{"type": "stream_event", "event": {{"delta": {{"type": kind, "text": text}}}}}}), flush=True)
if args[args.index("--tools") + 1] == "WebSearch,WebFetch":
    if {failure!r} == "after_delta":
        delta("Live ")
    print(json.dumps({{"type": "result", "is_error": True, "result": "Proxy rejected tools"}}))
    sys.exit(0)
assert args[args.index("--tools") + 1] == ""
delta("hidden", "thinking_delta")
delta("Live ")
delta("answer.")
print(json.dumps({{"type": "result", "result": "Live answer."}}))
""", encoding="utf-8")
    executable.chmod(0o700)
    provider = ClaudeProvider(executable=str(executable), model="glm-5.3-flash[1m]")
    chunks = []
    if failure == "after_delta":
        with pytest.raises(ProviderError) as error:
            provider.chat_stream("Question?", timeout_seconds=5, capability="web", on_delta=chunks.append)
        assert error.value.code == "provider_exit" and chunks == ["Live "]
        assert len(calls.read_text().splitlines()) == 1
    else:
        final = provider.chat_stream("Question?", timeout_seconds=5, capability="web", on_delta=chunks.append)
        assert len(calls.read_text().splitlines()) == 2
        assert chunks == ([] if failure == "old_cli" else ["Live ", "answer."])
        assert final == ("Legacy final." if failure == "old_cli" else "Live answer.")


@pytest.mark.parametrize("capability,web_failure,expected_calls", [
    ("article", None, 1), ("web", None, 1), ("cli_tools", None, 1),
    ("web", "exit", 2), ("web", "envelope", 2), ("web", "empty", 2), ("web", "malformed", 2),
])
def test_claude_chat_tool_controls_and_proxy_fallback(monkeypatch, capability, web_failure, expected_calls):
    monkeypatch.setattr("linkread_desktop.ai.provider.shutil.which", lambda name: "/mock/" + name)
    monkeypatch.setenv("LINKREAD_API_TOKEN", "secret")
    monkeypatch.setenv("LINKREAD_ASR_TOKEN", "secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "anthropic-test")
    calls = []

    def fake_run(cmd, **kwargs):
        assert {"--json-schema", "--dangerously-skip-permissions"}.isdisjoint(cmd)
        assert cmd[cmd.index("--output-format") + 1] == "json" and "--no-session-persistence" in cmd
        assert cmd[cmd.index("--model") + 1] == "glm-5.3-flash[1m]"
        assert cmd[cmd.index("--effort") + 1] == "high"
        assert kwargs["env"]["ANTHROPIC_API_KEY"] == "anthropic-test"
        assert {"LINKREAD_API_TOKEN", "LINKREAD_ASR_TOKEN"}.isdisjoint(kwargs["env"])
        assert kwargs["input"] == "Question?" and 0 < kwargs["timeout"] <= 60
        calls.append(Path(kwargs["cwd"]))
        if capability == "cli_tools":
            assert {"--bare", "--tools", "--disallowedTools", "--allowedTools"}.isdisjoint(cmd)
            assert cmd[cmd.index("--permission-mode") + 1] == "dontAsk"
        else:
            assert cmd[:3] == ["claude", "--bare", "-p"]
            assert cmd[cmd.index("--disallowedTools") + 1] == "mcp__*"
            if capability == "web" and len(calls) == 1:
                assert cmd[cmd.index("--tools") + 1] == "WebSearch,WebFetch"
                assert cmd[cmd.index("--allowedTools") + 1] == "WebSearch,WebFetch"
                assert cmd[cmd.index("--permission-mode") + 1] == "dontAsk"
                if web_failure == "exit":
                    return subprocess.CompletedProcess(cmd, 1, "", "private diagnostic")
                if web_failure == "envelope":
                    return subprocess.CompletedProcess(cmd, 0, '{"is_error": true}', "")
                if web_failure == "empty":
                    return subprocess.CompletedProcess(cmd, 0, '{"result": " "}', "")
                if web_failure == "malformed":
                    return subprocess.CompletedProcess(cmd, 0, "invalid envelope", "")
            else:
                assert cmd[cmd.index("--tools") + 1] == ""
                assert "--allowedTools" not in cmd
        return subprocess.CompletedProcess(cmd, 0, '{"result": " 一条鞭法。 "}', "")

    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_run)
    provider = ClaudeProvider(model="glm-5.3-flash[1m]", reasoning_effort="high")
    assert provider.chat("Question?", timeout_seconds=60, capability=capability) == "一条鞭法。"
    assert len(calls) == expected_calls and len(set(calls)) == 1 and not calls[0].exists()


@pytest.mark.parametrize("failure,code", [
    (subprocess.TimeoutExpired("claude", 1), "model_timeout"),
    (FileNotFoundError(), "dependency_missing"),
])
def test_claude_web_chat_does_not_retry_timeout_or_missing_binary(monkeypatch, failure, code):
    monkeypatch.setattr("linkread_desktop.ai.provider.shutil.which", lambda name: "/mock/" + name)
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        raise failure

    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_run)
    with pytest.raises(ProviderError) as error:
        ClaudeProvider().chat("Question?", capability="web", timeout_seconds=1)
    assert error.value.code == code and len(calls) == 1
