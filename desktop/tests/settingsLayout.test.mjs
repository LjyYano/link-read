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
import { catalogs } from "../src/locales/index.ts"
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

test("both reading preview paragraphs use the reader line height and paragraph spacing", () => {
  const preview = renderSettings("reading")
  const paragraphs = [...preview.matchAll(/<p class="reading-preview-sample"[^>]*>/g)]
  const reader = readFileSync(new URL("../../src/linkread_desktop/renderers/reader.html", import.meta.url), "utf8")
  const standardHeight = reader.match(/data-reading-spacing=standard\][^{}]*\{line-height:([\d.]+)/)?.[1]
  assert.equal(standardHeight, "1.8")
  assert.equal(paragraphs.length, 2)
  for (const [paragraph] of paragraphs) assert.match(paragraph, /(?:;|")line-height:1\.8(?:;|")/)
  assert.match(preview, /class="reading-preview-inner" lang="zh-CN"/)
  for (const [lineSpacing, gap] of Object.entries({ compact: "0.72em", standard: "0.88em", relaxed: "1.12em" })) {
    const html = renderToStaticMarkup(createElement(Settings, { ...base, target: "reading", reading: { ...base.reading, lineSpacing } }))
    assert.ok(html.includes(`--preview-para-gap:${gap}`), lineSpacing)
  }
  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  assert.match(css, /@media \(min-width: 561px\)[\s\S]*?\.reading-preview-sample\s*\{[^}]*text-align: justify;[^}]*hyphens: auto;/)
})

test("the preview and the standalone reader share the system font stacks", () => {
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8")
  const reader = readFileSync(new URL("../../src/linkread_desktop/renderers/reader.html", import.meta.url), "utf8")
  const stack = (css, name) => css.match(new RegExp(`--${name}:\\s*([^;}]+)`))?.[1].trim()
  assert.equal(stack(styles, "font-sans"), stack(reader, "font"))
  assert.equal(stack(styles, "font-serif"), stack(reader, "font-serif"))
  assert.match(stack(reader, "font-serif"), /^ui-serif,.*Georgia,.*"Songti SC"/)
  const preview = renderToStaticMarkup(createElement(Settings, {
    ...base, target: "reading", reading: { ...base.reading, fontFamily: "serif" },
  }))
  assert.match(preview, /class="reading-preview-inner"[^>]*style="font-family:var\(--font-serif\);/)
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

test("the AI section lists every tool as a tab and identifies the initial default", () => {
  const html = renderSettings("ai")
  const group = html.match(/<div class="ai-tool-list"[^>]*>/)?.[0]
  assert.ok(group)
  assert.match(group, /role="tablist"/)
  assert.match(group, /aria-orientation="vertical"/)
  assert.match(group, /aria-label="AI 工具"/)
  const rows = [...html.matchAll(/<button id="ai-tool-([a-z-]+)"([^>]*)>/g)]
  assert.deepEqual(rows.map(match => match[1]), ["codex", "claude", "api", "copilot", "antigravity"])
  assert.deepEqual(rows.filter(match => /aria-selected="true"/.test(match[2])).map(match => match[1]), ["codex"])
  assert.deepEqual(rows.filter(match => /tabindex="0"/.test(match[2])).map(match => match[1]), ["codex"])
  assert.deepEqual(rows.filter(match => /is-default/.test(match[2])).map(match => match[1]), ["codex"])
  assert.match(html, /class="ai-tool-default-badge">默认</)
  assert.match(html, /class="ai-tool-default-status">.*?默认提供方</)
  assert.match(html, /id="ai-tool-panel-codex" role="tabpanel" aria-labelledby="ai-tool-codex"/)
  assert.match(html, /id="codex-model"/)
  assert.match(html, /id="codex-path"/)
  assert.doesNotMatch(html, /id="claude-path"/)
  assert.doesNotMatch(html, /id="api-token"/)
  assert.doesNotMatch(html, /class="settings-provider"/)
})

test("selecting another tool shows its fields instead", () => {
  const claude = renderToStaticMarkup(createElement(Settings, { ...base,
    preferences: { ...base.preferences, provider: "claude" } }))
  assert.match(claude, /<button id="ai-tool-claude"[^>]*aria-selected="true"/)
  assert.match(claude, /id="claude-path"/)
  assert.doesNotMatch(claude, /id="codex-path"/)
  const api = renderToStaticMarkup(createElement(Settings, { ...base, preferences: { ...base.preferences, provider: "api" } }))
  assert.match(api, /<button id="ai-tool-api"[^>]*aria-selected="true"/)
  assert.match(api, /id="api-token"/)
  assert.doesNotMatch(api, /id="codex-model"/)
  const antigravity = renderToStaticMarkup(createElement(Settings, { ...base,
    preferences: { ...base.preferences, provider: "antigravity" } }))
  assert.match(antigravity, /id="antigravity-path"/)
  assert.match(antigravity, /id="antigravity-note"[^>]*>将使用本机 Antigravity 的登录状态。<br\/>Antigravity 会把每次对话留在它的历史记录里/)
  assert.doesNotMatch(antigravity, /id="codex-path"/)
})

test("the tool list sits before the detail inside the AI card and stays put while the content scrolls", () => {
  const html = renderSettings("ai")
  assert.notEqual(html.indexOf('class="ai-split"'), -1)
  assert.ok(html.indexOf('class="ai-split"') < html.indexOf('class="ai-tool-detail"'))
  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  assert.match(css, /\.ai-split\s*\{[^}]*grid-template-columns:\s*216px minmax\(0, 1fr\)/)
  assert.match(css, /\.ai-tool-list\s*\{[^}]*position:\s*sticky/)
  assert.doesNotMatch(css, /\.settings-provider\b/)
})

test("the tool list turns into wrapping labels in narrow windows and the AI card intro is catalogued in English", () => {
  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  const narrow = css.slice(css.indexOf("@media (max-width: 916px)"))
  assert.match(narrow.slice(0, narrow.indexOf("@media (max-width: 776px)")),
    /\.ai-tool-list\s*\{[^}]*position:\s*static[^}]*repeat\(auto-fill, minmax\(min\(190px, 100%\), 1fr\)\)/)
  for (const text of [
    "本机工具（Codex、Claude Code 等）使用本机已安装并登录的程序，留空程序路径会自动查找。自定义 API 使用 OpenAI 兼容接口：地址填 API 根地址，模型填服务商提供的模型 ID，本机 localhost/127.0.0.1 服务可留空密钥。绿点只表示找到程序或配置齐全，不代表已登录。密钥保存在本机私有文件中。",
  ]) {
    const entry = Object.entries(catalogs["zh-CN"].messages).find(([, zh]) => zh === text)
    assert.ok(entry, text)
    assert.doesNotMatch(entry[0], /\p{Script=Han}/u)
  }
})
