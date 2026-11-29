import assert from 'node:assert/strict'
import test from 'node:test'
import { continueCandidates, findContinueReading, readingSummary } from '../src/continueReading.ts'

const article = (id, extras = {}) => ({ id, title: id, readingKey: `source:${id}`, isRead: false, ...extras })
const position = (tab = 'transcript') => ({ version: 1, updatedAt: new Date(2026, 10, 17, 15).getTime(), activeTab: tab,
  tabs: { [tab]: { signature: 'p1-0123456789abcdef-10', anchor: { kind: 'top' }, offset: 0, ratio: 0 } }, mindmap: null })

test('continue only offers live unread archives with a durable identity, in recent reading order', () => {
  const articles = [article('new'), article('old'), article('done', { isRead: true }), article('preview', { previewId: 'x' }), article('legacy', { readingKey: undefined })]
  assert.deepEqual(continueCandidates(articles, ['deleted', 'done', 'preview', 'legacy', 'old', 'old', 'new']).map(a => a.id), ['old', 'new'])
  assert.deepEqual(continueCandidates(articles, []), [])
})

test('continue requires a saved position; corrupt/missing entries fall through without preparing HTML', async () => {
  const calls = []
  const result = await findContinueReading([article('first'), article('second'), article('third')], ['first', 'second', 'third'], async key => {
    calls.push(key)
    if (key === 'source:first') throw Error('Unreadable state')
    return key === 'source:second' ? null : position('mindmap')
  })
  assert.equal(result.article.id, 'third')
  assert.equal(result.tab, 'mindmap')
  assert.deepEqual(calls, ['source:first', 'source:second', 'source:third'])
  for (const invalid of [null, {}, { ...position(), updatedAt: 0 }, { ...position(), activeTab: 'notes' }, { ...position(), tabs: {} }]) {
    assert.equal(readingSummary(invalid), null)
  }
})

test('a late lookup after a library or navigation change cannot continue scanning or return stale content', async () => {
  let current = true, release
  const calls = []
  const promise = findContinueReading([article('one'), article('two')], ['one', 'two'], key => {
    calls.push(key); return new Promise(resolve => { release = resolve })
  }, () => current)
  current = false
  release(position())
  assert.equal(await promise, undefined)
  assert.deepEqual(calls, ['source:one'])
})

test('synced reading positions from another Mac surface unread articles in Continue Reading', async () => {
  const articles = [
    article('local-old'),
    article('synced-new'),
    article('synced-done', { isRead: true }),
  ]
  const timestamps = {
    'source:local-old': 1_000,
    'source:synced-new': 2_000,
    'source:synced-done': 3_000,
  }
  const synced = [
    { readingKey: 'source:synced-done', activeTab: 'summary', updatedAt: 3_000 },
    { readingKey: 'source:synced-new', activeTab: 'highlights', updatedAt: 2_000 },
    { readingKey: 'source:local-old', activeTab: 'transcript', updatedAt: 1_000 },
  ]
  const result = await findContinueReading(
    articles,
    ['local-old'],
    async key => ({
      ...position(key === 'source:synced-new' ? 'highlights' : 'transcript'),
      updatedAt: timestamps[key],
    }),
    () => true,
    synced,
  )
  assert.equal(result?.article.id, 'synced-new')
  assert.equal(result?.tab, 'highlights')
  assert.equal(result?.updatedAt, 2_000)

  // Works even when local recent history is completely empty on a fresh Mac.
  const freshMac = await findContinueReading(
    articles,
    [],
    async key => ({ ...position('summary'), updatedAt: timestamps[key] }),
    () => true,
    synced,
  )
  assert.equal(freshMac?.article.id, 'synced-new')
})
