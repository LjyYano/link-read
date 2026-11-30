import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve, join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createLogger, createServer } from "vite"
import { defaultAsr } from "../src/asrSettings.ts"
import { defaultReadingPreferences } from "../src/readingPreferences.ts"
import { neighborSettingsTab } from "../src/settingsState.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const sections = ["general", "reading", "ai", "asr", "youtube"]

// The section list, the deep links and the validation jumps all depend on the
// markup the real Settings component emits, so the tests render that component.
let server
let Settings
let cache
before(async () => {
  cache = mkdtempSync(join(tmpdir(), "linkread-settings-layout-"))
  server = await createServer({
    root,
    configFile: join(root, "vite.config.ts"),
    cacheDir: cache,
    customLogger: createLogger("silent"),
    server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null },
    optimizeDeps: { entries: [] },
  })
  await server.listen()
  // Settings reads the locale from the module instance Vite loads for it, so set it there.
  const { setLocale } = await server.ssrLoadModule("/src/language.ts")
  setLocale("zh-CN")
  Settings = (await server.ssrLoadModule("/src/Settings.tsx")).Settings
})
after(async () => {
  await server?.close()
  if (cache) rmSync(cache, { recursive: true, force: true })
})

const noop = () => {}
const base = {
  preferences: { provider: "codex", paths: { codex: "", claude: "" }, api: { baseUrl: "", model: "" }, asr: { ...defaultAsr } },
  onSave: noop, onBack: noop, onTokenChanged: noop, settingsGate: {}, settingsRecovery: false, leaveGuard: { current: null },
  language: { interfaceLanguage: "zh-CN", pageLanguage: "original" }, onLanguageChange: noop, languageError: "",
  theme: "system", onThemeChange: noop, resolvedAppTheme: "light",
  reading: defaultReadingPreferences(), onReadingChange: noop, unifiedHeader: true,
}
const renderSettings = target => renderToStaticMarkup(createElement(Settings, { ...base, target }))
const visibleSections = html => [...html.matchAll(/<div id="(settings-panel-[a-z]+)"([^>]*)>/g)]
  .filter(match => !/\bhidden=""/.test(match[2])).map(match => match[1])

test("only the selected settings section is shown", () => {
  for (const target of sections) {
    assert.deepEqual(visibleSections(renderSettings(target)), [`settings-panel-${target}`])
  }
})

test("settings sections form a vertical list with focus on the selected entry", () => {
  const html = renderSettings("reading")
  const tablist = html.match(/<div class="settings-tabs"[^>]*>/)?.[0]
  assert.match(tablist, /role="tablist"/)
  assert.match(tablist, /aria-orientation="vertical"/)
  assert.match(tablist, /aria-label="设置分类"/)
  assert.deepEqual([...html.matchAll(/id="settings-tab-([a-z]+)"/g)].map(match => match[1]), sections)
  assert.match(html, /<button id="settings-tab-reading"[^>]*aria-selected="true"/)
  // Only the selected entry sits in the Tab order. Controls inside the content are not counted.
  assert.deepEqual(
    [...html.matchAll(/<button id="settings-tab-([a-z]+)"[^>]*tabindex="0"/g)].map(match => match[1]), ["reading"])
})

test("arrow, Home and End keys move to the neighbouring settings section", () => {
  assert.equal(neighborSettingsTab(sections, "general", "ArrowDown"), "reading")
  assert.equal(neighborSettingsTab(sections, "general", "ArrowRight"), "reading")
  assert.equal(neighborSettingsTab(sections, "general", "ArrowUp"), "youtube")
  assert.equal(neighborSettingsTab(sections, "youtube", "ArrowLeft"), "asr")
  assert.equal(neighborSettingsTab(sections, "asr", "Home"), "general")
  assert.equal(neighborSettingsTab(sections, "asr", "End"), "youtube")
  assert.equal(neighborSettingsTab(sections, "asr", "Tab"), undefined)
  assert.equal(neighborSettingsTab(sections, "asr", "ArrowRightx"), undefined)
  assert.equal(neighborSettingsTab(sections, "missing", "ArrowDown"), undefined)
})

test("settings sections live in a sidebar ahead of the content form", () => {
  const html = renderSettings("general")
  const sidebarAt = html.indexOf('<div class="settings-sidebar">')
  const formAt = html.indexOf('<form class="settings-form"')
  assert.ok(sidebarAt >= 0 && sidebarAt < formAt, "the sidebar has to come before the content form")
  assert.deepEqual(
    [...html.slice(sidebarAt, formAt).matchAll(/id="settings-tab-([a-z]+)"/g)].map(match => match[1]), sections)
})

test("a section that is not selected takes no space in the content", () => {
  // 通用 sets `display: grid`, which would override the browser's own `[hidden]` rule. This is
  // the one rule that keeps it out of every other section's scroll range.
  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  assert.match(css, /\.settings-form \[role="tabpanel"\]\[hidden\]\s*\{\s*display:\s*none/)
})
