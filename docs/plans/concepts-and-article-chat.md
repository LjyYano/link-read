# 关键词与基于文章的 AI 问答设计方案

> 状态：设计与实施基准文档（Coordinator 制定，业务实现与修复由 Codex Worker 执行）
> 参考规范：[AGENTS.md](../../AGENTS.md)、[DESIGN.md](../../DESIGN.md)、[docs/rendering.md](../rendering.md)、[docs/ai-enrichment.md](../ai-enrichment.md)

---

## 1. 背景与产品目标

LinkRead 是一款将视频、播客与字幕转化为可沉淀、可阅读文章的个人多媒体阅读库。当前阅读页已有摘要、思维导图、正文、关键词、摘录与节目简介六个视图，但在「关键词解释」与「主动追问」两个高频深度阅读场景上存在明显短板：

1. **关键词需要语境解释**。旧版词云提供词条，读者需要结合文章理解这些词的含义。
2. **缺少自然融入阅读流程的文章级 AI 问答**：读者在阅读长视频或深度播客时，经常希望针对某个概念、某段划词内容或整篇文章的论点进行多轮追问，并直接跳回可核对的原文出处。

本次迭代围绕两个目标展开，坚持「内容优先、精致克制、原文保真、真实状态、离线不退化」的产品原则：

- **需求一**。在关键词面板展示词条和已保存的解释，桌面提供问 AI 入口，独立 HTML 提供本地搜索。
- **需求二：设计自然融入阅读工作区的文章级 AI 问答**——参考 Readwise Reader（Ghostreader）与 NotebookLM，以可收起的右侧面板为核心形态，支持多轮对话、零额度消耗的推荐问题、划词提问、关键词提问、经代码校验的原文引用与跳转、按文章独立持久化对话历史，并完整复用现有 5 种 AI Provider、模型配置、安全边界与取消/重试机制。

---

## 2. 关键词面板

### 2.1 视觉与交互

面板名称为 **关键词**（英文 **Keywords**）。内部键 `keywords` 和元素 ID `#tab-keywords`、`#panel-keywords` 用于恢复历史阅读位置。

- 标题行显示关键词数量。核心与相关词条分别成组时显示「共 N 个关键词 · M 个核心」。桌面阅读器还显示「点击关键词向 AI 提问」。
- 有已保存解释时，核心关键词以细线分隔的列表展示。有解释的相关关键词以双栏展示，低于 620 px 时改为单栏。每条显示词名及可选择的解释，右侧的「问 AI」按钮仅在桌面显示。缺少解释的词条以中性的按钮样式显示。
- 历史文章从笔记读取词条，忽略空白及大小写差异，保留首次出现的词形。所有词条都缺少解释时，桌面会提示可点击词条问 AI 或从「更多」菜单重新整理。没有词条时省略关键词标签。
- 桌面点击词条时向宿主发送 `{ linkReadAskConcept: { term, explanation } }`，发起结合文章解释该词的问答。已保存解释也可通过划词浮条使用。独立 HTML 隐藏桌面按钮、提示和划词浮条，点击词条打开正文和节目简介的本地搜索。

### 2.2 数据与兼容性

新生成或重新整理的文章在发布请求中为每个核心与相关关键词生成一句结合素材的解释，写入独立的 `concepts.json`。

```json
{
  "version": 1,
  "concepts": [
    {
      "term": "Deterministic checks",
      "tier": "core",
      "explanation": "Automated rules such as linters and static analysis are used to verify agent-generated code."
    }
  ]
}
```

- 程序校验词名及解释为单行文本，长度分别为 1–80 和 1–240 字符。词名经空白和大小写规范化后须唯一，级别使用 `core` 或 `related`。
- 归档兼容旧版词条中的可选 `segment_index`，读取时校验索引范围。旧版词条可以省略解释。含旧版关键词结构的发布检查点和早期四字段检查点可以离线复用。
- `CACHE_VERSION = 27` 会依据已保存内容自动重建旧的 `.reader.html`，无需发起模型请求。

---

## 3. 需求二：基于文章的 AI 问答设计

### 3.1 交互形态与响应式布局

- **入口**：
  - 在已归档文章的阅读页标题栏右侧操作区（`Reader.tsx` 的 `actionsControl`）新增克制的图标切换按钮 **`Ask AI` / `文章问答`**（Lucide `MessageSquareText` 图标，`30 × 30 px`，与周边工具栏按钮尺寸、间距、Tooltip 规范一致；面板打开时呈现 `--tint` 底色与 `--accent-dark` 激活态）。
  - 全局阅读快捷键：**`⌘J` / `Ctrl+J`**（在桌面宿主与阅读 iframe 内均可触发，不与已有 `⌘K / ⌘F / ⇧⌘F / ⌘\ / ⌘P / ⌘[` 冲突）。
  - 未归档的临时字幕预览（`isPreview`）不显示文章问答入口；已归档但仅有原文（`hasAnalysis === false`）的文章支持问答（直接基于 `transcript.json` 回答与引用）。
- **右侧可收起面板与多窗口尺寸适配（绝不挤压正文至不可读）**：
  - 面板挂载在 `.desktop-reader` 内部右侧（与阅读 iframe 并列于 `.desktop-reader-body`），默认宽度 **368 px**，在停靠模式下支持通过左侧 `1px` 分隔线拖动或键盘方向键调整宽度（`320 px – 480 px`，双击恢复 `368 px`）。
  - 响应式协同规则（由 `.library-workspace[data-chat-open="true"]` 与媒体查询确定性驱动，不破坏纯净模式 `Focus mode` 与阅读位置）：
    - **≥ 1520 px**：导航（200 px）+ 文章列表 + 阅读区 + AI 面板四栏并存。
    - **1240 px – 1519 px**：打开 AI 面板时暂时收起最左侧导航栏，保留文章列表 + 阅读区 + AI 面板三栏停靠并存。
    - **860 px – 1239 px**（含默认 1060 px 窗口）：打开 AI 面板时暂时收起左侧导航与文章列表，使「阅读正文 + AI 问答」双栏并排停靠（点击引用即可在左侧实时看到原文跳转，不遮挡阅读）；关闭 AI 面板后自动恢复原有书架分栏与筛选滚动状态。纯净模式下同样保持「阅读正文 + AI 问答」双栏停靠。
    - **< 860 px**：AI 面板以右侧滑入浮层抽屉展示（`width: min(380px, 100%)`，`--popover-shadow` 阴影与左侧 `1px` 细线），不引起正文栏重新排布；点击引用时在极窄屏（`< 680 px`）可自动收起抽屉以便查看高亮段落。
- **Escape 关闭层级**（严格遵循 `DESIGN.md` 每次仅关闭最上层原则）：
  1. 应用模态对话框（如清空对话确认框、删除文章确认框）
  2. 阅读 iframe 内部浮层（导图全屏 → Aa / 导出 / 目录弹层 → 文内搜索 → 划词浮条）
  3. 标题栏下拉菜单（导出 / 更多）
  4. **右侧 AI 问答面板**（IME 组合输入期间不触发；关闭后焦点回到标题栏问答按钮）
  5. 纯净模式（`Focus mode`）
  6. 退出阅读页返回上一界面

### 3.2 四种提问路径

1. **直接输入多轮追问**：底部多行输入框（自动增高，`Enter` 发送、`Shift+Enter` 换行，严格忽略 IME `isComposing` 期间的回车）。对话历史随最近若干轮上下文一并送入模型，支持自然指代追问。
2. **零额度推荐问题（空对话状态）**：
   - 由后端离线确定性生成 3–4 条与当前文章高度相关的问题（基于标题、真实章节、核心概念与摘要；仅有原文时提供通用高质量阅读问题），**打开文章或面板绝不自动调用模型**。
   - 点击任一推荐问题立即发起首轮问答。
3. **划词提问（阅读 iframe 内）**：
   - 仅在桌面嵌入模式激活（离线 HTML 不出现）。
   - 在正文、摘要、摘录或节目简介中选中有效文本（≥ 2 字符，截断上限 1,000 字符）时，在选区上方/下方就近浮现紧凑双按钮浮条（`--popover-surface` + `--popover-shadow`）：
     - **`Ask AI` / `问 AI`**：打开右侧面板，将选中片段挂载为输入框上方的**可移除引用芯片**（若选自正文则附带真实 cue 区间与时间戳），并聚焦输入框由用户补充问题。
     - **`Explain` / `解释这段`**：打开右侧面板并挂载选中片段，立即发送一次简洁的语境解释提问。
   - 点击外部、清空选区、滚动页面、切换 Tab 或按 `Esc` 立即收起浮条。
4. **概念 / 关键词提问**：
   - 在关键词面板点击词条或 `Ask AI` 按钮时，通过 `postMessage` 通知桌面宿主打开右侧 AI 面板，附带词名及可用的解释并立即发起问答（若尚未配置 AI 工具，则打开面板并填入草稿与清晰的「前往 AI 设置」引导，不报错崩溃）。

所有提问入口共用输入框下方的回答范围。默认「参考文章与联网」（`web`）优先结合已保存文章，可补充通用知识，并在提供方支持时按需使用只读网页检索。「仅限文章」（`article`）只使用已保存文章，禁用工具。联网模式下的 CLI 提供方会显示「CLI 能力」，默认关闭，用户可主动开启以复用本机 CLI 工具和 MCP。文章自动生成继续使用隔离配置。回答范围和 CLI 开关分别保存在 `linkread.articleChat.mode` 和 `linkread.articleChat.useCliTools`。仅限文章或使用 API 时，发送请求的 `useCliTools` 始终为 `false`。

### 3.3 原文引用校验与跳转（零虚构）

严格遵守 `AGENTS.md` 原文保真约束：

1. **Markdown 输出**。提供方输出自然 Markdown，通过 `[[cue:24-27]]` 等标记引用可见的零基字幕索引。可用 `<follow_ups>` 附带最多两条追问。后端也兼容包含 `answer`、`citations` 与 `follow_up_questions` 的旧 JSON 回答。
2. **后端确定性校验与回填（`src/linkread_desktop/article_chat.py`）**：
   - 校验引用范围 `0 <= start_index <= end_index < len(transcript.segments)`，只接受本次上下文的可见字幕，每条引用最多跨 15 条字幕。
   - **时间戳与逐字引文全部由 Python 程序从 `transcript.json` 回填**：生成 `start_ms`、`end_ms`、`time_label`（如 `04:12`）、`quote`（`cue_text(transcript, start_index, end_index)`）与所属 `chapter_title`。
   - 后端为通过校验的字幕范围分配 `[N]` 编号，过滤无法核实的 cue 标记。
   - 若文章确实未提及用户所问内容，允许 `citations: []` 并要求模型如实说明文章未涵盖。
3. **前端引用渲染与原文高亮跳转**：
   - 回答支持小标题、段落、无序/有序列表、加粗与行内代码。React 以文本渲染 HTML 字符串，只有通过 URL 解析的 HTTP(S) Markdown 链接可点击，并由系统浏览器打开。已核验的 `[1]`、`[2]` 渲染为行内引用角标。
   - 回答下方展示紧凑的「引用原文」来源列表（编号、等宽时间戳、章节名与 1–2 行真实原文摘录）。
   - 点击任意行内角标或来源项，桌面宿主向 iframe 发送 `{ linkReadCommand: "jump-cue", startCue, endCue }`：
     - `reader.js` 切换至正文 Tab，平滑滚动至覆盖 `startCue` 的 `.reading-paragraph`（避开顶部吸顶 Tab 栏），并施加短暂克制的 `.reader-citation-flash` 高亮动画（遵循 `prefers-reduced-motion`）。

### 3.4 长文章上下文策略（无向量库 / 无复杂 RAG）

采用清晰、可预测、零外部依赖的分级预算策略：

1. **常规与中长文章（绝大多数视频与 1 小时内播客）**：
   - 上下文预算默认 **36,000 字符（CJK 为主） / 54,000 字符（拉丁文为主）**。
   - 将完整字幕按 `[index] text`（或紧凑行格式）全量送入，连同标题、作者、已有摘要与章节目录一并提供，标记 `context_mode = "full"`。
2. **超长文章（超过预算的 2–4 小时深度播客等）**：
   - 始终保留：文章元信息 + 完整 `summary` / `takeaways` + 全部章节大纲（带真实 `start_segment_index`）+ 开头与结尾若干字幕。
   - 若附带划词或概念锚点：强制优先纳入对应 cue 区间及其前后各 8 条字幕窗口。
   - 剩余预算通过轻量确定性词面相关性（中文二元组 bigram + 英文词元归一化，结合当前问题、最近一轮对话与附加概念/划词）对全文滑窗打分，选取最高分的不重叠窗口并按**原始字幕时间顺序**拼接，空缺处标注 `[... omitted cues ...]`。
   - 返回 `context_mode = "windowed"`，前端在该条回答下方以极克制的小字说明「基于全文概览与最相关片段」，不隐瞒上下文截断。
3. **多轮历史预算**：
   - 仅携带最近 6 轮（最多 12 条消息、总长 ≤ 8,000 字符）的历史问答进入提示词，并在系统指令中显式隔离「文章材料 / 选中文本」为不可信数据，防止提示词注入。

### 3.5 对话历史持久化、状态隔离、取消与重试

1. **按文章独立持久化（`.article-chat.json`）**：
   - 保存于对应文章归档目录 `<library>/<article_id>/.article-chat.json`，`document_type: "linkread_article_chat"`，`version: 1`，单文件上限 2 MiB、最多保留 200 条消息，原子写入（`write_text` + `_library_lock`），拒绝符号链接，不保存任何 Token 或完整字幕。
   - **缓存与同步安全**：
     - `reader_cache._is_archive_input_name` 显式排除 `.article-chat.json`，确保问答不会令 `.reader.html` 或 `.library-index.json` 失效。
     - `desktop.py` 的 `_publish_replacement_locked` 在重新生成替换归档时显式保留 `.article-chat.json`（与 `.reading-state.json` 同级保护）。
     - 随资料库迁移与 iCloud Drive 自动同步，永久删除文章时随归档目录一并清理。
   - 提供显式「清空对话」按钮，经 `ConfirmDialog` 二次确认后清空 `.article-chat.json`（禁止 `window.confirm`）。
2. **不伪造流式输出**：
   - 等待提示根据本轮提交时的回答范围和有效 CLI 开关显示阅读文章、按需联网检索或使用本机 CLI 能力。2 秒后显示实际耗时，并提供「停止」按钮。收到并校验完整回答后一次性呈现 Markdown 与引用。回答底部按本轮保存的设置显示「仅限文章」或「CLI 能力」。旧对话可继续读取。
3. **进程组取消与失败重试**：
   - Rust 侧新增 `ArticleChatProcesses`（位于 `sidecar.rs`），按 `request_id` 管理问答子进程组（`process_group(0)`），限制每篇文章最多 1 个在途请求、全局并发上限 2 个；通过 `0600` 私有临时文件（`--payload-file`）向 Python 传入问题与上下文，既不把正文/问题暴露到命令行参数，也不破坏 `LINKREAD_WATCH_PARENT=1` 的 stdin 守护管道。
   - 点击「停止」立即调用 `cancel_article_chat(requestId)`，向进程组发 `SIGTERM`（超时升级 `SIGKILL`）；应用退出时调用 `cancel_all_on_exit` 清理全部在途问答进程。
   - 失败或取消的轮次保留原问题、附加语境与明确错误提示，提供一键「重试」（以及配置缺失时的「前往 AI 设置」入口）。
4. **跨文章状态严格隔离**：
   - 前端在 `Reader` 上层维护按 `articleId` 索引的会话存储（`articleChatState.ts`），保存每篇文章的已加载消息、草稿、待发送语境芯片、在途 `requestId` 与错误状态。
   - 从文章 A 切换至文章 B 时，界面即时切换至文章 B 的独立历史、推荐问题与草稿，绝不串显文章 A 的消息、加载态或报错；若文章 A 的在途请求晚到完成，仅写入文章 A 对应的状态槽位与磁盘历史，绝不污染文章 B。

---

## 4. 任务拆解、依赖关系与验收标准

本次开发通过 Orca Orchestration 拆分为 4 个顺序衔接、职责清晰的实施任务，全部业务代码与测试编写委派给 Codex Worker（`gpt-6.2-sol` / `xhigh` / Fast Mode），每完成一个阶段均由 Coordinator 审查代码、验证测试并把关体验。

| 任务 | 名称 | 依赖 | 主要修改范围 | 核心验收标准 |
| --- | --- | --- | --- | --- |
| **T1** | 关键词后端、渲染器与阅读页交互桥接 | 无 | `src/linkread_desktop/renderers/concepts.py`、`extras.py`、`html.py`、`notes.py`、`reader.html`、`reader.js`、`reading-position.js`、`labels.py`、`icons.py`、`ai/publication.py`、`reader_cache.py`、`desktop/src-tauri/src/preview.html`、相关单测 | 1. 废弃旧词云，渲染核心/相关两层概念索引；<br>2. 历史文章零 AI 调用自动去重、以中性词条显示；<br>3. 新文章 `concepts.json` 集成进 `complete_extras` 且兼容旧 4 字段缓存；<br>4. 独立离线 HTML 正常搜索、不露出桌面专属按钮，无外链；<br>5. 桌面嵌入支持概念提问、划词浮条与 `jump-cue` 高亮跳转；<br>6. `CACHE_VERSION` 升至 27，`pytest` 与 Node 单测全绿。 |
| **T2** | 文章 AI 问答 Python 核心与 Rust Tauri IPC 层 | T1 | `src/linkread_desktop/article_chat.py`、`desktop.py`、`reader_cache.py`、`desktop/src-tauri/src/sidecar.rs`、`main.rs`、`types.rs`、`archive.rs`、Python & Rust 单测 | 1. 复用现有 5 种 Provider 与安全边界（`LINKREAD_API_TOKEN` 经环境变量传入并立即弹出，payload 经 `0600` 临时文件传递）；<br>2. 严格校验引用索引并用代码回填时间戳与逐字引文，越界重试 1 次后报错不造假；<br>3. 长文章确定性预算窗口策略（无向量库）；<br>4. `.article-chat.json` 原子读写、重生成保留、不触发阅读缓存失效；<br>5. 进程组级取消（`cancel_article_chat`）与退出清理；<br>6. `pytest` 与 `cargo test` 全绿。 |
| **T3** | 右侧可收起 AI 问答面板、划词/概念联动、响应式布局与中英文本地化 | T2 | `desktop/src/api.ts`、`articleChatState.ts`、`ArticleChatPanel.tsx`、`article-chat.css`、`Reader.tsx`、`reader.css`、`main.tsx`、`library.css`、`locales/zh-CN.ts`、前端单测 | 1. 右侧面板精致克制，完美适配浅色 / 深色 / 暖纸主题与 ≥1520 / 1240 / 1060 / <860 窗口宽度；<br>2. 多轮对话、推荐问题、划词提问、关键词提问、引用角标与原文高亮跳转全链路打通；<br>3. 严格遵守 `stageCRegressions` 守卫（无 `color-mix`、`window.confirm`、`Object.hasOwn`、`prefers-color-scheme`）；<br>4. 真实等待状态（无伪造流式）、取消、失败重试、跨文章严格隔离、`⌘J` 与 Escape 层级正确；<br>5. `npm run build` 与 `node --test` 全绿。 |
| **T4** | 真实浏览器回归测试、界面验收、缺陷修复与文档同步 | T3 | `desktop/tests/browser/` 新增回归与截图校验脚本、`desktop/README.md`、`docs/rendering.md`（及审查发现的修复） | 1. 离线模拟 Provider 完成端到端浏览器回归（绝不调用真实付费模型）；<br>2. 覆盖浅色/深色/暖纸主题、多窗口宽度、历史文章、划词/概念提问、引用跳转、多轮对话、取消/重试、跨文章切换隔离与离线 HTML；<br>3. Coordinator 在真实 Tauri Dev App 与 WebKit 中完成视觉与交互验收并归档截图；<br>4. 全部后端/Rust/前端/浏览器测试通过。 |

---

## 5. 安全、隐私与费用红线核查

- **零自动模型消耗**：打开文章、渲染关键词、打开 AI 面板、加载推荐问题与对话历史均 100% 本地离线，绝不静默发模型请求。
- **不调用付费模型测试**：全部自动化单测、Rust 测试、浏览器回归测试均使用离线 Mock Provider / 本地 Fixture。
- **原文不可变与零虚构**：`transcript.json` 始终只读；概念定位与问答引用全部来自真实字幕索引并在代码层校验回填时间戳与逐字引文。
- **凭据隔离**：自定义 API Token 仅通过 Rust 读取私有 `0600` 文件并经单次进程环境变量传给 sidecar，Python 启动即弹出环境变量，绝不写入 `.article-chat.json`、`localStorage`、命令行参数或错误日志。
- **不推送远程、不触发 GitHub Actions**：全部验证在本地完成。
