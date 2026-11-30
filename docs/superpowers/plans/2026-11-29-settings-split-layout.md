# 设置页左右分栏 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 设置页改成左侧分类侧栏加右侧内容区，右侧一次只显示选中的分类并独立滚动。

**Architecture:** `Settings.tsx` 里的分类按钮从顶部分段控件移进固定的 `.settings-sidebar`，内容表单成为独立的滚动容器；5 个 `role="tabpanel"` 仍然全部挂载，只有选中的没有 `hidden`。方向键的邻居计算抽成 `settingsState.ts` 里的纯函数。离线测试用 Vite 的 SSR 加载器渲染真实的 `Settings.tsx`，不引入新依赖。

**Tech Stack:** React 19、TypeScript、CSS（视口媒体查询）、node:test + Vite `ssrLoadModule`；真实页面验证用无头 Chrome（本机 Playwright，脚本放在会话草稿目录，不进仓库）。

**Spec:** `docs/superpowers/specs/2026-11-29-settings-split-layout-design.md`

## Global Constraints

- 右侧一次只显示选中的一个分类；其他分类的 `role="tabpanel"` 带 `hidden`，且 CSS 保持 `display: none`。
- 侧栏宽 216px；内容区最宽 800px，内边距 `24px 28px 36px`。
- 窄屏断点按窗口宽度：916px（原 700px）、776px（原 560px）。不用容器查询（最低 macOS 12.0）。
- 元素 id 不变：`settings-tab-<id>`、`settings-panel-<id>`、`settings-heading` 和各字段 id。`SettingsTabId` 的五个值和顺序不变：`general`、`reading`、`ai`、`asr`、`youtube`。
- 未保存小圆点只出现在 `ai`、`asr`、`youtube` 三个条目上，含义和颜色不变。
- 标题栏、右侧卡片与控件的样式、保存与自动保存逻辑、跳转和校验逻辑都不改。
- 只改前端：不涉及 Rust、Python、持久化数据和 `reader_cache.CACHE_VERSION`。
- 本计划没有提交步骤：改动保持未提交，等用户要求时再提交（提交信息带 `[skip ci]`）。不触发 GitHub Actions。
- 命令（`desktop/` 目录下）：`npm run build && node --test tests/*.test.mjs`。

## Review Focus

规格隐含、但没有单元测试覆盖、最可能影响使用者的五种情况。每一条都钉在 Task 3 的浏览器检查里。

1. **最小窗口 720×580** → 侧栏文字不截断，内容区没有横向滚动。
2. **英文界面**（`Speech recognition`、`YouTube cookies`）→ 216px 侧栏里不截断。
3. **从首页点「配置 AI 工具」跳进设置** → 右侧回到顶部后目标字段可见并获得焦点。
4. **在「AI 生成」点保存，但出错字段在「语音转写」**（已启用、未填密钥）→ 跳到「语音转写」，字段可见。
5. **问号说明、密钥更多菜单、模型选择列表** → 靠近内容区边缘时不被裁切。

---

### Task 1: 垂直分类列表的方向键，以及「只显示选中分类」的回归测试

**Files:**
- Modify: `desktop/src/settingsState.ts`（文件末尾）
- Modify: `desktop/src/Settings.tsx:506-517`
- Create: `desktop/tests/settingsLayout.test.mjs`

**Interfaces:**
- Produces: `settingsState.ts` 新增导出 `neighborSettingsTab(order: ReadonlyArray<SettingsTabId>, current: SettingsTabId, key: string): SettingsTabId | undefined`。`ArrowDown` / `ArrowRight` 取下一位，`ArrowUp` / `ArrowLeft` 取上一位，首尾循环；`Home` 取第一位，`End` 取最后一位；其他按键或 `current` 不在 `order` 里时返回 `undefined`。
- Produces: 测试文件里的 `renderSettings(target): Promise<string>`，返回真实 `Settings.tsx` 的静态渲染 HTML，Task 2 继续用。

- [ ] **Step 1: 写失败的测试 `tests/settingsLayout.test.mjs`**

启动方式照 `tests/moduleResolution.test.mjs` 最后一条测试：`mkdtempSync` 建 `cacheDir`，`createLogger("silent")`，`createServer` 后 `server.listen()`；这里 `optimizeDeps.entries` 设为空数组。文件级 `before` 启动，`after` 关闭并删除缓存。`ssrLoadModule("/src/language.ts")` 后 `setLocale("zh-CN")`，`ssrLoadModule("/src/Settings.tsx")` 取 `Settings`，再用 `renderToStaticMarkup(createElement(Settings, props))` 渲染。`defaultAsr` 来自 `../src/asrSettings.ts`，`defaultReadingPreferences` 来自 `../src/readingPreferences.ts`。

```js
const noop = () => {}
const base = {
  preferences: { provider: "codex", paths: { codex: "", claude: "" }, api: { baseUrl: "", model: "" }, asr: { ...defaultAsr } },
  onSave: noop, onBack: noop, onTokenChanged: noop, settingsGate: {}, settingsRecovery: false, leaveGuard: { current: null },
  language: { interfaceLanguage: "zh-CN", pageLanguage: "original" }, onLanguageChange: noop, languageError: "",
  theme: "system", onThemeChange: noop, resolvedAppTheme: "light",
  reading: defaultReadingPreferences(), onReadingChange: noop, unifiedHeader: true,
}
const renderSettings = target => renderToStaticMarkup(createElement(Settings, { ...base, target }))
```

```js
const sections = ["general", "reading", "ai", "asr", "youtube"]
const visibleSections = html => [...html.matchAll(/<div id="(settings-panel-[a-z]+)"([^>]*)>/g)]
  .filter(match => !/\bhidden=""/.test(match[2])).map(match => match[1])

test("only the selected settings section is shown", async () => {
  for (const target of sections) {
    assert.deepEqual(visibleSections(await renderSettings(target)), [`settings-panel-${target}`])
  }
})

test("settings sections form a vertical list", async () => {
  const html = await renderSettings("reading")
  const tablist = html.match(/<div class="settings-tabs"[^>]*>/)?.[0]
  assert.match(tablist, /role="tablist"/)
  assert.match(tablist, /aria-orientation="vertical"/)
  assert.deepEqual([...html.matchAll(/id="settings-tab-([a-z]+)"/g)].map(match => match[1]), sections)
  assert.match(html, /<button id="settings-tab-reading"[^>]*aria-selected="true"[^>]*tabindex="0"/)
})

test("neighbor settings tab follows arrow, Home and End keys", () => {
  assert.equal(neighborSettingsTab(sections, "general", "ArrowDown"), "reading")
  assert.equal(neighborSettingsTab(sections, "general", "ArrowRight"), "reading")
  assert.equal(neighborSettingsTab(sections, "general", "ArrowUp"), "youtube")
  assert.equal(neighborSettingsTab(sections, "youtube", "ArrowLeft"), "asr")
  assert.equal(neighborSettingsTab(sections, "asr", "Home"), "general")
  assert.equal(neighborSettingsTab(sections, "asr", "End"), "youtube")
  assert.equal(neighborSettingsTab(sections, "asr", "Tab"), undefined)
  assert.equal(neighborSettingsTab(sections, "missing", "ArrowDown"), undefined)
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `cd desktop && node --test tests/settingsLayout.test.mjs`
Expected: FAIL，原因是 `neighborSettingsTab` 没有导出，以及分类列表没有 `aria-orientation="vertical"`。「只显示选中分类」那条应当已经通过，它钉住的是用户明确要求的现有行为。

- [ ] **Step 3: 在 `settingsState.ts` 实现 `neighborSettingsTab`**

- [ ] **Step 4: 在 `Settings.tsx` 接上**

分类列表加 `aria-orientation="vertical"`。`onKeyDown` 改为：`const nextTab = neighborSettingsTab(tabs.map(item => item.id), activeTab, event.key)`；没有结果就原样返回，有结果才 `preventDefault()`、`selectTab(nextTab)` 并聚焦 `settings-tab-${nextTab}`。

- [ ] **Step 5: 运行，确认通过**

Run: `cd desktop && node --test tests/settingsLayout.test.mjs`
Expected: PASS，3 条测试。

---

### Task 2: 侧栏与内容区的分栏布局

**Files:**
- Modify: `desktop/src/Settings.tsx:101-164`（ref 与滚动回顶）、`desktop/src/Settings.tsx:495-541`（标记）
- Modify: `desktop/src/settings.css:1-59`、`desktop/src/settings.css:687-721`
- Modify: `desktop/tests/settingsLayout.test.mjs`
- Modify: `desktop/README.md:62`

**Interfaces:**
- Produces（类名）: `.settings-sidebar` 包住现有的 `.settings-tabs`；`.settings-tab-icon` 是带 `data-tab="<id>"` 的彩色图标块；`.settings-tab-label` 是可截断的文字。
- Produces（变量，定义在 `.settings-page`）: `--settings-sidebar-width: 216px`、`--settings-content-max: 800px`、`--settings-sidebar-bg`（浅色 `#ececee`，深色 `#26262a`）。悬停和选中直接用现有的 `--hover`、`--active`。

- [ ] **Step 1: 加失败的测试**

```js
const declarations = (css, selector) => {
  const match = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`))
  assert.ok(match, `缺少规则 ${selector}`)
  return match[1]
}

test("settings page splits into a fixed sidebar and scrolling content", async () => {
  const html = await renderSettings("general")
  const sidebarAt = html.indexOf('<div class="settings-sidebar">'), formAt = html.indexOf('<form class="settings-form"')
  assert.ok(sidebarAt >= 0 && sidebarAt < formAt)
  assert.equal((html.slice(sidebarAt, formAt).match(/id="settings-tab-/g) ?? []).length, 5)
  assert.match(html, /class="settings-tab-icon" data-tab="general"/)

  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  assert.match(declarations(css, ".settings-page"), /--settings-sidebar-width:\s*216px/)
  assert.match(declarations(css, ".settings-page"), /grid-template-columns:\s*var\(--settings-sidebar-width\)\s+minmax\(0,\s*1fr\)/)
  assert.match(declarations(css, ".settings-sidebar"), /overflow-y:\s*auto/)
  assert.match(declarations(css, ".settings-form"), /overflow-y:\s*auto/)
  assert.match(declarations(css, ".settings-form > *"), /max-width:\s*var\(--settings-content-max\)/)
  assert.match(declarations(css, ".settings-form [role=\"tabpanel\"][hidden]"), /display:\s*none/)
  assert.match(css, /@media \(max-width: 916px\)/)
  assert.match(css, /@media \(max-width: 776px\)/)
  assert.doesNotMatch(css, /@media \(max-width: (700|560)px\)/)
})
```

- [ ] **Step 2: 运行，确认只有新测试失败**

Run: `cd desktop && node --test tests/settingsLayout.test.mjs`
Expected: FAIL，4 条里只有 `settings page splits into a fixed sidebar and scrolling content` 失败。

- [ ] **Step 3: `Settings.tsx` 的标记与滚动回顶**

- 新增 `settingsForm = useRef<HTMLFormElement>(null)`，挂到 `<form className="settings-form">`。
- 新增一个依赖 `[activeTab]` 的 `useLayoutEffect`，把 `settingsForm.current.scrollTop` 置 0。它必须声明在处理 `pendingTarget` 的那个 `useLayoutEffect`（现第 134 行）之前，这样先回顶、再把目标字段滚进可见范围。
- 分类列表外包一层 `<div className="settings-sidebar">`。每个分类按钮里：图标改为 `<span className="settings-tab-icon" data-tab={tab.id} aria-hidden="true"><Icon size={13} strokeWidth={2.2} /></span>`，文字包进 `<span className="settings-tab-label">`，未保存圆点保持在最后。

- [ ] **Step 4: `settings.css`**

- `.settings-page`: 改为 `height: 100%` 的两列网格 `grid-template-columns: var(--settings-sidebar-width) minmax(0, 1fr)`、`grid-template-rows: auto minmax(0, 1fr)`；去掉原来的宽度上限、外边距、内边距和纵向间距；`[data-theme="dark"]` 下覆盖 `--settings-sidebar-bg`。
- `.settings-sidebar`: 第 1 列、跨两行；`overflow-y: auto`；内边距 `14px 10px`；右侧一条 `var(--line)` 分隔线；背景 `var(--settings-sidebar-bg)`。
- `.settings-heading`: 第 2 列第 1 行（未传 `unifiedHeader` 时的旧表头）。
- `.settings-form`: 第 2 列第 2 行；`overflow-y: auto`；内边距 `24px 28px 36px`；`align-items: start`。`.settings-form > *`: `width: 100%; max-width: var(--settings-content-max)`。
- `.settings-tabs`: 纵向 `grid`，间距 2px；去掉分段控件的外框、底色、内边距和居中。
- `.settings-tab`: 撑满一行，高 34px，左对齐，内边距 `0 10px 0 6px`，图标与文字间距 10px，13px / 500；悬停用 `--hover`，`.is-active` 用 `--active` 加 600，去掉阴影。
- `.settings-tab-icon`: 22×22，圆角 6px，白色图标。底色：`general` `#8e8e93`、`reading` `#c8743c`、`ai` `#6d55b8`、`asr` `#d5578b`、`youtube` `#e0332b`。
- `.settings-tab-label`: 单行，溢出省略。`.settings-tab-dot`: 加 `margin-inline-start: auto`，尺寸和颜色不变。
- 两个窄屏块的断点改为 916px / 776px；原来写在 `.settings-page` 上的内边距规则移到 `.settings-form`；删掉 560px 块里让分类按钮平分宽度的那三条规则。其余窄屏规则原样保留。
- 「减少动态效果」块里继续包含 `.settings-tab`。

- [ ] **Step 5: `desktop/README.md` 第 62 行**

把开头「设置页包含即时自动保存的…，说明收进问号，高级参数默认折叠。」换成：「设置页左右分栏：左侧栏列出即时自动保存的「通用」「阅读」与需要显式保存的「AI 生成」「语音转写」「YouTube 认证」，侧栏固定、不随内容滚动；右侧一次只显示选中的分类并独立滚动，切换分类后回到顶部。说明收进问号，高级参数默认折叠。」同一段里的「并在对应标签页显示未保存小圆点」改为「并在侧栏对应条目显示未保存小圆点」。

- [ ] **Step 6: 运行，确认通过**

Run: `cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功，全部测试 PASS。

---

### Task 3: 真实页面验证

**Files**（都在会话草稿目录 `$ORCA_CHAT_SCRATCH_DIR/settings-split/`，不进仓库）:
- Create: `native.ts`（`@tauri-apps/api/core`、`webview`、`window` 的测试替身，`isTauri` 返回 true）
- Create: `build.mjs`、`site/index.html`
- Create: `check.mjs`、输出到 `out/*.png`

- [ ] **Step 1: 打包真实应用**

照 `desktop/tests/browser/reading-refinements-build.mjs` 和 `reading-refinements-native.ts` 的做法：esbuild 把 `desktop/src/main.tsx` 打成 `site/fixture.js` 和 `site/fixture.css`，三个 Tauri 模块换成 `native.ts`。`invoke` 按 `desktop/src/api.ts` 的返回类型给最小可用数据：`load_api_token` 返回占位密钥 `fixture-token`，`check_tool` 由开关决定是否找到程序，`load_preferences` 取 `api.ts` 里默认偏好。没列到的命令记录下来并返回 `null`，跑完核对没有漏掉的重要调用。

Playwright 用 `~/.npm/_npx/9833c18b2d85bc59/node_modules/playwright`（1.60 alpha）的 `chromium.launch({ channel: "chrome" })`。不要尝试 WebKit：缓存里的 `webkit-2388` 和这个版本不匹配，启动会挂起。所有请求由 `context.route` 从 `site/` 应答，其余一律 abort。

- [ ] **Step 2: 写 `check.mjs`，逐条断言，任何一条失败即非零退出**

点标题栏的设置按钮进入设置页。下文的「内容区」指 `form.settings-form`，「可见矩形」指内容区去掉上下各 12px。

- **独占显示**：在 720×580、转写已启用的状态下，对 5 个分类逐个点侧栏条目，`form.querySelectorAll('[role="tabpanel"]:not([hidden])')` 只有 `#settings-panel-<id>`；把 `form.scrollTop` 滚到底后，`document.elementFromPoint(内容区水平中线, 内容区底边 − 12px)` 仍落在该面板内。内容不足一屏的分类改断言 `form.scrollHeight <= form.clientHeight`；「语音转写」启用后必须真的能滚动（`scrollHeight > clientHeight`），它才是对「滑到底不会看到别的分类」的真正检验。
- **侧栏固定**：上面的滚动前后，`.settings-sidebar` 的 `getBoundingClientRect().top` 不变；`.workspace` 的 `scrollHeight === clientHeight`。
- **无横向滚动**：`form.scrollWidth <= form.clientWidth`；每个 `.settings-tab-label` 的 `scrollWidth <= clientWidth`。
- **回顶**：启用转写后把「语音转写」滚到底，点「通用」，`form.scrollTop === 0`。
- **Review Focus 3**：返回首页，点「配置 AI 工具」（替身让 `check_tool` 找不到程序），`document.activeElement.id === "codex-path"`，且该元素在可见矩形内。
- **Review Focus 4**：启用转写、不填密钥；到「AI 生成」选「自定义 API」，填 `https://api.example.com/v1`、模型和密钥；点「保存设置」。选中条目是 `asr`，`document.activeElement.id === "asr-token"`，且在可见矩形内。
- **Review Focus 5**：依次打开「存储与同步」标题旁的问号、已保存密钥的更多菜单、「AI 生成 → Codex」的模型列表，每个浮层的矩形完全落在内容区矩形内。
- **未保存检查**：在「AI 生成」改一下程序路径，按 Escape，出现标题为「离开设置」的确认框；点取消后仍在设置页，侧栏「AI 生成」行尾有小圆点。
- **Review Focus 1、2**：在 720×580 下跑以上全部断言；英文界面下再跑「无横向滚动」。

- [ ] **Step 3: 截图矩阵并查看**

720×580、1060×640、1440×900 × 浅色、深色 × 5 个分类，外加 720×580 英文界面一张。深色通过「通用 → 界面外观 → 深色」切换，英文通过「通用 → 界面语言」切换。逐张查看 1060×640 浅色的五张、720×580 浅色的「通用」和「AI 生成」、1060×640 深色的「通用」和「阅读」，按截图调整侧栏底色、选中底色和图标块颜色；调整后重跑 Step 2。

- [ ] **Step 4: 全量验证**

Run: `cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功，全部测试 PASS。

- [ ] **Step 5: 请用户在真实应用里确认**

这里只能用 Chrome 验证。请用户运行 `sh desktop/dev.sh`，在 WKWebView 里看一眼分栏、滚动和深色模式。
