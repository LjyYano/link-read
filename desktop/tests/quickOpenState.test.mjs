import assert from 'node:assert/strict'
import test from 'node:test'
import { highlightQueryParts, mergeLibrarySearch, quickOpenArticles, searchOpenTarget } from '../src/quickOpenState.ts'

const hit = (articleId, matchKind, snippet, startSegmentIndex = null, timeLabel = null) => (
  { articleId, matchKind, snippet, startSegmentIndex, timeLabel }
)

test('instant metadata matches retain their place and gain the best saved hit', () => {
  const articles = [
    { id: 'meta', title: 'A field guide', tags: ['Wetlands'] },
    { id: 'cue', title: 'Flood recovery' },
    { id: 'chapter', title: 'A river survey' },
    { id: 'tag', title: 'River transitions', tags: ['Salt marsh'] },
  ]
  const local = quickOpenArticles(articles, 'salt marsh', [])
  assert.deepEqual(local, [articles[3]])
  const excerpt = hit('cue', 'transcript', 'Fresh salt marsh plants.', 0, '00:03')
  const chapter = hit('chapter', 'summary', 'On salt marsh drainage', 42, '06:34')
  const tag = hit('tag', 'tag', 'Salt marsh')
  assert.deepEqual(mergeLibrarySearch(articles, local, [
    tag, excerpt, hit('unknown', 'title', 'Salt Marsh'), chapter, hit('cue', 'transcript', 'A later cue', 22, '04:10'),
  ]), [
    { ...articles[3], searchHit: tag }, { ...articles[1], searchHit: excerpt }, { ...articles[2], searchHit: chapter },
  ])
  assert.deepEqual(searchOpenTarget(excerpt), { cue: 0 })
  assert.deepEqual(searchOpenTarget(chapter), { cue: 42 })
  assert.equal(searchOpenTarget(tag), undefined)
  assert.equal(searchOpenTarget(), undefined)
  assert.equal(mergeLibrarySearch(articles, local, []), local)
})

test('highlighted snippets preserve source text and support multiple terms and normalized text', () => {
  const text = '…Ｓａｌｔ marsh, 一条鞭法, Straße…'
  const parts = highlightQueryParts(text, 'salt 一条鞭法 STRASSE')
  assert.deepEqual(parts.filter(part => part.match).map(part => part.text), ['Ｓａｌｔ', '一条鞭法', 'Straße'])
  assert.equal(parts.map(part => part.text).join(''), text)
})
