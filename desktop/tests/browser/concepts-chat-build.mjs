// Build the actual Vite app and render the archived articles with the bundled Python renderer.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scripts = path.dirname(fileURLToPath(import.meta.url))
export const repo = path.resolve(process.env.LINKREAD_REPO || path.join(scripts, '../../..'))
export const out = path.resolve(process.env.LINKREAD_CONCEPTS_CHAT_OUT || path.join(repo, '..', 'concepts-chat-verification'))
export const site = path.join(out, 'site')
export const appOrigin = 'http://localhost:4173'
export const readerOrigin = 'http://localhost:4174'

async function buildFixtures() {
  const desktop = path.join(repo, 'desktop')
  const require = createRequire(path.join(desktop, 'package.json'))
  const { build } = await import(pathToFileURL(require.resolve('vite')).href)
  await build({
    root: desktop,
    configFile: false,
    build: { outDir: site, emptyOutDir: true },
    plugins: [{
      name: 'concepts-chat-native-transport',
      enforce: 'pre',
      resolveId(id) {
        if (/^@tauri-apps\/api\/(core|webview|window)$/.test(id)) return path.join(scripts, 'concepts-chat-native.ts')
      },
      transform(code, id) {
        if (id !== path.join(desktop, 'src/Reader.tsx')) return
        const protocol = 'linkread-reader://localhost'
        if (!code.includes(`origin === "${protocol}"`) || !code.includes(`${protocol}/`)) {
          throw new Error('Reader protocol changed. Update the browser transport adapter.')
        }
        return code.replaceAll(protocol, readerOrigin)
      },
    }],
  })

  // Use the same real renderer and citation validation as the desktop sidecar. No provider is invoked.
  execFileSync(path.join(repo, '.venv/bin/python'), ['-c', String.raw`
import json
import sys
from pathlib import Path

from linkread_desktop.ai.models import Chapter, NoteAnalysis, NoteDocument, ReadingParagraph
from linkread_desktop.article_chat import _ground_answer, _outline, suggested_questions
from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.renderers.extras import load_extras
from linkread_desktop.renderers.html import render_html
from linkread_desktop.renderers.reading_state import reading_state_key

site = Path(sys.argv[1])
bridge = Path('desktop/src-tauri/src/preview.html').read_text(encoding='utf-8')
fixtures = {}

def article(id, title, language, passages, *, keywords=None, chapters=(), concepts=None, cue_overrides=None, citation_index=23):
    archive = site / 'archives' / id
    archive.mkdir(parents=True)
    segments = [TranscriptSegment(start_ms=1500 + i * 12000, end_ms=9500 + i * 12000,
                                  text=(cue_overrides or {}).get(i, passages[i % len(passages)])) for i in range(36)]
    raw = TranscriptDocument(source=SourceInfo(platform='local', title=title, duration_ms=432000),
                             language=language, transcript_source='local', segments=segments)
    (archive / 'transcript.json').write_text(raw.model_dump_json(), encoding='utf-8')
    note = None
    if keywords is not None:
        note = NoteDocument(transcript=raw, provider='codex', analysis=NoteAnalysis(
            summary=passages[0], keywords=keywords,
            chapters=[Chapter(start_segment_index=i, start_ms=segments[i].start_ms, title=name, summary=summary)
                      for i, name, summary in chapters],
            reading_paragraphs=[ReadingParagraph(start_segment_index=i, end_segment_index=i, text=cue.text)
                                for i, cue in enumerate(segments)],
        ))
        (archive / 'note.json').write_text(note.model_dump_json(), encoding='utf-8')
    if concepts is not None:
        (archive / 'concepts.json').write_text(json.dumps({'version': 1, 'concepts': concepts}), encoding='utf-8')
    extras = load_extras(archive / ('note.json' if note else 'transcript.json'))
    markup = render_html(note or raw, extras=extras, language='zh-CN' if language == 'zh' else 'en')
    standalone = site / 'standalone'
    embedded = site / 'embedded'
    standalone.mkdir(exist_ok=True)
    embedded.mkdir(exist_ok=True)
    (standalone / f'{id}.html').write_text(markup, encoding='utf-8')
    before, closing = markup.rsplit('</body>', 1)
    # The production reader recognizes its native protocol before preview.html runs.
    before = before.replace('</head>', '<script>window.__linkreadDesktop = true;</script></head>', 1)
    (embedded / f'{id}.html').write_text(before + bridge + '</body>' + closing, encoding='utf-8')

    outline = _outline(raw, note, extras)
    citations = []
    for i in range(len(segments)):
        _, verified, _ = _ground_answer({
            'answer': 'See the transcript [1].', 'follow_up_questions': [],
            'citations': [{'id': 1, 'start_index': i, 'end_index': i}],
        }, raw, outline, None)
        citation, = verified
        citations.append(dict(id=citation.id, startSegmentIndex=citation.start_segment_index,
                              endSegmentIndex=citation.end_segment_index, startMs=citation.start_ms,
                              endMs=citation.end_ms, timeLabel=citation.time_label, quote=citation.quote,
                              chapterTitle=citation.chapter_title))
    fixtures[id] = dict(
        article=dict(id=id, title=title, category='Research', platform='local', hasAnalysis=note is not None,
                     sourceUrl=None, author=None, publishedAt=None, thumbnailUrl=None, durationMs=432000,
                     updatedAt=1796200000000 - len(fixtures), readingKey=reading_state_key(raw),
                     isRead=False, isStarred=False),
        suggestedQuestions=suggested_questions(raw, note, extras), citations=citations, citationIndex=citation_index,
    )

article('legacy', '旧文章：城市热浪观察', 'zh', [
    '我们从一条安静的街道出发，每隔十二秒记录一次沿街观测。地面和空气的变化需要分别记录。',
    '城市热岛在无风的夜晚尤其明显。',
    '树荫下的路面比没有树的路面凉爽。',
    '夜间降温的速度取决于地面吸收的热量。',
    '沿河通风让行人感到凉快，即使温度计变化不大。',
    '这段路线连接了车站、步行道和居民区。每个站点的观测都保留在日志里。',
    '工作人员在正午用同样的方式复测，以便比较同一地点的温度变化。',
], keywords=[' 城市 热岛 ', '城市热岛', '城市  热岛', '树荫', '夜间降温', '沿河通风', '分区观测', '弹性设计'],
   chapters=[(0, '沿街取样', '记录路面和空气的温度变化。'),
             (14, '分区观测', '保留不同街区各自的观测结果。')])

article('rich', 'A field guide to river restoration', 'en', [
    'The team compared a straight channel with a former floodplain during two seasons of observations.',
    'Floodplain reconnection gives high water space to spread without raising the channel banks.',
    'A gravel bed shelters young fish between larger stones through the first summer.',
    'Local volunteers recorded water levels after each storm and noted which paths remained usable.',
    'Sediment settled on the outer meadow while the main channel continued carrying smaller particles.',
    'The second survey found new pools after the autumn floods.',
    'Measurements were repeated at the same locations. This makes the seasonal comparisons easier to interpret.',
    'The volunteers marked these sheltered pools for follow-up measurements the next spring.',
], cue_overrides={23: 'Willow roots slow the current and create a sheltered edge for young fish.'},
   keywords=['Floodplain reconnection'], chapters=[(0, 'Restoring space', 'Comparing the two sides of the river.'),
    (16, 'Checking the results', 'The second survey followed the autumn floods.')], concepts=[
    {'term': 'Floodplain reconnection', 'tier': 'core', 'segment_index': 1,
     'explanation': 'Restoring the river’s access to its floodplain gives stormwater room to spread.'},
    {'term': 'Sediment transport', 'tier': 'core', 'segment_index': 4,
     'explanation': 'The restored meadow traps heavier sediment while smaller particles travel downstream.'},
    {'term': 'Gravel bed', 'tier': 'related', 'segment_index': 2,
     'explanation': 'Spaces between the stones shelter young fish during their first summer.'},
    {'term': 'Willow roots', 'tier': 'related',
     'explanation': 'Roots shelter young fish by slowing water near the riverbank.'},
    {'term': 'Autumn survey', 'tier': 'related', 'segment_index': 16},
])

article('raw', 'Raw transcript: Lantern workshop', 'en', [
    'We start with two paper panels and attach the paper to the frame before testing the lantern.',
    'The glue dries more evenly when the panels rest flat on the bench.',
    'A small light behind the paper makes gaps along the seam easier to see.',
], citation_index=1)

(site / 'fixtures.json').write_text(json.dumps(fixtures, ensure_ascii=False), encoding='utf-8')
`, site], { cwd: repo, stdio: 'inherit' })
  console.log(`Built the offline app and three archived readers in ${site}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildFixtures()
