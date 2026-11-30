# 后端诊断改为英文源文本 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rust 外壳和 Python sidecar 只输出英文诊断，前端用 `desktop/src/locales/zh-CN.ts`（英文为键）翻译成中文；删除 `LINKREAD_UI_LANGUAGE`、`localize_event`、`english_mode` 和前端的反向映射。简体中文界面显示的文字与现在逐字一致。

**背景：** 这个计划接着 2026-11-30 的 Copilot 会话往下做。那个会话写好了契约并派出子代理，只做完 `ai/polish.py` 就因月度额度中断，其余文件是半成品。契约原文、措辞对照表和审计数据保存在计划工作区的 `contract/` 目录（`/tmp/i18n2` 的副本）。

**Architecture:** Python 和 Rust 的源码直接写英文；动态部分在目录里用 `{0}`、`{1}` 表示。前端 `language.ts` 已经改成「整条匹配 → 模板匹配 → `消息 (细节)` 复合形式」，并对匹配到的动态部分递归翻译。Rust 原生文案由新的 `i18n.rs` 按语言查表。离线契约测试扫描三种源码，保证每条诊断都有中文目录项。

**Tech Stack:** Python `ast`（契约测试）、pytest、TypeScript + node:test、Rust + cargo test。不引入新依赖。

**Spec:** `docs/superpowers/specs/2026-11-30-english-first-diagnostics-design.md`；措辞与模板规则见工作区 `contract/CONTRACT.md`。

## Global Constraints

- **只迁移诊断，不迁移内容。** 异常消息、进度消息、连接 / Cookie 测试 / 来源检查的结果消息、argparse 帮助、Rust 返回给前端的错误字符串 → 英文。发给模型的提示词、按网页语言渲染的页面标签（`renderers/labels.py`、`renderers/markdown.py` 的标签表）、识别中文输入的正则和启发式 → 保持中文。
- **英文与中文一一对应。** 同一句中文在各处用同一句英文；不同的中文不能译成同一句英文。目录里一个键只能出现一次。
- **中文逐字不变。** 每条迁移的消息都记入工作区 `pairs/<包名>.json`（英文模板 → 原中文模板），中文取自 `HEAD` 的源码原文。
- **模板规则。** 键里的 `{n}` 按动态部分在英文中出现的顺序编号；不以 `{n}` 开头或结尾，不在两个 `{n}` 之间不留文字。`第 N/M 批…` 形状的进度消息写成 `Batch {N}/{M}: 首字母大写的句子`，前端靠这个前缀识别批次事件。
- **依赖消息文本的逻辑**两端一起改；能用已有的 code / stage 就不比较文本。
- **不提交、不触发 GitHub Actions。** 改动保持未提交，等用户要求时再提交（提交信息带 `[skip ci]`）。
- 在主工作区直接修改（用户要靠 `sh desktop/dev.sh` 看效果），不用 worktree。
- 改源码用 Edit / Write；`zh-CN.ts` 的「Diagnostics」段由工作区脚本按 `pairs/` 生成后整段写入。
- 命令（仓库根目录）：
  - 后端：`.venv/bin/python -m pytest -q -p no:cacheprovider tests/<文件>`
  - 前端：`cd desktop && npm run build && node --test tests/*.test.mjs`
  - Rust：`cd desktop/src-tauri && cargo test --offline`
- 测试里只改对诊断文案的断言；字幕、标题、夹具和页面内容的中文测试数据不动。

## Review Focus

没有单元测试覆盖、最影响使用者的几种情况，最终评审逐条核对。

1. **旧任务记录**：升级前保存的中文消息，在中文界面照常显示，在英文界面显示通用回退提示。
2. **嵌套诊断**：AI 输出没通过校验时，`Batch 2/5: Structure validation failed (…); retrying once with the constraints` 里的校验提示在中文界面也是中文。
3. **卡片上的批次进度**：`Batch 3/5: Complete` 在中文界面显示「完成一批」，主卡片仍显示自己的计数，不重复。
4. **标题里含英文句子或冒号**：文章标题、路径等用户数据不会被当成目录键翻译。
5. **切换到尚未注册的语言代码**：Rust 原生菜单退回英文，不报「无法更新菜单语言」。

---

### Task 1: 契约测试先失败

**Files:**
- Create: `tests/test_diagnostics_catalog.py`
- Create（工作区，不入库）: `tools/gen_catalog.py`、`tools/verify_pairs.py`、`pairs/`、`contract/`

**Steps:**
- [ ] 写 `tests/test_diagnostics_catalog.py`：
  - 解析 `zh-CN.ts`，非注释、非括号的每一行都必须是 `"键": "值"`；键不能重复。
  - Python：`raise` 的异常参数、名字以 `Error` 结尾的构造调用、`report()` 的第三个参数、`_emit` / `ProgressEvent` 的 `message` 里不能有汉字。
  - Python 与 Rust：诊断位置上的静态英文字面量必须是目录的键；f-string / `%` / `.format` / `format!` 的固定文字段必须与某个目录模板的固定文字段完全相同。
- [ ] 运行 `.venv/bin/python -m pytest -q -p no:cacheprovider tests/test_diagnostics_catalog.py`，确认失败并列出违规数量。
- [ ] 把 `/tmp/i18n2` 的契约和审计数据复制进工作区 `contract/`。

### Task 2: AI 管线（`src/linkread_desktop/ai/`）

**Files:**
- Modify: `ai/batches.py`、`ai/checkpoints.py`、`ai/early_reading.py`、`ai/openai_compatible.py`、`ai/pipeline.py`、`ai/polish.py`、`ai/provider.py`、`ai/publication.py`、`ai/agent_cli.py`
- Modify: 对应测试（`test_ai_*.py`、`test_openai_compatible.py`、`test_polish.py`、`test_progress_feedback.py`、`test_agent_cli.py`、`test_ai_tools.py` 等）

**Steps:**
- [ ] 复核半成品：从 `git diff` 还原 `pairs/ai.json`；统一「生成已取消」的英文；`publication.py` 的错误包装条件恢复原有语义。
- [ ] 先改测试里的文案断言，运行确认失败；再迁移剩余的 `ai/agent_cli.py` 和各文件的遗漏项。
- [ ] 运行本包测试直到通过；运行 `verify_pairs.py ai`。

### Task 3: 提取、链接、解析与渲染

**Files:**
- Modify: `extractors/apple_podcasts.py`、`bilibili.py`、`youtube.py`、`local.py`、`podcast_audio.py`、`podcast_http.py`、`links.py`、`metadata.py`、`parsers.py`、`pipeline.py`
- Modify: `renderers/catalog.py`、`extras.py`、`html.py`、`markdown.py`、`site.py`、`overview.py`、`formatting.py`（后三个先判断是否属于页面内容）
- Modify: 对应测试

**Steps:**
- [ ] 复核半成品并还原 `pairs/extract.json`、`pairs/renderers.json`。
- [ ] 先改测试断言，确认失败；再迁移剩余文件。
- [ ] 运行本包测试直到通过；运行 `verify_pairs.py`。

### Task 4: 语音识别（`src/linkread_desktop/asr/`）

**Files:**
- Modify: `asr/bailian.py`、`asr/config.py`、`asr/pipeline.py`、`asr/segments.py`
- Modify: `tests/test_asr.py`、`tests/test_asr_*.py`（含 `LINKREAD_UI_LANGUAGE` 相关用例）

**Steps:**
- [ ] 先改测试断言并去掉 `LINKREAD_UI_LANGUAGE`，确认失败；再迁移源码。
- [ ] 运行本包测试直到通过；运行 `verify_pairs.py asr`。

### Task 5: 生成、翻译与归档模块

**Files:**
- Modify: `generation.py`、`translation.py`、`workspace.py`、`transcript_previews.py`、`quotes.py`、`reader_cache.py`、`article_details.py`、`article_state.py`、`archive_manifest.py`、`source_notes.py`、`source_readiness.py`
- Modify: 对应测试（`test_translation.py`、`test_workspace.py`、`test_reading_state.py` 等）

**Steps:**
- [ ] 先改测试断言，确认失败；再迁移源码。`generation.py` 里 `localize_event` 负责的特殊进度（性能统计、请求阶段、已复用原字幕）改为在调用点直接输出英文。
- [ ] 运行本包测试直到通过；运行 `verify_pairs.py core`。

### Task 6: `desktop.py` 与旧机制移除

**Files:**
- Modify: `desktop.py`
- Delete: `src/linkread_desktop/messages.py`
- Modify: `tests/test_youtube_auth.py`、`tests/test_pasted_subtitle.py` 等引用 `localize_event` 的测试

**Steps:**
- [ ] 先改写 `localize_event` 的测试为「直接断言发出的消息」，确认失败。
- [ ] `_emit` 不再经过 `localize_event`；迁移 `desktop.py` 剩余诊断和 argparse 帮助；删除 `messages.py`。
- [ ] 运行 `.venv/bin/python -m pytest -q -p no:cacheprovider`，确认后端全绿。

### Task 7: Rust 诊断与原生文案

**Files:**
- Create: `desktop/src-tauri/src/i18n.rs`
- Modify: `types.rs`、`main.rs`、`desktop_menu.rs`、`sidecar.rs`、`durable_state.rs`、`storage_location.rs`、`credentials.rs`、`archive.rs`、`environment.rs`、`protocol.rs`、`subtitle_clipboard.rs`、`video_links.rs`、`keychain.rs`
- Modify: 对应的 `#[cfg(test)]` 用例

**Steps:**
- [ ] 先给 `i18n.rs` 写失败的单测（查表、占位符数量一致、未知语言回退英文）。
- [ ] 实现 `i18n.rs`；`details()` 改成半角括号 `消息 (细节)`；`translated(中文, 英文)` 调用换成 `tr(语言, 英文)`。
- [ ] 先改 Rust 测试里的文案断言，确认失败；再把返回给前端的错误字符串换成英文（英文取自目录里已有的键）。
- [ ] `set_ui_language` 接受任意语言代码；不再向 sidecar 传 `LINKREAD_UI_LANGUAGE`。
- [ ] 运行 `cargo test --offline`；运行 `verify_pairs.py rust`。

### Task 8: 合并中文目录

**Files:**
- Modify: `desktop/src/locales/zh-CN.ts`（「Diagnostics」段）

**Steps:**
- [ ] `gen_catalog.py` 合并已有的 Rust 对照和 `pairs/*.json`，检查双向一一对应，整段重写「Diagnostics」。
- [ ] 运行 `tests/test_diagnostics_catalog.py`，确认通过。

### Task 9: 前端接线

**Files:**
- Modify: `desktop/src/taskProgress.ts`、`desktop/src/language.ts`
- Modify: `desktop/tests/languageDetail.test.mjs`、`desktop/tests/stageCRegressions.test.mjs`

**Steps:**
- [ ] 先写失败的测试：英文批次消息在中文界面显示成中文；嵌套的校验提示也被翻译；标题、路径不被翻译。
- [ ] `progressDetail` 改按 `Batch N/M: ` 前缀处理；`translateValue` 支持递归和列表。
- [ ] `cd desktop && npm run build && node --test tests/*.test.mjs`，确认通过。

### Task 10: 文档与全量验证

**Files:**
- Modify: `desktop/README.md`、`docs/` 里提到界面语言跟随的说明

**Steps:**
- [ ] 更新 README：进度和错误由界面翻译，新增语言不需要改后端。
- [ ] 依次运行后端、前端、Rust 三套测试并记录结果；检查 `grep -rn LINKREAD_UI_LANGUAGE` 无残留。
