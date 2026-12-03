import assert from 'node:assert/strict'
import test from 'node:test'
import {
  articleState, defaultShelfFilters, filterArticles, searchArticles, shelfCategories, shelfCounts, shelfPlatformCounts,
  shelfTags, sortArticles,
  withArticleState, ArticleStateChanges, ArticleStateWrites,
} from '../src/libraryState.ts'

const article = (id, extra = {}) => ({
  id, title: id, category: '学习', platform: 'apple_podcasts', author: '迷因电波', updatedAt: 123,
  sourceUrl: null, publishedAt: null, durationMs: 2542000, thumbnailUrl: null, ...extra,
})
const collection = [
  article('new'), article('read', { isRead: true }),
  article('star', { isStarred: true }), article('both', { isRead: true, isStarred: true }),
]
const ids = items => items.map(item => item.id)

test('reading completion is opt-in, independent of generation and stars', () => {
  assert.deepEqual(articleState(article('old', { hasAnalysis: true })), { isRead: false, isStarred: false })
  assert.deepEqual(articleState(article('raw', { hasAnalysis: false, isStarred: true })), { isRead: false, isStarred: true })
  assert.deepEqual(articleState(collection[3]), { isRead: true, isStarred: true })
})

test('reading and star filters combine without changing article order', () => {
  assert.deepEqual(ids(filterArticles(collection, { read: 'all', starred: false })), ['new', 'read', 'star', 'both'])
  assert.deepEqual(ids(filterArticles(collection, { read: 'unread', starred: false })), ['new', 'star'])
  assert.deepEqual(ids(filterArticles(collection, { read: 'completed', starred: false })), ['read', 'both'])
  assert.deepEqual(ids(filterArticles(collection, { read: 'all', starred: true })), ['star', 'both'])
  assert.deepEqual(ids(filterArticles(collection, { read: 'unread', starred: true })), ['star'])
  assert.deepEqual(ids(filterArticles(collection, { read: 'completed', starred: true })), ['both'])
})

test('channel filters combine with reading and star filters', () => {
  const rows = [
    article('youtube', { platform: 'youtube' }),
    article('bilibili', { platform: 'bilibili', isRead: true }),
    article('local', { platform: 'local', isStarred: true }),
  ]
  assert.deepEqual(ids(filterArticles(rows, { read: 'all', starred: false, platform: 'youtube' })), ['youtube'])
  assert.deepEqual(ids(filterArticles(rows, { read: 'unread', starred: false, platform: 'all' })), ['youtube', 'local'])
  assert.deepEqual(ids(filterArticles(rows, { read: 'all', starred: true, platform: 'local' })), ['local'])
  assert.deepEqual(shelfCounts(rows, false, 'bilibili'), { all: 1, unread: 0, completed: 1, starred: 0 })
  assert.deepEqual(shelfPlatformCounts(rows, { read: 'all', starred: false, platform: 'all' }), {
    all: 3, youtube: 1, bilibili: 1, apple_podcasts: 0, local: 1,
  })
})

test('search works with titles, authors, categories and bilingual platform terms', () => {
  const rows = [article('podcast'), article('video', { platform: 'bilibili', author: '飞鸟', title: '关系与沟通', category: '生活' })]
  for (const query of ['迷因', '学习', '  APPLE PODCASTS  ', '播客']) assert.deepEqual(ids(searchArticles(rows, query)), ['podcast'])
  for (const query of ['关系', '飞鸟', 'bilibili', 'B 站']) assert.deepEqual(ids(searchArticles(rows, query)), ['video'])
  assert.equal(searchArticles(rows, '').length, 2)
  assert.deepEqual(searchArticles(rows, 'does not exist'), [])
})

test('category and tag counts apply the other facets and deduplicate tags within an article', () => {
  const rows = [
    article('one', { category: 'Art', tags: ['Light', 'Color', 'Light'], isStarred: true }),
    article('two', { category: 'Art', tags: ['Light', 'Wood'], isStarred: true }),
    article('three', { category: 'Science', tags: ['Light'], isStarred: true }),
    article('four', { category: '', tags: ['Light'], isStarred: true }),
    article('five', { category: 'Art', tags: ['Light'], isRead: true, isStarred: true }),
    article('six', { category: 'Art', tags: ['Light'] }),
    article('seven', { category: 'Art', tags: ['Light'], isStarred: true, platform: 'youtube' }),
    article('legacy', { category: 'Art', isStarred: true }),
  ]
  const filters = { ...defaultShelfFilters, category: 'Art', tag: 'Light', read: 'unread', starred: true, platform: 'apple_podcasts' }
  assert.deepEqual(ids(filterArticles(rows, filters)), ['one', 'two'])
  assert.deepEqual(shelfCategories(rows, filters), [{ key: 'Art', count: 2 }, { key: 'Science', count: 1 }])
  assert.deepEqual(shelfTags(rows, filters), [{ key: 'Light', count: 2 }, { key: 'Color', count: 1 }, { key: 'Wood', count: 1 }])
  assert.deepEqual(ids(searchArticles(rows, ' Ｃｏｌｏｒ ')), ['one'])
})

test('shelf sorts are deterministic, keep undated and unknown durations last, and preserve the input', () => {
  const rows = [
    article('undated', { updatedAt: 90, durationMs: null }),
    article('longest', { updatedAt: 30, durationMs: 100, publishedAt: '2023-04-05' }),
    article('b', { updatedAt: 30, durationMs: 10, publishedAt: '2025-02-03' }),
    article('a', { updatedAt: 30, durationMs: 10, publishedAt: '2025-02-03' }),
    article('undated-old', { updatedAt: 10, durationMs: null }),
  ]
  assert.deepEqual(ids(sortArticles(rows)), ['undated', 'a', 'b', 'longest', 'undated-old'])
  assert.deepEqual(ids(sortArticles(rows, 'published')), ['a', 'b', 'longest', 'undated', 'undated-old'])
  assert.deepEqual(ids(sortArticles(rows, 'duration_desc')), ['longest', 'a', 'b', 'undated', 'undated-old'])
  assert.deepEqual(ids(sortArticles(rows, 'duration_asc')), ['a', 'b', 'longest', 'undated', 'undated-old'])
  assert.deepEqual(ids(rows), ['undated', 'longest', 'b', 'a', 'undated-old'])
})

test('filter counts agree with the active star subset and the search results', () => {
  assert.deepEqual(shelfCounts(collection, false), { all: 4, unread: 2, completed: 2, starred: 2 })
  assert.deepEqual(shelfCounts(collection, true), { all: 2, unread: 1, completed: 1, starred: 2 })
  assert.deepEqual(shelfCounts(searchArticles(collection, 'both'), true), { all: 1, unread: 0, completed: 1, starred: 1 })
  assert.deepEqual(shelfCounts([], true), { all: 0, unread: 0, completed: 0, starred: 0 })
})

test('saved state updates do not alter metadata, generation state, sort dates or another article', () => {
  const original = article('one', { isRead: false, isStarred: true, hasAnalysis: true })
  const saved = withArticleState(original, 'one', { isRead: true, isStarred: true })
  assert.deepEqual(saved, { ...original, isRead: true })
  assert.equal(original.isRead, false)
  assert.equal(withArticleState(original, 'another', { isRead: true, isStarred: false }), original)
})

test('late library responses cannot erase a saved toggle while future reloads stay authoritative', () => {
  const updates = new ArticleStateChanges()
  const startedBeforeSave = updates.version
  updates.record('one', { isRead: true, isStarred: false })
  const intermediate = updates.version
  updates.record('one', { isRead: true, isStarred: true })
  updates.record('two', { isRead: false, isStarred: true })
  const stale = [article('one', { title: 'New metadata', updatedAt: 456 }), article('two')]
  const reconciled = updates.reconcile(stale, startedBeforeSave)
  assert.deepEqual(articleState(reconciled[0]), { isRead: true, isStarred: true })
  assert.deepEqual(articleState(reconciled[1]), { isRead: false, isStarred: true })
  assert.equal(reconciled[0].title, 'New metadata')
  assert.equal(reconciled[0].updatedAt, 456)
  assert.deepEqual(articleState(updates.reconcile(stale, intermediate)[0]), { isRead: true, isStarred: true })
  assert.equal(updates.reconcile(stale, updates.version)[0], stale[0])
  assert.deepEqual(updates.reconcile([], startedBeforeSave), [])
})

test('writes from different views are serialized per article, and a failed write does not block retry', async () => {
  const writes = new ArticleStateWrites()
  let release, reject
  const firstResponse = new Promise(resolve => { release = resolve })
  const failureResponse = new Promise((_, fail) => { reject = fail })
  const events = []
  const one = writes.run('one', async () => { events.push('one:start'); await firstResponse; events.push('one:saved') })
  const two = writes.run('one', async () => { events.push('two:start'); events.push('two:saved') })
  const other = writes.run('other', async () => { events.push('other:saved') })
  await other
  assert.deepEqual(events, ['one:start', 'other:saved'])
  release()
  await Promise.all([one,two])
  assert.deepEqual(events, ['one:start','other:saved','one:saved','two:start','two:saved'])
  const failing = writes.run('one', async () => { await failureResponse })
  const assertion = assert.rejects(failing, /write failed/)
  const retry = writes.run('one', async () => { events.push('retry:saved') })
  reject(new Error('write failed'))
  await assertion
  await retry
  assert.equal(events.at(-1), 'retry:saved')
})
