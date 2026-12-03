# Key Concepts 概念索引与基于文章的 AI 问答设计方案

> 状态：设计与实施基准文档（Coordinator 制定，业务实现与修复由 Codex Worker 执行）
> 参考规范：[AGENTS.md](../../AGENTS.md)、[DESIGN.md](../../DESIGN.md)、[docs/rendering.md](../rendering.md)、[docs/ai-enrichment.md](../ai-enrichment.md)

---

## 1. 背景与产品目标

LinkRead 是一款将视频、播客与字幕转化为可沉淀、可阅读文章的个人多媒体阅读库。当前阅读页已有摘要、思维导图、正文、关键词、摘录与节目简介六个视图，但在「概念索引」与「主动追问」两个高频深度阅读场景上存在明显短板：

1. **关键词词云可读性与信息价值低**：现有 `#panel-keywords` 采用 6 色螺旋排版词云（`keyword-cloud` + `keyword-layout.js`），色彩杂乱、字号跨度夸张，既没有区分核心概念与次级概念，也没有概念解释和原文位置；并且大量编辑提炼词（如「单一 IP 依赖」「Deterministic checks」）在逐字稿中并不存在精确子串匹配，点击搜索后经常落空。
2. **缺少自然融入阅读流程的文章级 AI 问答**：读者在阅读长视频或深度播客时，经常希望针对某个概念、某段划词内容或整篇文章的论点进行多轮追问，并直接跳回可核对的原文出处。

本次迭代围绕两个目标展开，坚持「内容优先、精致克制、原文保真、真实状态、离线不退化」的产品原则：

- **需求一：废弃词云，升级为 Key Concepts 概念索引**——参考 Folo 与 Readwise Reader，与现有摘要、摘录卡片保持统一的 macOS 静谧编辑排版，区分核心概念与相关概念，支持概念解释、真实原文定位与一键发起 AI 问答，免重新生成兼容全部历史文章，并保持单文件离线 HTML 完整可用。
- **需求二：设计自然融入阅读工作区的文章级 AI 问答**——参考 Readwise Reader（Ghostreader）与 NotebookLM，以可收起的右侧面板为核心形态，支持多轮对话、零额度消耗的推荐问题、划词提问、关键词提问、经代码校验的原文引用与跳转、按文章独立持久化对话历史，并完整复用现有 5 种 AI Provider、模型配置、安全边界与取消/重试机制。

---

## 2. 需求一：Key Concepts 概念索引设计

### 2.1 视觉与信息层级

保持内部 Tab 键名 `keywords` 与锚点 `#keywords` 不变（确保历史阅读位置、`.reading-positions/` 与 `durable_state.rs` 100% 向后兼容），展示名称升级为 **Key Concepts**（简体中文：**概念索引**），并更换为更克制的索引类图标。

整体摒弃六色词云、旋转/缩放特效与居中大字，改为与 Summary（`.summary-line`）同源的编辑排版语言：

1. **顶部元信息行（`.concepts-header`）**
   - 左侧静谧展示真实统计：`14 concepts · 5 core` / `共 14 个概念 · 5 个核心`（使用等宽数字 `tabular-nums`，`12px --muted`）。
   - 右侧仅在桌面嵌入模式显示轻量操作提示：`Click a concept to ask AI, or jump to source` / `点击概念向 AI 提问，或定位原文`（离线 HTML 自动隐藏）。
2. **核心概念区（`Core Concepts` / `核心概念`）**
   - 紧凑而通透的纵向索引列表，每项以 `1px solid var(--line)` 分隔，悬停给予克制的 `--surface` 底色与 `8px` 圆角（不做卡片套卡片）。
   - 每条核心概念包含：
     - **标题行**：概念名称（`15px / 600 / --fg`）+ 若在原文匹配到则显示真实提及次数（如 `4 mentions` / `4 处`）或所属章节短标签；右侧为清晰的操作组：
       - **原文定位锚点**：最多 2–3 个经核实的真实时间戳 pill（如 `01:42`、`06:18`），或章节锚点按钮（`Locate` / `定位`），无直接匹配时回退为 `Search` / `搜索`；点击后跳至正文对应段落并给予轻柔定位高亮脉冲。
       - **问 AI 按钮**（仅桌面嵌入模式显示，离线 HTML 隐藏）：克制的文字图标按钮 `Ask AI` / `问 AI`，悬停呈 `--tint` 与 `--accent-ink`。
     - **概念解释 / 原文语境行**（`13.5px / 1.65 / --muted`）：
       - **有 `concepts.json` 时**：展示 AI 生成并通过校验的一句话语境解释（说明该概念在本文中的含义或作用）。
       - **历史文章（无 `concepts.json`）时**：绝不编造解释！优先展示程序从原文精确匹配到的真实上下文短句（带克制的引用竖线与匹配词加粗），若仅关联到章节则展示该章节已保存的真实 `summary`，若无定位则干净省略该行。
   - 交互一致性：在**桌面 App** 中，点击核心概念名称或 `Ask AI` 按钮均直接发起 AI 问答；点击时间戳 / `定位` 按钮直接跳转原文。在**独立离线 HTML** 中，点击概念名称直接定位原文（有真实 cue 锚点则跳至 `#cue-N`，否则触发本地搜索）。
3. **相关概念区（`Related Concepts` / `相关概念`）**
   - 当总概念数 ≤ 5 时，全部作为核心概念展示，不强行拆分造成视觉割裂；当总概念数 ≥ 6 时，前 4–6 个为核心概念，其余归入相关概念区。
   - 采用克制的流式索引芯片（`.concept-chip`，`--surface` 背景、`1px solid var(--line)`、圆角 `8px`、`13px / 500`、无彩色彩虹）：
     - 芯片主区展示概念名与可选时间戳（如 `08:15`）。在桌面端点击芯片主区直接发起 AI 问答；在独立 HTML 中点击直接跳转原文或本地搜索。
     - 桌面端在芯片右侧以极细竖线分隔一个紧凑的原文定位小按钮（`↗` / `Locate in transcript`），实现「问 AI」与「定位原文」双路径一键直达。

### 2.2 数据模型、历史兼容与新文章生成

1. **可选 Sidecar `concepts.json`（新生成 / 重新整理文章）**
   - 遵循 `reading.json`、`quotes.json`、`mindmap.md`、`catalog.json` 架构，作为独立文件存入文章归档目录，**绝不改写 `transcript.json` 或 `note.json`**。
   - Schema（`ConceptsDocument`）：
     ```json
     {
       "version": 1,
       "concepts": [
         {
           "term": "Deterministic checks",
           "tier": "core",
           "explanation": "Automated rules such as linters and static analysis used to verify agent-generated code reliably.",
           "segment_index": 84
         }
       ]
     }
     ```
   - 校验规则：
     - `term` 非空、最长 80 字符、按空白与大小写规范化后唯一。
     - `tier` 仅允许 `"core" | "related"`。
     - `explanation` 单行简洁解释（最长 240 字符，`"core"` 必填，`"related"` 可选）。
     - `segment_index` 若存在必须在 `[0, len(transcript.segments) - 1]` 范围内；所有显示时间戳一律由代码从 `transcript.segments[idx].start_ms` 计算，禁止模型猜测时间。
   - 集成进 `src/linkread_desktop/ai/publication.py` 的单次 `complete_extras` 调用（基于已有 `keywords`、`summaries` 与 `section_candidates`），**不增加额外模型调用轮次**；同时保持对旧 4 字段（`reading / mindmap / quotes / catalog`）断点缓存的 100% 复用兼容。
2. **历史文章零成本确定性构建（`src/linkread_desktop/renderers/concepts.py`）**
   - 读取 `extras.concepts`（若有）或 `note.analysis.keywords`（历史文章）。
   - 安全去重：合并仅因中英文空格或大小写差异导致的重复词（例如 `"GTA 5 线上模式"` 与 `"GTA 5线上模式"`），保留首次出现的清晰形态。
   - 确定性原文定位：
     - 针对 `transcript.segments`（以及激活译文版时的 `edition` 段落）做规范化匹配：忽略中英混排多余空格，对纯 ASCII 短词（如 `AI`、`IP`、`UI`）使用词边界匹配避免误命中（如防止 `AI` 匹配 `said`）。
     - 记录真实出现次数、最多 3 个在全文分布均匀的 `(segment_index, start_ms, chapter_title)` 锚点，以及首个命中段落的真实上下文短句。
     - 若编辑提炼词在逐字稿无字面命中，则比对 `reading.json` 章节与 `note.analysis.chapters` 的标题与摘要，若匹配则锚定到对应章节的真实 `start_segment_index`。
   - 历史文章分级：总数 ≤ 5 全部为核心概念；总数 ≥ 6 时，在保留原编辑排序权重的基础上优先将具有原文/章节锚点的高位概念选入核心概念（最多 5–6 个），其余为相关概念。
   - 若 `note` 缺失或关键词为空，不渲染 `#tab-keywords` 与 `#panel-keywords`（与原有规则一致，不虚构概念）。
3. **废弃旧词云与缓存升级**
   - 移除 `html.py` 对 `keyword-layout.js` 的内联嵌入、`reader.js` 中的 `layoutKeywords()` 与 `reader.html` 中的旧 `.keyword-atlas` / `.keyword-cloud` / `.cloud-word` 样式。
   - 提升 `reader_cache.CACHE_VERSION`（`25 → 26`），确保打开任意历史文章时自动离线重建 `.reader.html`，立即生效且不触发模型请求。
   - 更新 `reading-position.js` 中 `keywords` 面板的锚点选择器为 `.concept-item, .concept-section, .concept-index`。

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
   - 在 Key Concepts 面板点击核心概念标题 / `Ask AI` 按钮或相关概念芯片时，通过 `postMessage` 通知桌面宿主打开右侧 AI 面板，附带该概念上下文（概念名、可选已知解释及定位时间戳）并立即发起聚焦该概念的问答（若尚未配置 AI 工具，则打开面板并填入草稿与清晰的「前往 AI 设置」引导，不报错崩溃）。

### 3.3 原文引用校验与跳转（零虚构）

严格遵守 `AGENTS.md` 原文保真约束：

1. **结构化输出 Schema**：
   所有 Provider（Codex / Claude / Copilot / Antigravity / 自定义 API）均复用 `StructuredProvider.generate(prompt, schema, timeout_seconds=...)` 返回严格 JSON：
   ```json
   {
     "answer": "回答正文，使用 [1]、[2] 引用对应出处……",
     "citations": [
       { "id": 1, "start_index": 24, "end_index": 27 }
     ],
     "follow_up_questions": ["最多 2 条简短后续追问建议"]
   }
   ```
2. **后端确定性校验与回填（`src/linkread_desktop/article_chat.py`）**：
   - 校验每条引用的 `id` 为唯一正整数，`0 <= start_index <= end_index < len(transcript.segments)`，单条引用跨度不超过 15 条字幕（防止整篇粗粒度引用）。
   - **时间戳与逐字引文全部由 Python 程序从 `transcript.json` 回填**：生成 `start_ms`、`end_ms`、`time_label`（如 `04:12`）、`quote`（`cue_text(transcript, start_index, end_index)`）与所属 `chapter_title`。
   - 校验回答中出现的 `[N]` 编号仅指向已通过校验的引用（过滤或剔除非法孤立引用；若模型返回越界索引或非法结构，带无敏感内容的约束提示自动重试 1 次；重试仍非法则明确返回 `ProviderError`，**绝不伪造时间戳或引文**）。
   - 若文章确实未提及用户所问内容，允许 `citations: []` 并要求模型如实说明文章未涵盖。
3. **前端引用渲染与原文高亮跳转**：
   - 回答文本采用纯 React 安全解析（支持段落、无序/有序列表、加粗与行内代码，零 `dangerouslySetInnerHTML`），将 `[1]`、`[2]` 渲染为精致的行内可点击引用角标。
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
   - 等待期间展示真实状态（轻微旋转图标 + 「正在结合文章内容思考…」+ 2 秒后显示真实已耗时秒数 + 当前工具/模型名 + 显式「停止」按钮），收到并校验完整 JSON 后一次性呈现回答与引用。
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
| **T1** | Key Concepts 概念索引后端、渲染器与阅读页交互桥接 | 无 | `src/linkread_desktop/renderers/concepts.py`、`extras.py`、`html.py`、`notes.py`、`reader.html`、`reader.js`、`reading-position.js`、`labels.py`、`icons.py`、`ai/publication.py`、`reader_cache.py`、`desktop/src-tauri/src/preview.html`、相关单测 | 1. 废弃旧词云，渲染核心/相关两层概念索引；<br>2. 历史文章零 AI 调用自动去重、原文锚定与真语境摘录；<br>3. 新文章 `concepts.json` 集成进 `complete_extras` 且兼容旧 4 字段缓存；<br>4. 独立离线 HTML 正常跳转/搜索、不露出桌面专属按钮，无外链；<br>5. 桌面嵌入支持概念提问、划词浮条与 `jump-cue` 高亮跳转；<br>6. `CACHE_VERSION` 升至 26，`pytest` 与 Node 单测全绿。 |
| **T2** | 文章 AI 问答 Python 核心与 Rust Tauri IPC 层 | T1 | `src/linkread_desktop/article_chat.py`、`desktop.py`、`reader_cache.py`、`desktop/src-tauri/src/sidecar.rs`、`main.rs`、`types.rs`、`archive.rs`、Python & Rust 单测 | 1. 复用现有 5 种 Provider 与安全边界（`LINKREAD_API_TOKEN` 经环境变量传入并立即弹出，payload 经 `0600` 临时文件传递）；<br>2. 严格校验引用索引并用代码回填时间戳与逐字引文，越界重试 1 次后报错不造假；<br>3. 长文章确定性预算窗口策略（无向量库）；<br>4. `.article-chat.json` 原子读写、重生成保留、不触发阅读缓存失效；<br>5. 进程组级取消（`cancel_article_chat`）与退出清理；<br>6. `pytest` 与 `cargo test` 全绿。 |
| **T3** | 右侧可收起 AI 问答面板、划词/概念联动、响应式布局与中英文本地化 | T2 | `desktop/src/api.ts`、`articleChatState.ts`、`ArticleChatPanel.tsx`、`article-chat.css`、`Reader.tsx`、`reader.css`、`main.tsx`、`library.css`、`locales/zh-CN.ts`、前端单测 | 1. 右侧面板精致克制，完美适配浅色 / 深色 / 暖纸主题与 ≥1520 / 1240 / 1060 / <860 窗口宽度；<br>2. 多轮对话、推荐问题、划词提问、关键词提问、引用角标与原文高亮跳转全链路打通；<br>3. 严格遵守 `stageCRegressions` 守卫（无 `color-mix`、`window.confirm`、`Object.hasOwn`、`prefers-color-scheme`）；<br>4. 真实等待状态（无伪造流式）、取消、失败重试、跨文章严格隔离、`⌘J` 与 Escape 层级正确；<br>5. `npm run build` 与 `node --test` 全绿。 |
| **T4** | 真实浏览器回归测试、界面验收、缺陷修复与文档同步 | T3 | `desktop/tests/browser/` 新增回归与截图校验脚本、`desktop/README.md`、`docs/rendering.md`（及审查发现的修复） | 1. 离线模拟 Provider 完成端到端浏览器回归（绝不调用真实付费模型）；<br>2. 覆盖浅色/深色/暖纸主题、多窗口宽度、历史文章、划词/概念提问、引用跳转、多轮对话、取消/重试、跨文章切换隔离与离线 HTML；<br>3. Coordinator 在真实 Tauri Dev App 与 WebKit 中完成视觉与交互验收并归档截图；<br>4. 全部后端/Rust/前端/浏览器测试通过。 |

---

## 5. 安全、隐私与费用红线核查

- **零自动模型消耗**：打开文章、渲染 Key Concepts、打开 AI 面板、加载推荐问题与对话历史均 100% 本地离线，绝不静默发模型请求。
- **不调用付费模型测试**：全部自动化单测、Rust 测试、浏览器回归测试均使用离线 Mock Provider / 本地 Fixture。
- **原文不可变与零虚构**：`transcript.json` 始终只读；概念定位与问答引用全部来自真实字幕索引并在代码层校验回填时间戳与逐字引文。
- **凭据隔离**：自定义 API Token 仅通过 Rust 读取私有 `0600` 文件并经单次进程环境变量传给 sidecar，Python 启动即弹出环境变量，绝不写入 `.article-chat.json`、`localStorage`、命令行参数或错误日志。
- **不推送远程、不触发 GitHub Actions**：全部验证在本地完成。
