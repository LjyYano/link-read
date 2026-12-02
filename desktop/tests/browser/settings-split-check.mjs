// Real-App browser check for the split settings page: a fixed sidebar on the left and
// only the selected section in the scrolling content on the right.
// Native IPC and the reader protocol are fixtures. Every request is served from the
// local bundle; nothing reaches the network and no model, ASR or system dialog is invoked.
//
//   cd desktop/tests/browser
//   LINKREAD_PLAYWRIGHT=<directory whose node_modules holds playwright> \
//   LINKREAD_ENGINE=chrome node settings-split-build.mjs && node settings-split-check.mjs [--shots]
//
// LINKREAD_ENGINE: `chrome` (the installed Google Chrome; default), `chromium` or `webkit`
// (Playwright builds), matching LINKREAD_ENGINE in the neighbouring Python checks.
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

async function openApp({ width = 1060, height = 640, scheme = 'light', init = {}, storageState } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, reducedMotion: 'reduce', locale: 'zh-CN', storageState })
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
    if (url.pathname.startsWith('/native/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline reader fixture</title>' })
    const file = path.join(site, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
    await route.fulfill({ path: file, contentType: { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(String(error)))
  await page.goto(`${origin}/`)
  await page.waitForSelector('[data-personal-trigger]:visible', { timeout: 15000 })
  return { context, page, external, errors }
}

async function openSettings(page) {
  const trigger = page.locator('[data-personal-trigger]:visible')
  const expectedParent = page.viewportSize().width >= 1180 ? '.personal-footer' : '.titlebar-leading'
  assert.ok(await trigger.evaluate((el, selector) => Boolean(el.closest(selector)), expectedParent))
  await trigger.click()
  await page.getByRole('menu').getByRole('menuitem', { name: /Settings…|设置…/ }).click()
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
    shown: [...document.querySelectorAll(`${selector} > [role="tabpanel"]:not([hidden])`)].map(el => el.id),
    selected: document.querySelector('.settings-tab.is-active')?.id ?? null,
    labels: [...document.querySelectorAll('.settings-tab-label')].map(el => ({ text: el.textContent, clipped: el.scrollWidth > el.clientWidth })),
    pageWidth: document.documentElement.scrollWidth, innerWidth,
  }
}, scroller)

const scrollTop = page => page.evaluate(selector => document.querySelector(selector).scrollTop, scroller)
const scrollToEnd = page => page.evaluate(selector => { const el = document.querySelector(selector); el.scrollTop = el.scrollHeight }, scroller)

async function verifyDarkControls() {
  const app = await openApp({ width: 1710, height: 1074, scheme: 'dark', init: { theme: 'dark' } })
  const { page } = app
  const brightness = color => color.match(/\d+/g).slice(0, 3).reduce((sum, channel) => sum + Number(channel), 0)
  const checkElevation = ({ track, thumb }) =>
    assert.ok(brightness(thumb) > brightness(track), `the selected pill ${thumb} should sit above the track ${track}`)
  try {
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    await page.locator('.personal-footer .personal-trigger').click()
    checkElevation(await page.locator('.personal-segmented').evaluate(el => ({
      track: getComputedStyle(el).backgroundColor,
      thumb: getComputedStyle(el.querySelector('[aria-checked="true"]')).backgroundColor,
    })))
    await page.keyboard.press('Escape')
    await openSettings(page)
    await page.click('#settings-tab-reading')
    const tracks = await page.locator('#settings-panel-reading .settings-toggle').evaluateAll(controls => controls.map(control => {
      const checked = control.checked
      const onColor = getComputedStyle(control).backgroundColor
      control.checked = false
      const offColor = getComputedStyle(control).backgroundColor
      control.checked = checked
      return { checked, onColor, offColor }
    }))
    assert.equal(tracks.length, 2)
    for (const { checked, onColor, offColor } of tracks) {
      assert.equal(checked, true)
      assert.equal(onColor, 'rgb(10, 132, 255)')
      assert.notEqual(offColor, onColor)
    }
    const segments = await page.locator('#settings-panel-reading .settings-segmented').evaluateAll(controls => controls.map(control => ({
      track: getComputedStyle(control).backgroundColor,
      thumb: getComputedStyle(control.querySelector('.is-selected')).backgroundColor,
    })))
    assert.ok(segments.length > 0)
    segments.forEach(checkElevation)
  } finally { await closeApp(app) }
}

async function verifyFieldRings() {
  const app = await openApp({ scheme: 'dark', init: { theme: 'dark' } })
  const { page } = app
  const ring = field => field.evaluate(element => {
    const style = getComputedStyle(element)
    return [style.borderTopColor, style.boxShadow, style.outlineStyle]
  })
  const checkRing = async field => {
    const [border, shadow, outline] = await ring(field)
    assert.equal(border, 'rgb(10, 132, 255)')
    assert.match(shadow, /0px 0px 0px 3px/)
    assert.equal(outline, 'none')
  }
  try {
    await openSettings(page)
    const language = page.locator('#settings-panel-general select').first()
    await language.focus()
    await checkRing(language)
    await page.click('#settings-tab-reading')
    await page.keyboard.press('Tab')
    const slider = page.locator('.reading-size-slider')
    await slider.focus()
    assert.equal((await ring(slider))[2], 'solid')
    await page.click('#settings-tab-ai')
    await page.click('#ai-tool-codex')
    const pathField = page.locator('#codex-path')
    await pathField.focus()
    await checkRing(pathField)
    const trigger = page.locator('.cli-model-trigger')
    await trigger.click()
    await checkRing(trigger)
    const search = page.locator('.cli-model-search input')
    await search.focus()
    assert.equal(await search.evaluate(element => getComputedStyle(element).borderTopWidth), '0px')
    assert.deepEqual((await ring(search)).slice(1), ['none', 'none'])
  } finally { await closeApp(app) }
}

async function verifyModelPickerSurface() {
  for (const theme of ['light', 'dark']) {
    const app = await openApp({ width: 1440, height: 900, scheme: theme, init: { theme } })
    const { page } = app
    try {
      await openSettings(page)
      await page.click('#settings-tab-ai')
      await page.click('#ai-tool-codex')
      await page.click('.cli-model-trigger')
      const popover = page.locator('.cli-model-popover')
      const state = await popover.evaluate(element => {
        const list = element.querySelector('.cli-model-list')
        const bounds = list.getBoundingClientRect()
        const options = [...list.querySelectorAll('.cli-model-option-label')].map(option => option.getBoundingClientRect())
        return {
          surface: getComputedStyle(element).backgroundColor,
          listHeight: bounds.height,
          wholeLabels: options.filter(label => label.top >= bounds.top && label.bottom <= bounds.bottom).length,
          clipped: options.some(label => label.top < bounds.bottom && label.bottom > bounds.bottom),
          count: options.length,
          activeBorder: getComputedStyle(list.querySelector('.is-active')).borderTopWidth,
        }
      })
      assert.equal(state.surface, theme === 'dark' ? 'rgb(38, 38, 41)' : 'rgb(255, 255, 255)')
      assert.equal(state.listHeight, 262)
      assert.ok(state.count > 7)
      assert.equal(state.wholeLabels, 7)
      assert.equal(state.clipped, false)
      assert.equal(state.activeBorder, '0px')
      const search = popover.locator('input')
      await search.press('ArrowDown')
      assert.equal(await popover.locator('.is-active').getAttribute('data-option-index'), '1')
      await search.press('ArrowUp')
      assert.equal(await popover.locator('.is-active').getAttribute('data-option-index'), '0')
      await search.press('Enter')
      await popover.waitFor({ state: 'hidden' })
    } finally { await closeApp(app) }
  }
}

async function verifySepiaWorkspace() {
  const first = { id: 'saved', title: 'A saved article', platform: 'local', hasAnalysis: true,
    isRead: true, isStarred: true, sourceUrl: null, author: null, category: '', updatedAt: 1800000000000 }
  const articles = [first, { ...first, id: 'other', title: 'Another article', isRead: false, isStarred: false }]
  for (const [theme, scheme] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']]) {
    const app = await openApp({ width: 1440, height: 1040, scheme, init: { theme, readerTheme: 'sepia', articles } })
    const { page } = app
    async function assertAppTheme() {
      await page.waitForFunction(expected => document.documentElement.dataset.theme === expected
        && !document.documentElement.dataset.readerTone, scheme)
    }
    try {
      await assertAppTheme()
      await page.locator('.library-nav-filters .library-nav-item').first().click()
      const titles = page.locator('.shelf-article-title')
      assert.equal(await titles.first().evaluate(element => getComputedStyle(element).fontSize), '14px')
      await page.locator('.shelf-article-link', { hasText: first.title }).click()
      await page.waitForSelector('html[data-reader-tone="sepia"] .desktop-reader-frame')
      const style = await page.evaluate(() => {
        const bg = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
        const title = selector => {
          const { fontSize, fontWeight } = getComputedStyle(document.querySelector(selector));
          return [fontSize, fontWeight];
        };
        const canvas = document.createElement('canvas').getContext('2d');
        const luminance = (...layers) => {
          canvas.clearRect(0, 0, 1, 1);
          for (const color of layers) { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); }
          return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3).reduce((sum, value, index) => {
            const channel = value / 255;
            return sum + [0.2126, 0.7152, 0.0722][index] * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
          }, 0);
        };
        const contrast = (selector, parent, base) =>
          (luminance(bg(base), bg(parent)) + .05) / (luminance(getComputedStyle(document.querySelector(selector)).color) + .05);
        const row = '.shelf-row[data-selected="true"]';
        const nav = '.library-nav-item[aria-pressed="true"]';
        return {
          sidebar: bg('.library-navigation'), library: bg('.library-workspace'), titlebar: bg('.titlebar'),
          splitter: bg('.library-splitter'), search: bg('.shelf-search'), create: bg('.bookshelf-create'),
          selected: title('.shelf-row[data-selected="true"] .shelf-article-title'),
          other: title('.shelf-row:not([data-selected="true"]) .shelf-article-title'),
          contrast: [
            ...['.shelf-status-read', '.shelf-status-star', '.shelf-source'].map(selector => contrast(`${row} ${selector}`, row, '.library-workspace')),
            ...['.library-nav-count', 'svg'].map(selector => contrast(`${nav} ${selector}`, nav, '.library-navigation')),
          ],
        };
      })
      assert.equal(style.sidebar, 'rgb(240, 233, 218)')
      assert.equal(style.library, 'rgb(248, 243, 232)')
      assert.match(style.titlebar, /^(rgba\(248, 243, 232, 0\.9\)|rgb\(244, 238, 224\))$/)
      assert.equal(style.splitter, 'rgba(94, 73, 45, 0.14)')
      assert.equal(style.search, 'rgb(239, 231, 215)')
      assert.equal(style.create, 'rgba(0, 0, 0, 0)')
      assert.deepEqual(style.selected, ['13px', '600'])
      assert.deepEqual(style.other, ['13px', '500'])
      assert.ok(style.contrast.every(ratio => ratio >= 4.5), JSON.stringify(style.contrast))
      await page.locator('.shelf-search input').focus()
      const accent = await page.locator('.shelf-search').evaluate(element => getComputedStyle(element).borderTopColor)
      assert.equal(accent, 'rgb(138, 83, 21)')
      await page.locator('.personal-footer .personal-trigger').click()
      const personal = page.locator('.personal-menu')
      const surface = await personal.evaluate(element => getComputedStyle(element).backgroundColor)
      assert.match(surface, /^(rgba\(252, 248, 240, 0\.94\)|rgb\(248, 243, 232\))$/)
      await personal.getByRole('menuitem', { name: /Reading & typography|阅读与排版/ }).click()
      await page.waitForSelector('#settings-panel-reading:not([hidden])')
      await assertAppTheme()
      await page.locator('#reading-font-family label:has([value="serif"])').click()
      const fonts = await page.locator('.reading-preview-inner').evaluate(element =>
        [...element.querySelectorAll('.reading-preview-title,.reading-preview-sample')].map(text => getComputedStyle(text).fontFamily))
      assert.ok(fonts[0].startsWith('ui-serif,') && fonts[0] === fonts[1])
      assert.match(await page.locator('.titlebar-back').getAttribute('aria-label'), /返回阅读器|Back to Reader/)
      await page.locator('.titlebar-back').click()
      await page.waitForSelector('html[data-reader-tone="sepia"] .desktop-reader-frame')
      await page.locator('.desktop-reader-back').click()
      await page.waitForSelector('.library-workspace[data-reading="false"] .shelf-article-title')
      await assertAppTheme()
      await page.locator('.library-navigation .library-nav-item').first().click()
      await page.waitForSelector('.home-page')
      await assertAppTheme()
    } finally { await closeApp(app) }
  }
}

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
      await page.click('#ai-tool-api')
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
      await page.click('[aria-label="AI 工具说明"]')
      await insideScroller(page, '.settings-help-popover')
      await snap('popover-ai-help')
      await page.click('#settings-ai-heading')
      await page.click('[aria-label="API 密钥更多操作"]')
      await insideScroller(page, '#api-token-menu')
      await snap('popover-secret-menu')
      await page.click('#settings-ai-heading')
      await page.click('#ai-tool-codex')
      await page.click('.cli-model-trigger')
      await insideScroller(page, '.cli-model-popover')
      await snap('popover-model')
      await page.click('#settings-ai-heading')
    })
  } finally {
    await closeApp(app)
  }

  await check(`${label}: "前往设置" on Home lands on the AI field`, async () => {
    const home = await openApp({ ...options, init: { ...options.init, foundTools: [] } })
    try {
      await home.page.locator('button', { hasText: '前往设置' }).first().click()
      await home.page.waitForSelector(scroller)
      await home.page.waitForFunction(() => document.activeElement?.id === 'codex-path')
      assert.equal(await home.page.evaluate(() => document.querySelector('.settings-tab.is-active')?.id), 'settings-tab-ai')
      await onScreen(home.page, '#codex-path')
    } finally { await closeApp(home) }
  })
}

// The tool list of the AI panel: a dot per tool that answers, a list that stays put while the
// content scrolls, wrapping labels in a narrow window, and a selection that reaches what is saved.
async function toolListChecks() {
  await check('AI 工具列表的状态点', async () => {
    let dots
    const app = await openApp()
    try {
      await openSettings(app.page)
      await app.page.click('#settings-tab-ai')
      await app.page.waitForSelector('#ai-tool-codex.is-found', { timeout: 5000 })
      assert.ok(await app.page.$('#ai-tool-claude.is-found'), 'the default fixture finds Claude Code')
      assert.ok(await app.page.$('#ai-tool-antigravity.is-found'), 'the default fixture finds Antigravity')
      assert.equal(await app.page.$('#ai-tool-api.is-found'), null, 'an empty API configuration gets no dot')
      await app.page.click('#ai-tool-api')
      await app.page.fill('#api-url', 'https://api.example.com/v1')
      await app.page.fill('#api-model', 'example-model')
      await app.page.waitForSelector('#ai-tool-api.is-found', { timeout: 2000 })
      dots = await app.page.$$eval('.ai-tool.is-found', els => els.map(el => el.id).join(', '))
    } finally { await closeApp(app) }
    const partial = await openApp({ init: { foundTools: ['codex'] } })
    try {
      await openSettings(partial.page)
      await partial.page.click('#settings-tab-ai')
      // Claude Code's answer is visible on its own status line; read it there, then select another
      // row, because the selected row keeps its colour.
      await partial.page.click('#ai-tool-claude')
      await partial.page.waitForFunction(() => document.querySelector('.settings-tool-status')?.textContent.includes('未检测到'))
      await partial.page.click('#ai-tool-codex')
      await partial.page.waitForSelector('#ai-tool-codex.is-found')
      const colours = await partial.page.evaluate(() => {
        const row = document.querySelector('#ai-tool-claude'), label = row.querySelector('.ai-tool-label')
        const probe = document.createElement('span')
        probe.style.color = 'var(--muted)'
        row.appendChild(probe)
        const muted = getComputedStyle(probe).color
        probe.remove()
        return { found: row.classList.contains('is-found'), label: getComputedStyle(label).color, muted }
      })
      assert.equal(colours.found, false, 'a tool the fixture does not find gets no dot')
      assert.equal(colours.label, colours.muted, 'the name of a missing tool is not in the muted colour')
      if (process.argv.includes('--shots')) {
        await fs.mkdir(shots, { recursive: true })
        await partial.page.mouse.move(2, 2)
        await partial.page.screenshot({ path: path.join(shots, '1060x640-light-ai-claude-missing.png') })
      }
      return `dots on ${dots}, and on ai-tool-api once address and model are filled; without Claude Code its name is ${colours.label}`
    } finally { await closeApp(partial) }
  })

  await check('五个工具的图标在浅色和深色模式下正常显示', async () => {
    for (const theme of ['light', 'dark']) {
      const app = await openApp({ scheme: theme, init: { theme } })
      try {
        await openSettings(app.page)
        await app.page.click('#settings-tab-ai')
        const icons = app.page.locator('.ai-tool-list .ai-tool-icon')
        const rendered = await icons.evaluateAll(elements => Promise.all(elements.map(async element => {
          const img = element.querySelector('img')
          if (img) await img.decode()
          return { tool: element.dataset.tool, loaded: img ? img.naturalWidth > 0 : !!element.querySelector('svg') }
        })))
        assert.deepEqual(rendered, ['codex', 'claude', 'api', 'copilot', 'antigravity'].map(tool => ({ tool, loaded: true })))
        const filter = await app.page.locator('#ai-tool-copilot img').evaluate(img => getComputedStyle(img).filter)
        assert.equal(filter, theme === 'dark' ? 'invert(1)' : 'none')
      } finally { await closeApp(app) }
    }
  })

  await check('工具列表不随内容滚动', async () => {
    // Give the detail pane enough height to scroll in a supported window. The list travels with
    // the content until it reaches the top of the scroller, then stays while the details scroll.
    const app = await openApp({ width: 1060, height: 580 })
    try {
      await openSettings(app.page)
      await app.page.click('#settings-tab-ai')
      await app.page.click('#ai-tool-api')
      await app.page.locator('.ai-tool-detail').evaluate(detail => { detail.style.minHeight = '900px' })
      const listTop = () => app.page.evaluate(() => document.querySelector('.ai-tool-list').getBoundingClientRect().top)
      const formTop = await app.page.evaluate(selector => document.querySelector(selector).getBoundingClientRect().top, scroller)
      const setScroll = value => app.page.evaluate(({ selector, top }) => { document.querySelector(selector).scrollTop = top }, { selector: scroller, top: value })
      const rest = await listTop()
      await scrollToEnd(app.page)
      const end = await scrollTop(app.page)
      assert.ok(end - 20 >= rest - formTop, `the AI section barely scrolls (${end}px); the list never reaches the top of the scroller`)
      await setScroll(end - 20)
      const stuck = await listTop()
      await setScroll(end)
      const bottom = await app.page.evaluate(selector => {
        const box = document.querySelector(selector).getBoundingClientRect(), list = document.querySelector('.ai-tool-list').getBoundingClientRect()
        return { top: list.top, inside: list.top >= box.top - 0.5 && list.bottom <= box.bottom + 0.5 }
      }, scroller)
      assert.ok(Math.abs(bottom.top - stuck) < 1, `the list moved from ${stuck} to ${bottom.top} over the last 20px of scrolling`)
      assert.ok(bottom.inside, 'the list is cut off at the end of the content')
      return `content scrolled ${Math.round(end)}px; the list stopped at ${bottom.top.toFixed(1)}px and stayed there over the last 20px`
    } finally { await closeApp(app) }
  })

  await check('720×580 下没有横向滚动', async () => {
    const widths = []
    for (const language of ['zh-CN', 'en']) {
      const app = await openApp({ width: 720, height: 580, init: { language, provider: 'copilot', foundTools: ['copilot'] } })
      try {
        await openSettings(app.page)
        await app.page.click('#settings-tab-ai')
        assert.equal(await app.page.locator('#ai-tool-copilot .ai-tool-default-badge').textContent(), language === 'en' ? 'Default' : '默认')
        await app.page.waitForSelector('#ai-tool-copilot.is-found')
        const tools = await app.page.locator('.ai-tool').evaluateAll(rows => rows.map(row => row.id.slice('ai-tool-'.length)))
        assert.deepEqual(tools, ["codex", "claude", "api", "copilot", "antigravity"])
        for (const tool of tools) {
          await app.page.click(`#ai-tool-${tool}`)
          const layout = await app.page.evaluate(selector => {
            const form = document.querySelector(selector)
            const name = document.querySelector('#ai-tool-copilot .ai-tool-label')
            return { scroll: form.scrollWidth, client: form.clientWidth, position: getComputedStyle(document.querySelector('.ai-tool-list')).position,
              copilotClipped: name.scrollWidth > name.clientWidth }
          }, scroller)
          assert.ok(layout.scroll <= layout.client, `${language} ${tool}: content ${layout.scroll}px wide, ${layout.client}px visible`)
          assert.equal(layout.position, 'static', `${language} ${tool}: the list is not a row of labels`)
          assert.equal(layout.copilotClipped, false, `${language} ${tool}: GitHub Copilot is clipped`)
          if (tool === 'antigravity') {
            assert.match(await app.page.textContent('#antigravity-note'), language === 'en' ? /keeps each conversation/ : /历史记录/)
            if (process.argv.includes('--shots')) {
              await fs.mkdir(shots, { recursive: true })
              await app.page.screenshot({ path: path.join(shots, `720x580-light-${language}-antigravity.png`) })
            }
          }
          widths.push(`${language} ${tool} ${layout.scroll}/${layout.client}px`)
        }
      } finally { await closeApp(app) }
    }
    return widths.join(' · ')
  })

  await check('Claude Code 的 GLM 配置只建议当前网关模型', async () => {
    const app = await openApp({ init: { claudeUsesGlm: true, modelCatalogDelayMs: 800 } })
    try {
      await openSettings(app.page)
      await app.page.click('#settings-tab-ai')
      await app.page.click('#ai-tool-claude')
      await app.page.click('#claude-model')
      const labels = app.page.locator('.cli-model-option-label')
      assert.deepEqual(await labels.allTextContents(), ['CLI 默认'])
      await app.page.getByRole('option', { name: 'glm-5.3-flash', exact: true }).waitFor()
      assert.deepEqual(await labels.allTextContents(), ['CLI 默认', 'glm-5.4', 'glm-5.3-flash'])
      await app.page.getByRole('option', { name: 'glm-5.3-flash', exact: true }).click()
      assert.match(await app.page.textContent('#claude-model'), /glm-5\.3-flash/)
    } finally { await closeApp(app) }
  })

  await check('提前读取模型列表并复用缓存，刷新失败时显示上次结果', async () => {
    const app = await openApp({ init: {
      foundTools: ['codex', 'claude', 'copilot', 'antigravity'],
      modelCatalogDelayMs: 400,
    } })
    try {
      await openSettings(app.page)
      assert.equal(await app.page.evaluate(() => window.__settingsFixture.calls
        .some(call => call.command === 'list_cli_models' && call.args.provider === 'copilot')), false)
      await app.page.click('#settings-tab-ai')
      await app.page.waitForFunction(() => ['copilot', 'antigravity'].every(provider => window.__settingsFixture.calls
        .some(call => call.command === 'list_cli_models' && call.args.provider === provider)))
      await app.page.click('#ai-tool-copilot')
      await app.page.click('#copilot-model')
      const defaultPathModel = app.page.getByRole('option', { name: 'copilot-default-path' })
      await defaultPathModel.waitFor()
      await app.page.click('#copilot-model')
      await app.page.fill('#copilot-path', '/fixture/copilot')
      await app.page.click('#copilot-model')
      const customPathModel = app.page.getByRole('option', { name: 'copilot-custom' })
      await customPathModel.waitFor()
      assert.equal(await defaultPathModel.count(), 0)
      await customPathModel.click()
      assert.match(await app.page.textContent('#copilot-model'), /copilot-custom/)
      await app.page.click('#copilot-model')
      await customPathModel.waitFor()
      const executables = await app.page.evaluate(() => window.__settingsFixture.calls
        .filter(call => call.command === 'list_cli_models' && call.args.provider === 'copilot')
        .map(call => call.args.executable))
      assert.deepEqual(executables, ['', '/fixture/copilot'])
      await app.page.evaluate(() => {
        const realNow = performance.now.bind(performance)
        Object.defineProperty(performance, 'now', { value: () => realNow() + 301_000, configurable: true })
      })
      await app.page.click('#copilot-model')
      await app.page.click('#copilot-model')
      await customPathModel.waitFor()
      await app.page.locator('.cli-model-catalog-status').filter({ hasText: '正在刷新模型列表' }).waitFor()
      await app.page.locator('.cli-model-catalog-status').waitFor({ state: 'hidden' })
      await app.page.evaluate(() => { window.__settingsFixture.failCopilotModelList = true })
      await app.page.getByRole('button', { name: '刷新模型列表' }).click()
      await customPathModel.waitFor()
      await app.page.locator('.cli-model-catalog-status').filter({ hasText: '显示上次获取的模型列表' }).waitFor()
      const saved = await app.page.evaluate(() => JSON.parse(localStorage.getItem('linkread-cli-model-catalog-v1-copilot')))
      assert.equal(saved.models[0].id, 'copilot-custom')
      const refreshedPaths = await app.page.evaluate(() => window.__settingsFixture.calls
        .filter(call => call.command === 'list_cli_models' && call.args.provider === 'copilot')
        .map(call => call.args.executable))
      assert.deepEqual(refreshedPaths, ['', '/fixture/copilot', '/fixture/copilot', '/fixture/copilot'])
      await app.page.click('#ai-tool-antigravity')
      await app.page.click('#antigravity-model')
      await app.page.locator('.cli-model-catalog-status').filter({ hasText: '暂时无法读取模型列表' }).waitFor()
      await app.page.getByRole('option', { name: 'CLI 默认' }).waitFor()
      await app.page.getByRole('textbox', { name: '搜索模型' }).fill('manual-model')
      await app.page.getByRole('option', { name: /manual-model/ }).click()
      assert.match(await app.page.textContent('#antigravity-model'), /manual-model/)
    } finally { await closeApp(app) }
  })

  await check('重启后先显示本地模型列表，再后台刷新过期缓存', async () => {
    const init = {
      foundTools: ['codex', 'claude', 'copilot', 'antigravity'],
      antigravityModelListAvailable: true,
    }
    const tools = [
      ['copilot', 'copilot-default-path'],
      ['antigravity', 'agy-example'],
    ]
    const keys = tools.map(([tool]) => `linkread-cli-model-catalog-v1-${tool}`)
    const original = await openApp({ init })
    let storageState
    try {
      await openSettings(original.page)
      await original.page.click('#settings-tab-ai')
      await original.page.waitForFunction(cacheKeys => cacheKeys.every(key => localStorage.getItem(key)), keys)
      storageState = await original.context.storageState()
    } finally { await closeApp(original) }

    const entries = storageState.origins.find(item => item.origin === origin).localStorage
    for (const key of keys) {
      const entry = entries.find(item => item.name === key)
      const saved = JSON.parse(entry.value)
      entry.value = JSON.stringify({ ...saved, savedAt: Date.now() - 301_000 })
    }
    const reopened = await openApp({ storageState, init: { ...init, modelCatalogDelayMs: 5000 } })
    try {
      await openSettings(reopened.page)
      await reopened.page.click('#settings-tab-ai')
      for (const [tool, model] of tools) {
        await reopened.page.click(`#ai-tool-${tool}`)
        await reopened.page.click(`#${tool}-model`)
        const status = reopened.page.locator('.cli-model-catalog-status').filter({ hasText: '正在刷新模型列表' })
        assert.equal(await status.isVisible(), true, `${tool} is still refreshing`)
        assert.equal(await reopened.page.getByRole('option', { name: model }).isVisible(), true, `${tool} already shows cached models`)
      }
    } finally { await closeApp(reopened) }
  })

  await check('换一个工具保存后生效', async () => {
    const app = await openApp()
    try {
      await openSettings(app.page)
      await app.page.click('#settings-tab-ai')
      assert.ok(await app.page.$('#codex-path'), 'Codex is the saved tool')
      const save = app.page.locator('#settings-panel-ai button[type="submit"]')
      for (const tool of ['claude', 'api', 'copilot', 'antigravity']) {
        await app.page.click(`#ai-tool-${tool}`)
        assert.equal(await app.page.getAttribute(`#ai-tool-${tool}`, 'aria-selected'), 'true')
        assert.equal(await app.page.locator('.ai-tool.is-default').getAttribute('id'), 'ai-tool-codex')
        assert.equal(await save.isEnabled(), false)
        assert.equal(await app.page.locator('.settings-tab-dot').count(), 0)
      }
      assert.equal(await app.page.evaluate(() => window.__settingsFixture.calls.filter(call => call.command === 'save_preferences').length), 0)
      assert.ok(await app.page.$('#antigravity-path'), 'the Antigravity fields are shown')
      assert.equal(await app.page.$('#codex-path'), null, 'the Codex fields are gone')
      await app.page.click('.ai-tool-set-default')
      assert.equal(await app.page.locator('.ai-tool.is-default').getAttribute('id'), 'ai-tool-antigravity')
      assert.equal(await save.isEnabled(), true)
      await app.page.fill('#antigravity-path', '/fixture/agy')
      await app.page.click(`${scroller} button[type="submit"]`)
      await app.page.waitForFunction(() => window.__settingsFixture.calls.some(call => call.command === 'save_preferences'))
      // The native side receives the whole envelope { version, preferences, language, … }.
      const saved = await app.page.evaluate(() => window.__settingsFixture.calls.find(call => call.command === 'save_preferences').args.preferences.preferences)
      assert.equal(saved.provider, 'antigravity')
      assert.equal(saved.paths.antigravity, '/fixture/agy')
      assert.equal(await app.page.getAttribute('#ai-tool-antigravity', 'aria-selected'), 'true')
      await app.page.locator('#settings-panel-ai .settings-save-status[data-state="saved"]').waitFor()
      await app.page.click('#settings-tab-youtube')
      assert.equal(await app.page.locator('#settings-panel-youtube .settings-save-status').textContent(), '')
      await app.page.click('#settings-tab-ai')
      assert.equal(await app.page.locator('#settings-panel-ai .settings-save-status').textContent(), '')
      return `save_preferences carried provider "${saved.provider}"`
    } finally { await closeApp(app) }
  })

  await check('再点一次已选中的行不清空结果', async () => {
    const app = await openApp()
    try {
      await openSettings(app.page)
      await app.page.click('#settings-tab-ai')
      await app.page.click('#ai-tool-api')
      await app.page.fill('#api-url', 'https://api.example.com/v1')
      await app.page.fill('#api-model', 'example-model')
      await app.page.click(`${scroller} .settings-connect-row button`)
      await app.page.waitForSelector('.settings-test-error')
      const message = await app.page.textContent('.settings-test-error')
      await app.page.click('#ai-tool-api')
      assert.equal(await app.page.textContent('.settings-test-error'), message, 'reselecting the row cleared the test result')
      await app.page.keyboard.press('End')
      assert.equal(await app.page.evaluate(() => document.activeElement.id), 'ai-tool-antigravity')
      await app.page.keyboard.press('Home')
      assert.equal(await app.page.evaluate(() => document.activeElement.id), 'ai-tool-codex')
      await app.page.click('#ai-tool-api')
      assert.equal(await app.page.textContent('.settings-test-error'), message)
      return message
    } finally { await closeApp(app) }
  })
}

async function settingsLoopChecks() {
  await check('Discard, save shortcut, and cross-tab unsaved actions share the draft', async () => {
    const app = await openApp({ width: 720, height: 580, init: { language: 'en' } })
    const { page } = app
    const saved = () => page.evaluate(() => window.__settingsFixture.calls
      .filter(call => call.command === 'save_preferences').map(call => call.args.preferences.preferences))
    const banner = page.locator('.settings-unsaved-banner:visible')
    try {
      await openSettings(page)
      assert.equal(await page.locator('.titlebar-back').getAttribute('aria-label'), 'Back to Home')
      await page.click('#settings-tab-ai')
      await page.fill('#codex-path', '/fixture/discard-me')
      await page.getByRole('button', { name: 'Discard', exact: true }).click()
      assert.equal(await page.inputValue('#codex-path'), '')
      assert.equal(await page.locator('.settings-tab-dot').count(), 0)
      assert.deepEqual(await saved(), [])

      await page.fill('#codex-path', '/fixture/shortcut')
      await page.keyboard.press('Control+s')
      await page.locator('#settings-panel-ai .settings-save-status[data-state="saved"]').waitFor()
      assert.equal((await saved()).at(-1).paths.codex, '/fixture/shortcut')
      await page.keyboard.press('Control+s')
      assert.equal((await saved()).length, 1, 'a clean shortcut does not persist again')

      await page.fill('#codex-path', '/fixture/general-banner')
      await page.click('#settings-tab-youtube')
      await page.click('#youtube-cookie-mode label:has([value="browser"])')
      await page.click('#settings-tab-general')
      assert.match(await banner.textContent(), /Unsaved changes in AI generation · YouTube cookies/)
      const width = await banner.evaluate(el => {
        const form = el.closest('.settings-form')
        return [el.scrollWidth <= el.clientWidth, form.scrollWidth <= form.clientWidth]
      })
      assert.deepEqual(width, [true, true])
      await banner.getByRole('button', { name: 'Review', exact: true }).click()
      assert.equal(await page.locator('#settings-tab-ai').getAttribute('aria-selected'), 'true')
      assert.equal(await page.inputValue('#codex-path'), '/fixture/general-banner')
      await page.click('#settings-tab-reading')
      await banner.getByRole('button', { name: 'Discard', exact: true }).click()
      await banner.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.settings-tab-dot').count(), 0)

      await page.click('#settings-tab-ai')
      assert.equal(await page.inputValue('#codex-path'), '/fixture/shortcut')
      await page.fill('#codex-path', '/fixture/reading-banner')
      await page.click('#settings-tab-reading')
      await banner.getByRole('button', { name: 'Save settings', exact: true }).click()
      await banner.waitFor({ state: 'hidden' })
      assert.equal((await saved()).at(-1).paths.codex, '/fixture/reading-banner')
      assert.equal((await saved()).length, 2)
    } finally { await closeApp(app) }
  })

  await check('Save & leave returns on success and focuses the failed provider field on validation failure', async () => {
    const app = await openApp({ init: { language: 'en', token: null } })
    const { page } = app
    const dialog = page.locator('dialog.confirm-dialog[open]')
    try {
      await openSettings(page)
      await page.click('#settings-tab-ai')
      await page.click('#ai-tool-api')
      const testConnection = page.getByRole('button', { name: 'Test connection', exact: true })
      assert.equal(await testConnection.isDisabled(), true)
      assert.equal(await testConnection.getAttribute('title'), 'Enter the API URL, model, and key to test')
      await page.fill('#api-url', 'http://localhost:1234/v1')
      assert.equal(await testConnection.isDisabled(), true, 'loopback still requires a model')
      await page.fill('#api-model', 'example-model')
      assert.equal(await testConnection.isEnabled(), true, 'loopback can test without a key')
      await page.fill('#api-url', 'https://api.example.com/v1')
      assert.equal(await testConnection.isDisabled(), true, 'remote API requires a key')
      await page.click('.ai-tool-set-default')
      await page.click('#ai-tool-claude')
      await page.click('#settings-tab-general')
      await page.keyboard.press('Escape')
      await dialog.waitFor()
      assert.deepEqual(await dialog.locator('footer button').allTextContents(), ['Cancel', 'Discard and leave', 'Save & leave'])
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('#settings-tab-general').getAttribute('aria-selected'), 'true')
      await page.keyboard.press('Escape')
      await dialog.getByRole('button', { name: 'Save & leave', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.activeElement?.id === 'api-token')
      assert.equal(await page.locator('#ai-tool-api').getAttribute('aria-selected'), 'true')
      assert.match(await page.textContent('#settings-error'), /key/i)
      await onScreen(page, '#api-token')
      await page.fill('#api-url', 'http://localhost:1234/v1')
      await page.keyboard.press('Escape')
      await dialog.getByRole('button', { name: 'Save & leave', exact: true }).click()
      await page.waitForSelector('.home-page')
      const final = await page.evaluate(() => window.__settingsFixture.calls
        .filter(call => call.command === 'save_preferences').map(call => call.args.preferences.preferences.provider))
      assert.deepEqual(final, ['api'])

      await openSettings(page)
      await page.click('#settings-tab-ai')
      await page.fill('#api-model', 'discard-this-model')
      await page.keyboard.press('Escape')
      await dialog.getByRole('button', { name: 'Discard and leave', exact: true }).click()
      await page.waitForSelector('.home-page')
      await openSettings(page)
      await page.click('#settings-tab-ai')
      assert.equal(await page.inputValue('#api-model'), 'example-model')
    } finally { await closeApp(app) }
  })

  await check('Task Center can repeatedly target Settings without changing its Library origin', async () => {
    const now = 1800000000000, source = 'https://www.youtube.com/watch?v=abcdefghijk'
    const app = await openApp({ width: 1440, height: 900, init: { language: 'en', journal: { version: 1, tasks: [{
      id: 'qa-settings-link', createdAt: now, updatedAt: now, status: 'error',
      input: { source, sourceKey: source, localFile: false, replaceRequested: false },
      metadata: { title: 'Fixture video', platform: 'youtube' },
      settings: { provider: 'codex', executable: '', baseUrl: '', model: '',
        asr: { enabled: false, reuseToken: false, baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
          model: 'paraformer-v2', maxMinutes: 120, chunkMinutes: 5, ffmpegPath: '' } },
      progress: { step: 0, percent: 0, message: 'Fixture requires sign-in' },
      failure: { code: 'subtitles_unavailable', message: 'Fixture requires sign-in', retryable: false, action: 'source', stage: 'extract' },
    }] } } })
    const { page } = app
    try {
      await page.click('.library-nav-filters .library-nav-item:first-child')
      await page.waitForSelector('.bookshelf-page')
      await openSettings(page)
      for (let attempt = 0; attempt < 2; attempt++) {
        await page.click('#settings-tab-general')
        await page.click('.titlebar-tasks')
        const tasks = page.locator('dialog.task-center[open]')
        const attention = tasks.locator('.task-center-attention .task-center-disclosure')
        if (await attention.getAttribute('aria-expanded') === 'false') await attention.click()
        await tasks.getByRole('button', { name: 'Configure YouTube cookies', exact: true }).click()
        await page.waitForFunction(() => document.activeElement?.id === 'youtube-cookie-mode')
        assert.equal(await page.locator('#settings-tab-youtube').getAttribute('aria-selected'), 'true')
        assert.equal(await page.locator('.titlebar-back').getAttribute('aria-label'), 'Back to Library')
      }
      await page.click('.titlebar-back')
      await page.waitForSelector('.bookshelf-page')
      await page.locator('.settings-page').waitFor({ state: 'hidden' })
    } finally { await closeApp(app) }
  })

  await check('Instant-save feedback stays in its own card and settles', async () => {
    const app = await openApp({ init: { language: 'en' } })
    const { page } = app
    const updates = page.locator('[aria-labelledby="settings-updates-heading"]')
    const languageStatus = page.locator('[aria-labelledby="settings-language-heading"] .settings-auto-save')
    try {
      await openSettings(page)
      await updates.locator('#settings-update-auto-check').click()
      const saved = updates.getByText('Saved automatically', { exact: true })
      await saved.waitFor()
      assert.equal(await languageStatus.textContent(), 'Auto-saves')
      await saved.waitFor({ state: 'hidden', timeout: 4000 })
      assert.equal(await updates.getByText('Auto-saves', { exact: true }).isVisible(), true)
      await page.getByLabel('Generated page language').selectOption('zh-CN')
      await page.waitForFunction(() => document.querySelector('[aria-labelledby="settings-language-heading"] .settings-auto-save').textContent.trim() === 'Saved automatically')
      assert.equal(await saved.isVisible(), false)
      await page.click('#settings-tab-reading')
      await page.click('#settings-tab-general')
      assert.equal(await languageStatus.textContent(), 'Auto-saves')
    } finally { await closeApp(app) }
  })

  await check('Reading preview matches book alignment and only saves the latest slider value', async () => {
    const app = await openApp({ width: 1060, height: 750, init: { language: 'en' } })
    const { page } = app
    const fontWrites = () => page.evaluate(() => window.__settingsFixture.calls
      .filter(call => call.command === 'save_preferences').map(call => call.args.preferences.reading.fontSize))
    try {
      await openSettings(page)
      await page.click('#settings-tab-asr')
      const asrPanel = page.locator('#settings-panel-asr')
      assert.equal(await asrPanel.getByRole('switch').isChecked(), false)
      assert.match(await asrPanel.locator('.settings-card-summary').textContent(), /Off by default.*Model Studio speech charges/)
      await page.click('#settings-tab-reading')
      const samples = page.locator('.reading-preview-sample')
      assert.equal(await samples.count(), 2)
      assert.equal(await page.locator('.reading-preview-inner').getAttribute('lang'), 'en')
      for (const [preset, gap] of [['compact', 0.72], ['standard', 0.88], ['relaxed', 1.12]]) {
        await page.click(`#reading-line-spacing label:has([value="${preset}"])`)
        await page.waitForFunction(expected => document.querySelector('.reading-preview-inner').style.getPropertyValue('--preview-para-gap') === expected, `${gap}em`)
        const styles = await samples.evaluateAll(paragraphs => paragraphs.map(element => {
          const style = getComputedStyle(element)
          return [style.textAlign, style.hyphens, parseFloat(style.marginBottom) / parseFloat(style.fontSize)]
        }))
        assert.deepEqual(styles.map(([align, hyphens]) => [align, hyphens]), [['justify', 'auto'], ['justify', 'auto']])
        assert.ok(Math.abs(styles[0][2] - gap) < 0.002 && styles[1][2] === 0, JSON.stringify(styles))
      }
      const slider = page.locator('.reading-size-slider')
      await slider.scrollIntoViewIfNeeded()
      const writeCount = (await fontWrites()).length
      const inputValues = (element, { values, commit }) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        for (const value of values) {
          setter.call(element, value)
          element.dispatchEvent(new Event('input', { bubbles: true }))
        }
        const writes = window.__settingsFixture.calls.filter(call => call.command === 'save_preferences').length
        if (commit) element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
        return writes
      }
      assert.equal(await slider.evaluate(inputValues, { values: [18, 19, 20, 21, 22], commit: false }), writeCount)
      assert.equal(await page.locator('.reading-size-value').textContent(), '22 px')
      assert.equal(await samples.first().evaluate(element => getComputedStyle(element).fontSize), '22px')
      await page.waitForFunction(count => window.__settingsFixture.calls.filter(call => call.command === 'save_preferences').length > count, writeCount)
      assert.deepEqual((await fontWrites()).slice(writeCount), [22])
      assert.equal(await slider.evaluate(inputValues, { values: [23, 24], commit: true }), writeCount + 1)
      await page.waitForFunction(count => window.__settingsFixture.calls.filter(call => call.command === 'save_preferences').length > count, writeCount + 1)
      assert.deepEqual((await fontWrites()).slice(writeCount), [22, 24])
      await page.getByRole('button', { name: 'Decrease font size' }).click()
      await page.waitForFunction(count => window.__settingsFixture.calls.filter(call => call.command === 'save_preferences').length > count, writeCount + 2)
      assert.deepEqual((await fontWrites()).slice(writeCount), [22, 24, 23])
      await page.setViewportSize({ width: 560, height: 580 })
      assert.deepEqual(await samples.evaluateAll(elements => elements.map(element => getComputedStyle(element).textAlign)), ['left', 'left'])
    } finally { await closeApp(app) }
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
  await check('Dark switches use accent and selected segments sit above their tracks', verifyDarkControls)
  await check('Settings controls use the accent ring while the model search stays borderless and the slider keeps its outline', verifyFieldRings)
  await check('The opaque model picker shows seven complete rows and keeps borderless keyboard navigation', verifyModelPickerSurface)
  await check('Sepia warms the full Reader window, keeps Library titles quiet, and restores the app appearance outside Reader', verifySepiaWorkspace)
  await layoutChecks('720×580', { width: 720, height: 580, init: { asrEnabled: true } })
  await layoutChecks('1060×640 dark', { width: 1060, height: 640, scheme: 'dark', init: { theme: 'dark', asrEnabled: true } })
  await layoutChecks('1440×900', { width: 1440, height: 900, init: { asrEnabled: true } })
  await toolListChecks()
  await settingsLoopChecks()
  if (process.argv.includes('--shots')) await screenshots()
} finally { await browser.close() }

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed:\n${failed.map(f => `  - ${f.name}`).join('\n')}` : ''}`)
process.exit(failed.length ? 1 : 0)
