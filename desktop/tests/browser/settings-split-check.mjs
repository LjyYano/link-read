// Real-App browser check for the split settings page: a fixed sidebar on the left and
// only the selected section in the scrolling content on the right.
// Only native IPC is a fixture (settings-split-native.ts). Every request is served from the
// local bundle; nothing reaches the network and no model, ASR or system dialog is invoked.
//
//   cd desktop/tests/browser
//   LINKREAD_PLAYWRIGHT=<directory whose node_modules holds playwright> \
//   LINKREAD_ENGINE=chrome node settings-split-build.mjs && node settings-split-check.mjs [--shots]
//
// LINKREAD_ENGINE: `chrome` (the installed Google Chrome; default), `chromium` or `webkit`
// (Playwright builds), matching LINKREAD_ENGINE in the neighbouring Python checks. Only
// `chrome` has been exercised by the author of this script.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scripts = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(process.env.LINKREAD_REPO || path.join(scripts, '../../..'))
const out = path.resolve(process.env.LINKREAD_SETTINGS_SPLIT_OUT || path.join(repo, '..', 'settings-split-verification'))
const site = path.join(out, 'site')
const shots = path.join(out, 'shots')
const origin = 'http://settings-split.linkread.test'
const sections = ['general', 'reading', 'ai', 'asr', 'youtube']
const scroller = 'form.settings-form'
const results = []

// Playwright is not a project dependency: load it from LINKREAD_PLAYWRIGHT, else from this repo.
const require = createRequire(process.env.LINKREAD_PLAYWRIGHT
  ? path.join(process.env.LINKREAD_PLAYWRIGHT, 'package.json') : import.meta.url)
let playwright
try { playwright = require('playwright') } catch {
  console.error('Playwright is not installed here. Set LINKREAD_PLAYWRIGHT to a directory whose node_modules holds it.')
  process.exit(2)
}
const browser = await (async () => {
  const engine = process.env.LINKREAD_ENGINE || 'chrome'
  if (engine === 'chrome') return playwright.chromium.launch({ channel: 'chrome' })
  if (!['chromium', 'webkit'].includes(engine)) throw new Error(`Unknown LINKREAD_ENGINE: ${engine}`)
  return playwright[engine].launch()
})()

async function check(name, run) {
  try {
    const detail = await run()
    results.push({ name, ok: true })
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`FAIL  ${name}  — ${String(error?.message ?? error).split('\n').slice(0, 8).join(' | ')}`)
  }
}

async function openApp({ width = 1060, height = 640, scheme = 'light', init = {} } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, reducedMotion: 'reduce', locale: 'zh-CN' })
  await context.addInitScript(init => {
    window.__settingsFixture = init
    // Test hook: once armed, the next frame callback runs as a microtask, i.e. before React
    // paints a scheduled update. It disarms itself after that one call.
    const frame = window.requestAnimationFrame.bind(window)
    let armed = false
    window.__settingsEarlyFrames = () => { armed = true }
    window.requestAnimationFrame = callback => {
      if (!armed) return frame(callback)
      armed = false
      queueMicrotask(() => callback(performance.now()))
      return 0
    }
  }, init)
  const external = [], errors = []
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) { external.push(url.href); return route.abort() }
    const file = path.join(site, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
    await route.fulfill({ path: file, contentType: { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(String(error)))
  await page.goto(`${origin}/`)
  await page.waitForSelector('.titlebar-settings', { timeout: 15000 })
  return { context, page, external, errors }
}

async function openSettings(page) {
  await page.click('.titlebar-settings')
  await page.mouse.move(2, 2)
  await page.waitForSelector(scroller)
  await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-busy') === 'false', scroller)
  await page.waitForTimeout(250)
}

async function closeApp(app) {
  const unknown = await app.page.evaluate(() => window.__settingsFixture?.unknown ?? [])
  await app.context.close()
  assert.deepEqual(app.external, [], 'no request left the page')
  assert.deepEqual(app.errors, [], 'no page error')
  assert.deepEqual(unknown, [], 'every native call is answered by the fixture')
}

const measure = page => page.evaluate(selector => {
  const rect = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
  }
  const form = document.querySelector(selector), sidebar = document.querySelector('.settings-sidebar'), workspace = document.querySelector('.workspace')
  return {
    form: rect(form), sidebar: rect(sidebar),
    formScroll: form && { top: form.scrollTop, height: form.scrollHeight, client: form.clientHeight, width: form.scrollWidth, clientWidth: form.clientWidth },
    sidebarScroll: sidebar && { height: sidebar.scrollHeight, client: sidebar.clientHeight },
    workspace: workspace && { height: workspace.scrollHeight, client: workspace.clientHeight },
    shown: [...document.querySelectorAll(`${selector} [role="tabpanel"]:not([hidden])`)].map(el => el.id),
    selected: document.querySelector('.settings-tab.is-active')?.id ?? null,
    labels: [...document.querySelectorAll('.settings-tab-label')].map(el => ({ text: el.textContent, clipped: el.scrollWidth > el.clientWidth })),
    pageWidth: document.documentElement.scrollWidth, innerWidth,
  }
}, scroller)

const scrollTop = page => page.evaluate(selector => document.querySelector(selector).scrollTop, scroller)
const scrollToEnd = page => page.evaluate(selector => { const el = document.querySelector(selector); el.scrollTop = el.scrollHeight }, scroller)

async function insideScroller(page, selector) {
  // A tall popover may open below the fold; the scroller must be able to reveal all of it,
  // without ever needing to scroll sideways.
  const state = await page.evaluate(({ selector, scroller }) => {
    const el = document.querySelector(selector)
    if (!el) return 'missing element'
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const scrollerEl = document.querySelector(scroller)
    if (scrollerEl.scrollWidth > scrollerEl.clientWidth) return 'the popover makes the content scroll sideways'
    const box = scrollerEl.getBoundingClientRect(), r = el.getBoundingClientRect()
    const ok = r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5
    return ok ? '' : JSON.stringify({ element: [r.left, r.top, r.right, r.bottom].map(Math.round), content: [box.left, box.top, box.right, box.bottom].map(Math.round) })
  }, { selector, scroller })
  assert.equal(state, '', `${selector} is cut off: ${state}`)
}

async function onScreen(page, selector) {
  assert.ok(await page.evaluate(({ selector, scroller }) => {
    const box = document.querySelector(scroller).getBoundingClientRect(), r = document.querySelector(selector)?.getBoundingClientRect()
    return Boolean(r) && r.top >= box.top && r.bottom <= box.bottom
  }, { selector, scroller }), `${selector} is not on screen`)
}

async function layoutChecks(label, options) {
  const app = await openApp(options)
  const { page } = app
  // State shots for eyes-only review; taken only with --shots.
  const snap = async name => {
    if (!process.argv.includes('--shots')) return
    await page.mouse.move(2, 2)
    await page.screenshot({ path: path.join(shots, `${label.replace(/[^0-9a-z]/gi, '').toLowerCase()}-state-${name}.png`) })
  }
  try {
    await openSettings(page)

    await check(`${label}: the sidebar is a full-height column left of the content`, async () => {
      const m = await measure(page)
      assert.ok(m.sidebar && m.form, 'both columns exist')
      assert.ok(m.sidebar.right <= m.form.left + 0.5, `sidebar right edge ${m.sidebar.right} is left of the content ${m.form.left}`)
      assert.ok(Math.abs(m.sidebar.top - m.form.top) < 1 && Math.abs(m.sidebar.bottom - m.form.bottom) < 1, 'both columns span the same height')
      assert.equal(Math.round(m.sidebar.width), 216)
      assert.equal(m.workspace.height, m.workspace.client, 'the page itself does not scroll')
      assert.equal(m.sidebarScroll.height, m.sidebarScroll.client, 'the sidebar does not scroll')
      return `sidebar ${Math.round(m.sidebar.width)}×${Math.round(m.sidebar.height)}, content ${Math.round(m.form.width)}×${Math.round(m.form.height)}`
    })

    await check(`${label}: each section alone fills the content scroller, top to bottom`, async () => {
      // With its collapsed parts open, the speech section overflows even on a tall window.
      await page.evaluate(selector => {
        document.querySelectorAll(`${selector} #settings-panel-asr details`).forEach(el => { el.open = true })
      }, scroller)
      const before = (await measure(page)).sidebar, scrolled = []
      for (const id of sections) {
        await page.click(`#settings-tab-${id}`)
        const m = await measure(page)
        assert.deepEqual(m.shown, [`settings-panel-${id}`], `only ${id} is in the content`)
        assert.equal(m.selected, `settings-tab-${id}`)
        if (m.formScroll.height > m.formScroll.client) {
          scrolled.push(id)
          await scrollToEnd(page)
          const at = await page.evaluate(selector => {
            const el = document.querySelector(selector), r = el.getBoundingClientRect()
            const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 12)
            return { top: el.scrollTop, panel: hit?.closest('[role="tabpanel"]')?.id ?? null, blank: hit === el }
          }, scroller)
          assert.ok(at.top > 0, `${id} really scrolled`)
          assert.ok(at.panel === `settings-panel-${id}` || at.blank, `the bottom of the content is still ${id}, not ${at.panel}`)
        }
      }
      assert.ok(scrolled.includes('asr'), 'the speech section is long enough to scroll')
      assert.deepEqual((await measure(page)).sidebar, before, 'the sidebar did not move while the content scrolled')
      return `sections that overflow: ${scrolled.join(', ')}`
    })

    await check(`${label}: nothing scrolls or clips sideways`, async () => {
      const clipped = []
      for (const id of sections) {
        await page.click(`#settings-tab-${id}`)
        const m = await measure(page)
        assert.ok(m.formScroll.width <= m.formScroll.clientWidth, `${id}: content ${m.formScroll.width}px wider than ${m.formScroll.clientWidth}px`)
        assert.ok(m.pageWidth <= m.innerWidth, `${id}: the page scrolls sideways`)
        clipped.push(...m.labels.filter(l => l.clipped).map(l => `${id}:${l.text}`))
      }
      assert.deepEqual(clipped, [], 'sidebar labels are cut off')
      return (await measure(page)).labels.map(l => l.text).join(' · ')
    })

    await check(`${label}: switching sections returns the content to the top`, async () => {
      await page.click('#settings-tab-asr')
      await scrollToEnd(page)
      const from = await scrollTop(page)
      assert.ok(from > 0, 'the speech section was scrolled down first')
      await page.click('#settings-tab-general')
      assert.equal(await scrollTop(page), 0)
      return `from ${Math.round(from)} to 0`
    })

    await check(`${label}: arrow, Home and End keys move through the sidebar`, async () => {
      await page.click('#settings-tab-general')
      const state = () => page.evaluate(() => ({ selected: document.querySelector('.settings-tab.is-active')?.id, focus: document.activeElement?.id }))
      await page.keyboard.press('ArrowDown')
      assert.deepEqual(await state(), { selected: 'settings-tab-reading', focus: 'settings-tab-reading' })
      await snap('focus-ring')
      await page.keyboard.press('ArrowUp')
      assert.equal((await state()).selected, 'settings-tab-general')
      await page.keyboard.press('End')
      assert.equal((await state()).selected, 'settings-tab-youtube')
      await page.keyboard.press('Home')
      assert.equal((await state()).selected, 'settings-tab-general')
      await page.keyboard.press('ArrowRight')
      assert.equal((await state()).selected, 'settings-tab-reading')
      await page.keyboard.press('x')
      assert.equal((await state()).selected, 'settings-tab-reading')
    })

    await check(`${label}: a save error in another section jumps to its field`, async () => {
      await page.click('#settings-tab-ai')
      await page.locator('.settings-provider label', { hasText: '自定义 API' }).click()
      await page.fill('#api-url', 'https://api.example.com/v1')
      await page.fill('#api-model', 'example-model')
      await page.click(`${scroller} button[type="submit"]`)
      await page.waitForFunction(() => document.querySelector('.settings-tab.is-active')?.id === 'settings-tab-asr')
      await page.waitForFunction(() => document.activeElement?.id === 'asr-token')
      await onScreen(page, '#asr-token')
      assert.equal(await page.textContent('#settings-error'), '请填写语音 API 密钥')
      await snap('validation-jump')
    })

    await check(`${label}: the jump still focuses the field when the frame callback runs before the switch is painted`, async () => {
      // React paints the switched section in a later task. A frame callback that fires before
      // that finds the field still hidden, so the jump must not rely on one.
      await page.click('#settings-tab-ai')
      await page.evaluate(selector => {
        window.__settingsEarlyFrames()
        document.querySelector(`${selector} button[type="submit"]`).click()
      }, scroller)
      await page.waitForFunction(() => document.activeElement?.id === 'asr-token', null, { polling: 100, timeout: 2000 })
      assert.equal(await page.evaluate(() => document.querySelector('.settings-tab.is-active')?.id), 'settings-tab-asr')
      await onScreen(page, '#asr-token')
    })

    await check(`${label}: an unsaved change marks its sidebar entry, and Escape asks before leaving`, async () => {
      assert.ok(await page.$('#settings-tab-ai .settings-tab-dot'), 'the AI entry carries the unsaved dot')
      assert.equal(await page.$('#settings-tab-asr .settings-tab-dot'), null, 'the section without edits has no dot')
      await snap('dirty-dot')
      await page.keyboard.press('Escape')
      await page.waitForSelector('dialog.confirm-dialog[open]')
      assert.equal(await page.textContent('dialog.confirm-dialog[open] h2'), '离开设置')
      await snap('leave-dialog')
      await page.click('dialog.confirm-dialog[open] button.secondary')
      await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'detached' })
      assert.ok(await page.$(scroller), 'still in settings')
    })

    await check(`${label}: popovers open inside the content scroller`, async () => {
      await page.click('#settings-tab-general')
      await page.click('[aria-label="存储与同步说明"]')
      await insideScroller(page, '.settings-help-popover')
      await snap('popover-help')
      await page.click('#settings-language-heading')
      await page.click('#settings-tab-ai')
      await page.click('[aria-label="API 密钥更多操作"]')
      await insideScroller(page, '#api-token-menu')
      await snap('popover-secret-menu')
      await page.click('#settings-ai-heading')
      await page.locator('.settings-provider label', { hasText: 'Codex' }).click()
      await page.click('.cli-model-trigger')
      await insideScroller(page, '.cli-model-popover')
      await snap('popover-model')
      await page.click('#settings-ai-heading')
    })
  } finally {
    await closeApp(app)
  }

  await check(`${label}: "前往设置" on Home lands on the AI field`, async () => {
    const home = await openApp({ ...options, init: { ...options.init, missingTool: true } })
    try {
      await home.page.locator('button', { hasText: '前往设置' }).first().click()
      await home.page.waitForSelector(scroller)
      await home.page.waitForFunction(() => document.activeElement?.id === 'codex-path')
      assert.equal(await home.page.evaluate(() => document.querySelector('.settings-tab.is-active')?.id), 'settings-tab-ai')
      await onScreen(home.page, '#codex-path')
    } finally { await closeApp(home) }
  })
}

async function screenshots() {
  await fs.mkdir(shots, { recursive: true })
  for (const [width, height] of [[720, 580], [1060, 640], [1440, 900]]) {
    for (const theme of ['light', 'dark']) {
      const app = await openApp({ width, height, init: { theme, asrEnabled: true } })
      try {
        await openSettings(app.page)
        for (const id of sections) {
          await app.page.click(`#settings-tab-${id}`)
          await app.page.mouse.move(2, 2)
          await app.page.screenshot({ path: path.join(shots, `${width}x${height}-${theme}-${id}.png`) })
        }
      } finally { await closeApp(app) }
    }
  }
  const english = await openApp({ width: 720, height: 580, init: { language: 'en', asrEnabled: true } })
  try {
    await openSettings(english.page)
    for (const id of ['general', 'ai']) {
      await english.page.click(`#settings-tab-${id}`)
      await english.page.mouse.move(2, 2)
      await english.page.screenshot({ path: path.join(shots, `720x580-light-en-${id}.png`) })
    }
    const clipped = (await measure(english.page)).labels.filter(l => l.clipped).map(l => l.text)
    assert.deepEqual(clipped, [], 'English sidebar labels are cut off')
    console.log(`PASS  720×580 English: sidebar labels are whole  — ${(await measure(english.page)).labels.map(l => l.text).join(' · ')}`)
  } finally { await closeApp(english) }
}

try {
  await layoutChecks('720×580', { width: 720, height: 580, init: { asrEnabled: true } })
  await layoutChecks('1060×640 dark', { width: 1060, height: 640, scheme: 'dark', init: { theme: 'dark', asrEnabled: true } })
  await layoutChecks('1440×900', { width: 1440, height: 900, init: { asrEnabled: true } })
  if (process.argv.includes('--shots')) await screenshots()
} finally { await browser.close() }

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed:\n${failed.map(f => `  - ${f.name}`).join('\n')}` : ''}`)
process.exit(failed.length ? 1 : 0)
