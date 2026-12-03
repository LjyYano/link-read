// From the repo root:
//   node desktop/tests/browser/concepts-chat-build.mjs
//   LINKREAD_PLAYWRIGHT=/path/to/parent/of/node_modules LINKREAD_ENGINE=webkit \
//     node desktop/tests/browser/concepts-chat-check.mjs --shots /path/to/pngs
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { appOrigin, readerOrigin, site } from './concepts-chat-build.mjs'

const { values } = parseArgs({ options: { shots: { type: 'string' } } })
const shots = values.shots && path.resolve(values.shots)
if (shots) await fs.mkdir(shots, { recursive: true })
const archives = JSON.parse(await fs.readFile(path.join(site, 'fixtures.json'), 'utf8'))
const require = createRequire(process.env.LINKREAD_PLAYWRIGHT
  ? path.resolve(process.env.LINKREAD_PLAYWRIGHT, 'package.json') : import.meta.url)
let playwright
try { playwright = require('playwright') } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error
  try { playwright = require('playwright-core') } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    throw new Error('Set LINKREAD_PLAYWRIGHT to the directory whose node_modules contains playwright or playwright-core.')
  }
}
const engine = process.env.LINKREAD_ENGINE || 'chrome'
assert.ok(['chrome', 'chromium', 'webkit'].includes(engine), `Unknown LINKREAD_ENGINE: ${engine}`)
const browser = engine === 'chrome'
  ? await playwright.chromium.launch({ channel: 'chrome' }) : await playwright[engine].launch()
let failed = 0

async function run(name, check, { width = 1440, height = 900, theme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, locale: 'en-US',
    colorScheme: theme === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce', serviceWorkers: 'block' })
  context.setDefaultTimeout(6000)
  const errors = [], external = []
  await context.addInitScript(({ archives, theme }) => {
    if (window === window.top) window.__conceptsChatConfig = { archives, theme }
  }, { archives, theme })
  await context.route('**/*', async route => {
    const { origin, pathname } = new URL(route.request().url())
    const file = origin === appOrigin && pathname === '/' ? 'index.html'
      : origin === appOrigin && /^\/assets\/[\w.-]+$/.test(pathname) ? pathname.slice(1)
      : origin === readerOrigin && /^\/(legacy|rich|raw)$/.test(pathname) ? `embedded${pathname}.html`
      : origin === readerOrigin && /^\/standalone\/(legacy|rich|raw)\.html$/.test(pathname) ? pathname.slice(1)
      : null
    if (!file) {
      external.push(route.request().url())
      await route.abort()
      return
    }
    await route.fulfill({ path: path.join(site, file) })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  try {
    await check(page)
    assert.deepEqual(await page.evaluate(() => window.conceptsChatFixture?.unknown ?? []), [], 'all IPC calls have a fixture')
    assert.deepEqual(external, [], 'zero requests outside the offline fixture routes')
    assert.deepEqual(errors, [], 'zero browser or console errors')
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL  ${name}\n${error.stack}`)
    if (errors.length || external.length) console.error({ errors, external })
  } finally {
    await context.close()
  }
}

const readerFrame = '.desktop-reader-frame'
const chat = page => page.locator('#article-chat-panel')
const askButton = page => page.locator('.desktop-reader-ask')
const cue = (reader, index) => reader.locator(`.reading-paragraph[data-cue-start="${index}"]`)
const tab = (reader, name) => reader.locator(`#tab-${name}`)
const concept = (reader, term) => reader.locator(`[data-concept-term="${term}"]`)
const core = (reader, term) => reader.locator(`.concept-item:has([data-concept-term="${term}"])`)
const callLog = (page, command) => page.evaluate(command => window.conceptsChatFixture.calls
  .filter(call => call.command === command).map(call => call.args), command)

async function openArticle(page, id) {
  if (page.url() === 'about:blank') await page.goto(appOrigin)
  await page.locator(`[data-article-id="${id}"] :is(.article-card-link, .shelf-article-link):visible`).click()
  const reader = page.frameLocator(`${readerFrame}[title="${archives[id].article.title}"]`)
  await reader.locator('html.linkread-desktop').waitFor({ state: 'attached' })
  return reader
}

async function openChat(page, id) {
  await askButton(page).click()
  await chat(page).getByRole('button', { name: archives[id].suggestedQuestions[0], exact: true }).waitFor()
}

async function verifyAnswer(page, id, number) {
  const answer = chat(page).getByRole('group', { name: 'AI answer' })
    .filter({ hasText: `${archives[id].article.title} · Answer ${number}` })
  await answer.waitFor()
  return answer
}

async function submit(page, question) {
  const input = chat(page).getByRole('textbox', { name: 'Ask about this article' })
  await input.fill(question)
  await input.press('Enter')
}

async function verifyJump(reader, index, text) {
  const target = cue(reader, index).and(reader.locator('.reader-citation-flash'))
  await target.waitFor()
  assert.equal(await tab(reader, 'transcript').getAttribute('aria-selected'), 'true')
  assert.equal((await target.textContent()).trim(), text)
  const position = await target.evaluate(el => ({
    top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom,
    inset: document.querySelector('.tabs').getBoundingClientRect().height,
    viewport: innerHeight, focused: document.activeElement === el,
  }))
  assert.ok(position.top >= position.inset - 1 && position.bottom <= position.viewport && position.focused,
    `cue ${index} must scroll into view and receive focus: ${JSON.stringify(position)}`)
}

async function selectPassage(paragraph) {
  await paragraph.scrollIntoViewIfNeeded()
  // Use the browser Selection API so both engines select exactly the same source characters.
  await paragraph.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(range)
  })
}

async function heldRequest(page, id, question) {
  await page.evaluate(id => window.conceptsChatFixture.setNextMode(id, 'hold'), id)
  await submit(page, question)
  const request = await page.waitForFunction(() => window.conceptsChatFixture.pendingIds()[0])
  return request.jsonValue()
}

async function checkIndex(page) {
  const legacy = await openArticle(page, 'legacy')
  await tab(legacy, 'keywords').click()
  assert.deepEqual(await legacy.locator('.concept-section > h2').allTextContents(), ['核心概念', '相关概念'])
  assert.equal(await legacy.locator('.concept-term-action').count(), 6, 'whitespace variants count as one concept')
  assert.equal(await legacy.locator('[class*="keyword-cloud"], [class*="word-cloud"]').count(), 0)
  const anchored = core(legacy, '城市 热岛')
  assert.equal(await anchored.locator('.concept-excerpt').textContent(), '城市热岛在无风的夜晚尤其明显。')
  assert.equal(await anchored.locator('.concept-action').first().textContent(), '00:13')
  assert.equal(await anchored.locator('.concept-action').first().getAttribute('data-go-cue'), '1')
  assert.equal(await anchored.locator('.concept-explanation').count(), 0)
  const chapter = core(legacy, '分区观测')
  assert.equal(await chapter.getByRole('button', { name: '定位', exact: true }).getAttribute('data-go-cue'), '14')
  assert.deepEqual(await legacy.locator('.concept-explanation').allTextContents(), ['保留不同街区各自的观测结果。'])
  assert.equal(await concept(legacy, '弹性设计').getAttribute('data-concept-cue'), '')
  assert.equal(await concept(legacy, '弹性设计').getAttribute('data-concept-explanation'), '')

  const rich = await openArticle(page, 'rich')
  await tab(rich, 'keywords').click()
  assert.deepEqual(await rich.locator('.concept-section > h2').allTextContents(), ['Core Concepts', 'Related Concepts'])
  assert.equal(await core(rich, 'Floodplain reconnection').locator('.concept-explanation').textContent(),
    'Restoring the river’s access to its floodplain gives stormwater room to spread.')
  assert.equal(await concept(rich, 'Willow roots').getAttribute('data-concept-time'), '04:37')
  assert.equal(await rich.locator('[class*="keyword-cloud"], [class*="word-cloud"]').count(), 0)

  const raw = await openArticle(page, 'raw')
  assert.equal(await raw.locator('#tab-keywords, #panel-keywords').count(), 0)
  await openChat(page, 'raw')
  assert.deepEqual(await callLog(page, 'ask_article_chat'), [], 'rendering and suggestions make no model calls')
  await chat(page).getByRole('button', { name: archives.raw.suggestedQuestions[0], exact: true }).click()
  const answer = await verifyAnswer(page, 'raw', 1)
  assert.equal(await answer.locator('.chat-source-quote').textContent(), archives.raw.citations[1].quote)
}

async function checkOffline(page) {
  await page.goto(`${readerOrigin}/standalone/legacy.html`)
  await tab(page, 'keywords').click()
  assert.ok(await page.locator('button.concept-desktop-only').count() > 0)
  assert.equal(await page.locator('.concept-desktop-only:visible').count(), 0)
  await concept(page, '分区观测').click()
  await verifyJump(page, 14, archives.legacy.citations[14].quote)
  await selectPassage(cue(page, 14))
  assert.equal(await page.locator('.reader-selection-pill:visible').count(), 0)
  assert.equal(await page.locator('#article-chat-panel').count(), 0)
  await tab(page, 'keywords').click()
  await concept(page, '弹性设计').click()
  const search = page.locator('#text-search')
  await search.waitFor()
  assert.equal(await search.inputValue(), '弹性设计')
  assert.equal(await search.evaluate(el => document.activeElement === el), true)
  assert.equal(await page.locator('#match-count').textContent(), '没有匹配项')
  await search.press('Escape')
  await search.waitFor({ state: 'hidden' })
  assert.equal(await tab(page, 'keywords').getAttribute('aria-selected'), 'true')
}

async function checkConceptAndFollowUp(page) {
  const reader = await openArticle(page, 'rich')
  const term = 'Floodplain reconnection'
  await tab(reader, 'keywords').click()
  await concept(reader, term).click()
  const answer = await verifyAnswer(page, 'rich', 1)
  const [request] = await callLog(page, 'ask_article_chat')
  assert.equal(request.id, 'rich')
  assert.match(request.question, /Explain.*Floodplain reconnection.*relevant passages/)
  assert.deepEqual(request.context, { kind: 'concept', label: term, text: await core(reader, term).locator('.concept-explanation').textContent(),
    startSegmentIndex: 1, endSegmentIndex: 1, timeLabel: '00:13' })
  await core(reader, term).locator('[data-go-cue="1"]').click()
  await verifyJump(reader, 1, archives.rich.citations[1].quote)

  await answer.getByRole('button', { name: 'Which later passage supports this point?' }).click()
  const followUp = await verifyAnswer(page, 'rich', 2)
  const later = archives.rich.citations[23]
  assert.equal(later.quote, 'Willow roots slow the current and create a sheltered edge for young fish.')
  assert.equal(await followUp.getByRole('heading', { name: 'Sources' }).count(), 1)
  assert.equal(await followUp.locator('.chat-source .chat-timestamp').textContent(), '04:37')
  assert.equal(await followUp.locator('.chat-source-quote').textContent(), later.quote)
  const marker = followUp.getByRole('button', { name: 'Jump to source 1 at 04:37' })
  assert.equal(await marker.textContent(), '[1]')
  await tab(reader, 'keywords').click()
  await marker.click()
  await verifyJump(reader, 23, later.quote)
  assert.equal((await callLog(page, 'ask_article_chat')).length, 2)
}

async function checkSelection(page) {
  const reader = await openArticle(page, 'rich')
  const pill = reader.getByRole('group', { name: 'Ask about selected text' })
  const first = cue(reader, 1)
  await selectPassage(first)
  await pill.waitFor()
  const pillBounds = await pill.boundingBox()
  assert.ok(pillBounds.width <= 240 && pillBounds.height <= 50, 'the selection controls fit in a compact pill')
  await pill.getByRole('button', { name: 'Ask AI', exact: true }).click()
  const composer = chat(page).locator('.chat-composer')
  await composer.getByText(archives.rich.citations[1].quote, { exact: true }).waitFor()
  assert.equal(await composer.getByRole('textbox').inputValue(), '')
  assert.deepEqual(await callLog(page, 'ask_article_chat'), [], 'attaching selection does not submit')
  await composer.getByRole('button', { name: 'Remove attached context' }).click()

  const second = cue(reader, 2)
  await selectPassage(second)
  await pill.getByRole('button', { name: 'Explain', exact: true }).click()
  await verifyAnswer(page, 'rich', 1)
  const [request] = await callLog(page, 'ask_article_chat')
  assert.match(request.question, /explain the selected passage in the context of this article/)
  assert.deepEqual(request.context, { kind: 'selection', label: 'Selected passage', text: archives.rich.citations[2].quote,
    startSegmentIndex: 2, endSegmentIndex: 2, timeLabel: '00:25' })

  const third = cue(reader, 3)
  await selectPassage(third)
  await pill.waitFor()
  await page.keyboard.press('Escape')
  await pill.waitFor({ state: 'hidden' })
  assert.equal(await chat(page).isVisible(), true, 'Escape dismisses selection before the chat panel')
  assert.equal((await callLog(page, 'ask_article_chat')).length, 1)
}

async function checkCancelRetry(page) {
  await openArticle(page, 'rich')
  await openChat(page, 'rich')
  const pending = await heldRequest(page, 'rich', 'Wait for the storm survey.')
  const waiting = chat(page).locator('.chat-waiting')
  await waiting.getByRole('status').getByText('Reading article and preparing answer…').waitFor()
  await waiting.getByText(/^\d+s$/).waitFor({ timeout: 5000 })
  assert.equal(await chat(page).getByRole('group', { name: 'AI answer' }).count(), 0)
  await waiting.getByRole('button', { name: 'Stop', exact: true }).click()
  await chat(page).getByText('Article question cancelled.', { exact: true }).waitFor()
  await waiting.waitFor({ state: 'hidden' })
  assert.deepEqual(await callLog(page, 'cancel_article_chat'), [{ requestId: pending }])
  assert.deepEqual(await page.evaluate(() => window.conceptsChatFixture.pendingIds()), [])

  await page.evaluate(() => window.conceptsChatFixture.setNextMode('rich', 'fail'))
  await submit(page, 'Which autumn observation mattered?')
  await chat(page).getByRole('alert').getByText('The offline provider failed once.').waitFor()
  await chat(page).getByRole('button', { name: 'Retry', exact: true }).click()
  await verifyAnswer(page, 'rich', 1)
  const [, failedRequest, retry] = await callLog(page, 'ask_article_chat')
  assert.equal(retry.question, failedRequest.question)
  assert.notEqual(retry.requestId, failedRequest.requestId)
  assert.equal(await chat(page).getByRole('alert').count(), 0)
  assert.equal(await chat(page).getByRole('group', { name: 'Your question' }).count(), 1)
}

async function checkIsolation(page) {
  await openArticle(page, 'rich')
  await openChat(page, 'rich')
  const request = await heldRequest(page, 'rich', 'Keep this question in the river article.')
  await openArticle(page, 'legacy')
  const firstSuggestion = archives.legacy.suggestedQuestions[0]
  const suggestions = chat(page).getByRole('list', { name: 'Suggested questions' })
  await suggestions.getByText(firstSuggestion, { exact: true }).waitFor()
  assert.deepEqual(await suggestions.locator('button span').allTextContents(), archives.legacy.suggestedQuestions)
  assert.equal(await chat(page).locator('.chat-waiting, .chat-question, .chat-answer').count(), 0)
  await suggestions.getByRole('button', { name: firstSuggestion, exact: true }).click()
  await verifyAnswer(page, 'legacy', 1)
  const before = await chat(page).locator('.chat-thread').innerText()
  await page.evaluate(async request => {
    window.conceptsChatFixture.release(request)
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }, request)
  assert.equal(await chat(page).locator('.chat-thread').innerText(), before, 'late answer leaves the current article untouched')

  await openArticle(page, 'rich')
  await verifyAnswer(page, 'rich', 1)
  assert.equal(await chat(page).getByRole('group', { name: 'Your question' }).getByText('Keep this question in the river article.').count(), 1)
  assert.equal(await chat(page).getByText(firstSuggestion, { exact: true }).count(), 0)
  await page.reload()
  await openArticle(page, 'rich')
  await askButton(page).click()
  await verifyAnswer(page, 'rich', 1)
  assert.equal((await callLog(page, 'load_article_chat')).length, 1, 'the reloaded app read the persisted fixture history')
  assert.deepEqual(await callLog(page, 'ask_article_chat'), [])
}

async function checkEscape(page) {
  const reader = await openArticle(page, 'rich')
  const focus = page.locator('.titlebar-focus-mode')
  await focus.click()
  const paragraph = cue(reader, 23)
  await tab(reader, 'keywords').click()
  await reader.locator('.concept-chip-locate[data-go-cue="23"]').click()
  await verifyJump(reader, 23, archives.rich.citations[23].quote)
  await page.waitForFunction(() => window.conceptsChatFixture.calls.some(call => call.command === 'save_reading_position'
    && call.args.position?.tabs.transcript?.anchor.cue === 23))
  const offset = await paragraph.evaluate(el => el.getBoundingClientRect().top)
  await page.keyboard.press('Meta+j')
  await chat(page).waitFor()
  await page.keyboard.press('Meta+j')
  await chat(page).waitFor({ state: 'hidden' })
  await page.keyboard.press('Meta+j')
  await chat(page).waitFor()
  await page.keyboard.press('Escape')
  await chat(page).waitFor({ state: 'hidden' })
  assert.equal(await focus.getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  await page.locator('.titlebar-focus-mode[aria-pressed="false"]').waitFor()
  assert.equal(await page.locator(readerFrame).isVisible(), true)
  const after = await paragraph.evaluate(el => el.getBoundingClientRect().top)
  assert.ok(Math.abs(after - offset) <= 12, `reading cue retained after toggles (before ${offset}px, after ${after}px)`)
  await page.keyboard.press('Escape')
  await page.locator(readerFrame).waitFor({ state: 'hidden' })
  await openArticle(page, 'rich')
  const reopened = await (await page.locator(readerFrame).elementHandle()).contentFrame()
  try {
    await reopened.waitForFunction(expected => {
      const paragraph = document.querySelector('.reading-paragraph[data-cue-start="23"]')
      return Math.abs(paragraph.getBoundingClientRect().top - expected) <= 12
    }, after)
  } catch {
    const restored = await reopened.evaluate(() => ({
      top: document.querySelector('.reading-paragraph[data-cue-start="23"]').getBoundingClientRect().top,
      position: window.linkreadReadingPosition.getState().tabs.transcript,
    }))
    assert.fail(`reopening should restore cue 23 near ${after}px: ${JSON.stringify(restored)}`)
  }
}

function measureLayout(selectors) {
  const box = el => {
    const r = el.getBoundingClientRect()
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
  }
  // Resolve theme tokens and translucent backgrounds through the browser's own color parser.
  const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const paint = color => { pixel.fillStyle = color; pixel.fillRect(0, 0, 1, 1) }
  const luminance = () => Array.from(pixel.getImageData(0, 0, 1, 1).data).slice(0, 3).map(raw => {
    const channel = raw / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
  }).reduce((sum, channel, i) => sum + channel * [.2126, .7152, .0722][i], 0)
  const contrast = el => {
    paint('white')
    const styles = []
    for (let ancestor = el; ancestor; ancestor = ancestor.parentElement) styles.unshift(getComputedStyle(ancestor))
    for (const style of styles) paint(style.backgroundColor)
    const background = luminance()
    paint(styles.at(-1).color)
    const foreground = luminance()
    return (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05)
  }
  return {
    viewport: document.documentElement.clientWidth,
    width: document.documentElement.scrollWidth,
    elements: Object.fromEntries(selectors.map(selector => {
      const el = document.querySelector(selector)
      return [selector, el && { ...box(el), overflow: el.scrollWidth - el.clientWidth, contrast: contrast(el) }]
    })),
  }
}

function assertLayout(layout, checks) {
  assert.ok(layout.width <= layout.viewport + 1, `horizontal document overflow: ${layout.width} > ${layout.viewport}`)
  for (const [selector, minimum] of Object.entries(checks)) {
    const el = layout.elements[selector]
    assert.ok(el && el.width > 0 && el.height > 0, `${selector} requires visible space`)
    assert.ok(el.left >= -1 && el.right <= layout.viewport + 1 && el.overflow <= 1,
      `${selector} overflows its reading or chat column: ${JSON.stringify(el)}`)
    if (minimum) assert.ok(el.contrast >= minimum, `${selector} contrast ${el.contrast.toFixed(2)} is below ${minimum}:1`)
  }
}

async function checkMatrix(page, theme, width, height) {
  const reader = await openArticle(page, 'rich')
  const frame = page.locator(readerFrame)
  const readerDocument = reader.locator(`html[data-theme="${theme}"]`)
  await readerDocument.waitFor({ state: 'attached' })
  if (theme === 'sepia') await page.locator('html[data-reader-tone="sepia"]').waitFor({ state: 'attached' })
  else await page.locator(`html[data-theme="${theme}"]`).waitFor({ state: 'attached' })
  await tab(reader, 'keywords').click()
  const conceptChecks = { '.concept-section h2': 4.5, '.concept-term-action': 4.5, '.concept-explanation': 4.5,
    '.concept-ask-btn': 4.5, '.concept-item-head': 0, '.concept-name': 0, '.concept-actions': 0 }
  const frameHandle = await (await frame.elementHandle()).contentFrame()
  const conceptLayout = await frameHandle.evaluate(measureLayout, Object.keys(conceptChecks))
  assertLayout(conceptLayout, conceptChecks)
  const { '.concept-item-head': row, '.concept-name': name, '.concept-actions': actions } = conceptLayout.elements
  assert.ok(actions.top >= row.top - 1 && actions.bottom <= row.bottom + 1)
  assert.ok(name.right <= actions.left + 1 || name.bottom <= actions.top + 1, 'concept names and actions do not overlap')
  if (shots) await page.screenshot({ path: path.join(shots, `${theme}-${width}x${height}-key-concepts.png`), animations: 'disabled' })

  const before = await frame.boundingBox()
  await openChat(page, 'rich')
  await chat(page).getByRole('button', { name: archives.rich.suggestedQuestions[0], exact: true }).click()
  const answer = await verifyAnswer(page, 'rich', 1)
  await answer.locator('button.chat-citation').click()
  await verifyJump(reader, 23, archives.rich.citations[23].quote)
  const chatChecks = { '.article-chat-panel': 4.5, '.chat-header': 0, '.chat-thread': 0, '.chat-composer': 0,
    '.chat-prose': 4.5, '.chat-source-quote': 4.5, '.chat-source .chat-timestamp': 4.5, '.chat-prose .chat-citation': 4.5 }
  const layout = await page.evaluate(measureLayout, Object.keys(chatChecks))
  assertLayout(layout, chatChecks)
  // Hanging punctuation can extend past the line box while staying within the reader margins.
  assertLayout(await frameHandle.evaluate(measureLayout, ['.main']), { '.main': 4.5 })
  const panel = layout.elements['.article-chat-panel']
  const resized = await frame.boundingBox()
  assert.ok(layout.elements['.chat-header'].bottom <= layout.elements['.chat-thread'].top + 1)
  assert.ok(layout.elements['.chat-thread'].bottom <= layout.elements['.chat-composer'].top + 1)
  assert.ok(Math.abs(panel.right - width) <= 1 && panel.bottom <= height + 1)
  if (width < 860) {
    assert.equal(await page.locator('.chat-splitter').isVisible(), false)
    assert.equal(resized.width, before.width, 'drawer overlays the reader without resizing it')
    assert.ok(panel.left - resized.x >= 400, 'the drawer leaves the left side of the reader visible')
  } else {
    assert.equal(await page.locator('.chat-splitter').isVisible(), true)
    assert.ok(resized.x + resized.width <= panel.left + 1, 'docked panel does not overlap the reader')
  }
  if (shots) await page.screenshot({ path: path.join(shots, `${theme}-${width}x${height}-article-chat.png`), animations: 'disabled' })
}

try {
  await run('Legacy, rich and raw concept rendering', checkIndex)
  await run('Standalone offline concepts, search and selection', checkOffline)
  await run('Concept Q&A, follow-up and citation jump', checkConceptAndFollowUp)
  await run('Selection Ask AI, Explain and Escape', checkSelection)
  await run('Honest waiting, cancellation and failure retry', checkCancelRetry)
  await run('Pending requests and persisted history stay with their article', checkIsolation)
  await run('⌘J, layered Escape and preserved reading position', checkEscape)
  for (const theme of ['light', 'dark', 'sepia']) {
    for (const [width, height] of [[1440, 900], [1060, 740], [820, 740]]) {
      await run(`${theme} · ${width}×${height}`, page => checkMatrix(page, theme, width, height), { width, height, theme })
    }
  }
} finally {
  await browser.close()
}
process.exitCode = failed ? 1 : 0
