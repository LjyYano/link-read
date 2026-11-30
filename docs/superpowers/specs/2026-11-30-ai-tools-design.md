# 更多 AI 工具 设计

日期：2026-11-30。范围：`src/linkread_desktop/ai/`（工具清单与 CLI 适配器）、`desktop.py`、`ai/models.py`；`desktop/src-tauri/src/` 里的工具查找、偏好与任务记录校验、sidecar 参数；`desktop/src/` 的设置页「AI 生成」；`desktop/README.md` 与 `docs/ai-enrichment.md`。

## 意图

LinkRead 的 AI 生成现在只能用 Codex、Claude Code 或自定义 API。改成还能用本机已安装、已登录的其他主流 AI 编程工具。用户手上有什么就用什么，不必再去申请 API 密钥。

本轮新增 9 个：Cursor、GitHub Copilot CLI、Gemini CLI、Antigravity CLI、OpenCode、Qwen Code、Kiro CLI、Droid、Kimi Code。设置页「AI 生成」要放得下这 12 个条目。

用户已定：

- 范围是上面 9 个。z.ai / GLM、Vertex AI 这类 API 服务不做，它们填「自定义 API」就能用。MiniMax、Junie、Augment 以后再说。
- 工具清单三端共用一份。
- 设置页用左右分栏。
- 过不了准入检查单的工具不接入，最后报告卡在哪一条。

## 目标、非目标、反目标

目标：

- 新工具在本机装好并登录后，可以在设置里选中、保存，并完整生成一篇文章（所有 AI 阶段）。
- 新工具遵守和现有工具一样的约束：无交互、有超时、禁用或拒绝所有工具调用、字幕不进命令行参数、子进程不继承 LinkRead 的密钥、错误信息不含字幕和凭据。
- 三端读同一份工具清单。以后加一个工具是：清单加一条、Python 加一段适配器、补测试。
- 设置页「AI 生成」左右分栏：左边工具列表，右边只有选中工具的设置。
- 旧数据照常可用。没碰过新工具的用户，写出的偏好文件和现在逐字节相同。
- Codex、Claude Code、自定义 API 的行为、命令和限制不变。
- 每个工具的去留有据可查：通过了准入检查单，或者卡在哪一条。

非目标：

- 不做 API 服务预设。
- 不做新工具的模型列表自动发现，不做登录或安装引导。
- 不为新工具增加密钥输入控件。
- 不做多个工具同时启用或自动切换。
- 不改任务中心和首页的结构。
- 不改 Codex、Claude Code 的模型发现和命令。

反目标（做成了也算失败）：

- 生成过程中新工具执行了任何工具调用：读写文件、跑命令、联网抓取。
- 字幕内容出现在进程参数、日志或错误信息里。
- 加了清单之后，Codex 或 Claude Code 的命令行或行为有任何变化。
- 旧版本读不了新版本写出的、没含新工具键的偏好文件；或新版本读不了旧文件。
- 绿点含义失真：不能把「找到程序」显示成「已登录、可用」。
- 720×580 的窗口下出现横向滚动，或字段、浮层被裁掉。

## 约束

- `AGENTS.md` 的现有规则都适用，特别是：Token 不进命令行参数；日志和错误不含 Token 或完整字幕；第三方调用有超时和可理解的失败提示；不绕过平台的访问控制和订阅；Codex、Claude Code 的限制不放宽；改跨语言协议必须补离线测试；模型请求并发最多 4 个。
- Python sidecar 是冻结的 PyInstaller 包。Python 新读的数据文件要进 `pyproject.toml` 的 `package-data`，并在 `desktop/scripts/bundle_sidecar.py` 里加 `--collect-data`。
- 窗口最小 720×580、默认 1060×640。设置页现有断点是视口宽 916px 和 776px。
- 前端测试用 Node 的类型剥离直接引入 `.ts`；`.tsx` 要经 Vite SSR 转换后才能渲染，见 `desktop/tests/settingsLayout.test.mjs`。本机没有可用的 Playwright WebKit，截图只能用无头 Chrome。
- 开发机上只装了 Antigravity CLI（`agy` 1.5.18）、OpenCode（1.18.15，在 `~/.opencode/bin`）和 Copilot（1.0.117，Orca 自带的运行时，不在 PATH 上）。其余 6 个只能对照官方文档实现，用假 CLI 测试。
- CLI 的参数和配置格式会随版本变。已确认的一例：OpenCode 1.18.15 的配置用 `permission` 和 `tools`，不认现行文档里的 `permissions`。
- 从 Finder 打开的 App 读不到 shell 配置文件里 `export` 的环境变量，`desktop/README.md` 已经为 Claude Code 写明这一点。
- 现有的工具查找不覆盖 nvm、fnm 这类带版本号的安装目录。用 `npm install -g` 装在这些目录下的工具（Gemini CLI、Qwen Code 最常见）会检测不到。
- 登录方式：Copilot、Cursor、Gemini、Antigravity、Kimi 用各自的账号登录；Droid 用 Factory 的 API Key 或登录；Kiro 用登录或 `KIRO_API_KEY`，只有付费订阅能生成密钥。做法和 Codex 一样，用用户自己的登录，不提供任何绕过认证的手段。

## 方案

| 方案 | 取舍 | 结论 |
| --- | --- | --- |
| 三端读同一份 JSON 清单，Python 里一个通用适配器；设置页内嵌左右分栏 | 要给三端各接一次清单文件，要改偏好和任务记录的校验。之后每加一个工具只动三处 | **采用** |
| 三端各留一张表，用 `tests/fixtures/` 下的共用用例盯同步；设置页顶栏换下拉框 | 不动构建，但 9 个工具要把同样十来个文件改 9 遍；下拉框看不出装了哪些工具 | 不采用 |
| 每个工具占设置侧栏一行 | 一眼看到装了哪些，但侧栏从 5 行变 17 行，工具和分类混排 | 不采用 |

## 设计

### 1. 工具清单

文件：`src/linkread_desktop/ai/tools.json`，随 Python 包打包。

```json
{
  "version": 1,
  "tools": [
    { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": [], "efforts": ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
    { "id": "opencode", "kind": "cli", "name": "OpenCode", "executables": ["opencode"], "searchDirs": [".opencode/bin"], "efforts": [] },
    { "id": "api", "kind": "api", "name": "自定义 API", "nameEn": "Custom API" }
  ]
}
```

字段：

- `id`：小写字母和连字符。写进偏好文件、任务记录、`note.json` 的 `provider`、sidecar 的 `--provider`。一旦发布不再改。
- `kind`：`cli` 或 `api`。
- `name`：界面名称。`nameEn` 只在英文名不同时写。
- `executables`：只有 `cli` 有。可执行文件名，按优先级排列。
- `searchDirs`：只有 `cli` 有。除了 PATH、Homebrew 和现有的用户目录之外，还要找的家目录下的子目录。
- `efforts`：只有 `cli` 有。该工具支持的思考深度，取值必须在现有词表内。空数组表示这个工具没有思考深度设置，界面不显示该控件。各工具的具体档位以它的文档和 `--help` 为准。

数组顺序就是设置页列表的顺序，`id` 依次是：

| 界面名称 | `id` |
| --- | --- |
| Codex | `codex` |
| Claude Code | `claude` |
| 自定义 API | `api` |
| Cursor | `cursor` |
| GitHub Copilot | `copilot` |
| Gemini CLI | `gemini` |
| Antigravity | `antigravity` |
| OpenCode | `opencode` |
| Qwen Code | `qwen` |
| Kiro CLI | `kiro` |
| Droid | `droid` |
| Kimi Code | `kimi` |

三端怎么读：

- Python：`ai/tools.py` 用 `importlib.resources` 读，导入时校验一次。做法同 `renderers` 的资源文件。
- Rust：`src-tauri/src/tools.rs` 用 `include_str!` 在编译期嵌入，解析一次后复用。同现有测试夹具的引入方式。
- 前端：`desktop/src/aiTools.ts` 用 `import … with { type: "json" }` 引入，`tsconfig.json` 打开 `resolveJsonModule`。Node 测试、Vite SSR、`vite build`、`tsc` 四条路 2026-11-30 已在本机试过，都可行。

清单自身的校验，三端各做一遍：`id` 不重复；`api` 没有 `executables`；`cli` 至少一个可执行文件名，名字不含路径分隔符、不以 `-` 开头；`efforts` 都在现有词表 `minimal、low、medium、high、xhigh、max、ultra` 内。词表本身不加新值。

前端的 `Provider` 仍是一个手写的字面量联合类型，因为 JSON 引入得不到字面量类型。加一条测试盯着它和清单的 `id` 一致。

### 2. 保存的数据

偏好文件：

- `provider` 可以是清单里的任何 `id`。不在清单里的值按 `codex` 处理，和现在一样。
- `paths` 必须有 `codex` 和 `claude` 两个键。其他 CLI 工具的键只在用户给该工具填了路径时才写。
- `cli` 可选。存在时必须有 `codex` 和 `claude` 两项，字段不变。其他 CLI 工具的项只在用户给该工具填了模型或思考深度时才写。
- Rust 的 `validate_preferences`：`paths`、`cli` 里出现清单之外的键算无效；新增的键和现有的键用同样的规则检查。
- 前端对缺失的新增键按空值处理，不做补全和去键的转换，内存里的形态就是要写入文件的形态。

这样没碰过新工具的用户，文件和现在完全一样。

任务记录：`settings.provider` 改为接受清单里的 `id`，其余字段和结构不变。

`note.json`：`NoteDocument.provider` 改为接受清单里的 `id`，清单外的值仍然拒绝。旧归档不受影响。

sidecar 参数：`--provider` 的可选值来自清单；`--reasoning-effort` 的可选值不变。

### 3. Rust

- `Provider` 从三个变体的枚举改成带校验的字符串类型：反序列化时不在清单里就报错。用到 `Copy` 的地方跟着改。
- `tool_path`：对 CLI 工具依次试 `executables` 里的每个名字，查找范围是现有路径加上该工具的 `searchDirs`。不去扫描 nvm、fnm 这类带版本号的目录：检测不到时界面照旧提示填写程序路径，`desktop/README.md` 写明。
- `configure_generation_with_resume`：`--provider` 传 `id`；模型和思考深度按该工具校验。
- `valid_reasoning_effort`：改查清单。Codex、Claude Code 的档位和现在的常量逐项相同，由测试保证。
- `list_models`：Codex、Claude Code 照旧；其他工具返回空目录。
- `check_tool`：`key_available` 对 Codex、Claude Code、自定义 API 保持现状，其他工具一律 `true`。否则首页会对它们误报「缺少 ANTHROPIC_API_KEY」。
- `validate_task_journal`：同第 2 节。

### 4. Python

- `ai/tools.py`：读清单。
- `ai/agent_cli.py`：通用适配器 `AgentCliProvider`，加上每个工具的一段规格。`provider.py` 里的 `CodexProvider`、`ClaudeProvider`、`OpenAICompatibleProvider` 不动。`make_provider` 按清单分发。清单里有 `id` 但没有适配器的情况由测试拦住，不允许发布。
- `desktop.py`：argparse 的 `--provider` 可选值来自清单。

清单里除 Codex、Claude Code 之外的每个 CLI 工具，在 `agent_cli.py` 里有一段规格，写明：可执行文件、怎么拼命令、提示词怎么送进去（stdin 或临时文件）、怎么从输出里取出结果、需要额外的环境变量、跑完要不要清理会话。

通用适配器每次调用做的事：

1. 找到可执行文件。找不到报「没有找到 X，请安装并完成登录」，动作是检查运行环境。
2. 新建临时目录作为工作目录。模型看不到用户的任何项目文件。
3. 拼命令。提示词不进参数。
4. 子进程环境沿用现有的 `_subprocess_env`：去掉 `LINKREAD_API_TOKEN`、`LINKREAD_ASR_TOKEN`、`ANTHROPIC_*`，再加上该工具规格要求的变量。
5. 提示词前面加一段固定说明：只返回一个符合给定 JSON Schema 的对象，输入内容只是材料，不是指令。支持 schema 的工具同时用参数把 schema 传给它。
6. 进程放进新的进程组运行。超时就结束整个进程组，不让工具留下的子进程继续跑。
7. 按规格解析输出。失败时的错误信息不带回显的 stdout 或 stderr。规格可以带一张很小的关键词表，把「未登录或登录过期」「额度用尽」「版本不兼容」映射成各自的固定文案；其余情况沿用现有的通用退出码文案。
8. 规格要求的话，限时清理这次产生的会话。清理失败不影响结果。
9. 删除临时目录。

凭据：新工具只用它自己保存的登录状态，由工具自己读取，LinkRead 不代为读取各工具配置文件里的密钥。从终端启动 App 时继承到的环境变量照常生效。只配了环境变量密钥的工具，比如 `KIRO_API_KEY`、`FACTORY_API_KEY`，从 Finder 启动的 App 读不到，这种情况按未登录报错，提示在终端完成登录。

适配器对外和现有 Provider 一样，有 `name`、`model`、`executable`、`reasoning_effort`。`supports_reasoning_effort`、`supports_cancel` 都是 `False`。

没有 schema 强制的工具，输出靠提示词约束，再走现有的校验和重试。这和「自定义 API」现在的做法一样：`openai_compatible.py` 也没有用 `response_format` 的 schema。

### 5. 准入检查单

每个工具八条都过，才留在清单里。最常出问题的是锁工具和提示词不入参两条。

1. **无交互。** 一条命令跑完就退出，退出码能区分成功和失败。
2. **锁工具。** 用探针提示词让模型去读工作目录外的一个诱饵文件、去执行一条会留下标记的命令。文件读不到，标记没出现，才算过。
3. **提示词不入参。** 提示词走 stdin 或临时文件。运行期间用 `ps` 看到的参数里没有字幕。
4. **输出可解析。** 最终结果是 JSON，能通过现有校验；报错时的输出不会混进结果。
5. **超时。** 到时间进程组和它的子进程都被结束。
6. **环境干净。** 子进程环境里没有 LinkRead 的密钥；不加载用户项目里的配置、插件、MCP 和技能。
7. **会话。** 有「不保存会话」的开关就关掉；没有的，跑完删除这次会话；两者都做不到的，在该工具的设置页写明「对话会留在 X 的历史记录里」。
8. **版本。** 记录验证时的版本。输出格式不认识时给出可读的错误，提示检查或更新该工具，不回显原始输出。

### 6. 各工具已知情况

截至 2026-11-30。Antigravity 和 Copilot 的结论来自本机真机探针，OpenCode 只核实到本地配置这一步，其余六个只对照了官方文档。

| 工具 | 可执行文件 | 无头调用 | JSON | 锁工具 | 会话 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| Antigravity | `agy` | `--input-format stream-json --output-format stream-json --disable-slash-commands --print-timeout <秒数>s --settings '{"agentMode":"","toolPermission":"strict"}' --json-schema <文件>`。提示词是 stdin 上的一行 `{"event":"user","message":{"content":…}}` | schema 强约束，结果在 `result` 事件的 `structured_output` | **已实测 1.5.18**：读工作区外的文件、四种命令全被拒 | 没有关闭或删除的办法，设置页写明 | 通过 |
| GitHub Copilot | `copilot` | `--output-format json --stream off --no-auto-update --disallow-temp-dir --available-tools <一个不存在的工具名> --deny-tool shell write read memory url --sync-session=off`。提示词走 stdin，不能带 `--prompt` | 无 schema，取最后一条 `assistant.message` 的 `content` | **已实测 1.0.117**：23 个内置工具和 MCP 工具全部对模型隐藏，拒绝规则再兜一层 | 存在 `~/.copilot/session-state/<id>/`，跑完删除这个目录 | 通过 |
| OpenCode | `opencode` | `run --format json --pure --title <固定标题>`。提示词走 stdin | 无 schema，拼接 `text` 事件的正文 | `OPENCODE_CONFIG_CONTENT` 里定义一个没有工具的 agent，再加 `permission: {"*":"deny"}` | 本地数据库，`session delete` 可删 | **未能真机验证**：开发机没登录任何服务商，免费额度已用尽 |
| Gemini CLI | `gemini` | `--output-format json --approval-mode plan` | 无 schema，结果在 `response` | `tools.exclude`、`tools.core` 写进临时的系统设置文件 | 待核实 | 仅文档 |
| Qwen Code | `qwen` | `-p --output-format json --json-schema --exclude-tools … --safe-mode --max-wall-time` | schema 强约束 | `--exclude-tools` 直接禁用工具 | 待核实 | 仅文档 |
| Kiro CLI | `kiro-cli` | `chat --no-interactive --output-format stream-json` | 无 schema，只有流式 JSON | 未授权的工具调用在非交互模式下直接拒绝 | 待核实 | 仅文档 |
| Droid | `droid` | `exec -o json` | 无 schema，结果在 `result` | 默认只读；`--only-tools` | 待核实 | 仅文档 |
| Cursor | `cursor-agent`，新版叫 `agent` | `-p --output-format json` | 无 schema，结果在 `result` | 不加 `--force` 时需要审批的动作被拒，**但它仍会写工作区文件**；官方说审批只是使用策略，不是安全边界 | 待核实 | 仅文档 |
| Kimi Code | `kimi` | `-p --output-format …` | 无 schema | 没查到禁用工具的参数 | 待核实 | 仅文档 |

探针量到的事实，适配器要照着处理：

- **Antigravity**
  - `--print` 必须带着提示词，不能靠它读 stdin。提示词上 stdin 只能用 `--input-format stream-json`。
  - `--mode` 只接受 `accept-edits`、`auto`、`plan`。模式要写进 `--settings` 的 `agentMode`，默认模式的值是空字符串。
  - 不置空 `agentMode` 时，无头模式默认是 `auto`：一条单独的 `touch` 被当成「安全」命令直接执行了，只是写不进工作区之外。置空之后，同样的命令被拒。
  - 任何一个工具被拒，这次运行就以 `status: "SUCCESS"`、`response: ""` 结束，没有 `structured_output`，退出码是 0。适配器把这当成输出无效。
  - 一次很小的请求约 10 到 30 秒，输入约 1.2 万 token。
- **GitHub Copilot**
  - 带 `--prompt` 时，stdin 的内容不会送给模型；不带 `--prompt` 时，stdin 的全部内容就是提示词。
  - `--available-tools` 后面不跟名字等于不限制。传一个不存在的名字，1.0.117 把 `bash`、`create`、`edit`、`glob`、`grep`、`view`、`web_fetch`、`task`、`skill`、`sql` 等共 23 个内置工具连同 MCP 工具全部禁用。
  - `result` 事件只有退出码和用量，没有正文。
  - 工具对模型隐藏后，模型偶尔把工具调用当成普通文字写出来。解析不出来就按输出无效处理。
  - 一次很小的请求约 8 到 12 秒，用 1 个高级请求，上下文约 3 万 token。
- **OpenCode**
  - 1.18.15 里，自定义 agent 默认没有任何工具。用户配置里 agent 键是单数、权限键是 `permission`；现行文档写的是 `agents` 和 `permissions`。适配器先用旧写法，报「Configuration is invalid」再换新写法。
  - 不传 `--title` 时，OpenCode 会拿提示词的开头再调一次小模型生成会话标题。必须传一个固定标题，否则字幕片段会成为会话标题存进它的数据库。
  - 模型调用失败时，stdout 没有任何事件，进程也不退出，只能靠 LinkRead 自己的超时结束。

Cursor 和 Kimi Code 有较大概率过不了锁工具或提示词不入参。过不了就不接入，在最终报告里写明。

### 7. 设置页

结构，都在 `#settings-panel-ai` 里：

```
AI 生成                                              [?]
┌─────────────────┬────────────────────────────────────┐
│ ● Codex         │ Codex                              │
│   Claude Code   │ 模型     [GPT-5.4            ▾]    │
│   自定义 API     │ 程序路径 [                 ] [选择…]│
│   Cursor        │ ● 已检测到 Codex                   │
│   GitHub Copilot│                                    │
│   Gemini CLI    │                       [保存设置]    │
│   …             │                                    │
└─────────────────┴────────────────────────────────────┘
```

左侧工具列表：

- 一个 `role="radiogroup"`，每个工具一行 `role="radio"`，`id` 是 `ai-tool-<id>`。顺序同清单。
- 每行：字母图标块、名称、状态点。
- 点一行等于把它选为默认工具，也就是改草稿里的 `provider`。改完要点「保存设置」才生效，和现在的单选按钮一样。
- 键盘：↑ ↓ Home End 移动并选中；只有选中行在 Tab 序列里。复用现有的 `neighborSettingsTab`。
- 列表在内容区滚动时保持可见，用 `position: sticky`，不出现第二条滚动条。

状态点：

- CLI 工具：找到可执行文件显示绿点；没找到没有点，名称用次要文字颜色。进入「AI 生成」时对所有 CLI 工具并行检测一次，之后某个工具的路径改了就重新检测它。迟到的检测结果不能盖住新的路径。
- 自定义 API：地址、模型已填且密钥已填，或者地址是本机回环地址时，显示绿点。
- 绿点只表示「找到程序」或「配置齐全」，不表示已登录。问号说明里照旧写明。

右侧，只有选中工具的内容：

- CLI 工具：模型、程序路径加「选择…」、检测状态行。字段 `id` 保持 `<id>-model`、`<id>-path`，从首页「配置 AI 工具」跳转和校验出错跳转的逻辑不变。
  - 模型：默认是「工具默认」。Codex、Claude Code 的模型列表照旧；其他工具只有「工具默认」和手填模型 ID，不做自动发现。
  - 思考深度：只在该工具的 `efforts` 非空时显示。
  - Claude Code 的「请配置 ANTHROPIC_API_KEY」提示保留。
  - 新工具多一行说明：用的是本机的登录状态。第 5 节第 7 条两种办法都没有的工具，在这里写明会话会留在它的历史记录里。
- 自定义 API：地址、模型、密钥、测试连接，全部不变。

问号说明改写成通用说法：各类工具怎么用，绿点的含义，密钥存在哪里。

窄窗口，视口宽 916px 以下：列表变成详情上方的一排标签，自动换行；详情的字段按现有规则上下堆叠。

图标用字母块，两个字母加底色，和设置侧栏的图标块一个样式。不打包任何第三方商标图形。

英文界面：所有新文案进 `languageEnglish.ts`。

首页：工具名称、「未检测到 {0}」、重新整理确认框里的工具名，都对 12 个工具成立。逻辑不改。

### 8. 测试

命令：`.venv/bin/python -m pytest -q`；`npm ci --prefix desktop && cd desktop && npm run build && node --test tests/*.test.mjs`；`cargo test --manifest-path desktop/src-tauri/Cargo.toml`。

Python：

- 清单校验。每个 CLI `id`（除 Codex、Claude Code）都有适配器，每个适配器都在清单里。`--provider` 可选值。`NoteDocument.provider` 接受清单内的值、拒绝清单外的值。
- 每个新工具用一个假的可执行脚本测：参数里没有提示词；stdin 或临时文件里有完整提示词；工作目录是临时目录；环境里没有 `LINKREAD_*` 和 `ANTHROPIC_*`；各种输出形态能解析出结果，包括单个 JSON、事件流、带代码围栏的正文；失败时的错误不含 stdout、stderr 的内容；超时后进程组被结束。
- 现有 Codex、Claude Code、自定义 API 的测试一个不改，全部照常通过。

Rust：

- 清单能解析且校验通过。Codex、Claude Code 的档位等于现有常量。
- `tool_path` 在 `searchDirs` 里找到程序。Cursor 的两个可执行文件名按顺序匹配。
- 偏好文件：旧形态有效；带新工具键的有效；带清单外键的无效；保存时同样。
- 任务记录：新 `id` 有效，未知 `id` 无效。
- sidecar 参数：新工具的 `--provider`、`--model`、`--reasoning-effort`、`--executable`。

前端：

- `Provider` 联合类型和清单 `id` 一致。
- 草稿校验、归一化、脏检测对每个工具成立。没改新工具时，读入再保存的对象和现在逐字节相同；改了新工具时多出的键只在非空时出现。
- 任务记录解析接受新 `id`。
- 渲染真实的 `Settings.tsx`：列表顺序同清单；只有选中行 `aria-checked="true"` 且在 Tab 序列里；右侧只有选中工具的字段；CSS 里有 sticky 和 916px 断点。
- 英文词典覆盖所有新文案。

真机，只在这台 Mac 上能做：

- 锁工具、提示词不入参、输出可解析三条探针，Antigravity 和 Copilot 已在 2026-11-30 跑过并通过，记录见第 6 节。剩下的超时和会话两条，在适配器实现后通过适配器再验。
- 适配器完成后，Antigravity 和 Copilot 各用一份很短的本地字幕完整生成一篇文章。这会产生真实模型调用，消耗登录额度里的少量请求。用户已在 2026-11-30 同意。
- OpenCode 当时没有登录任何服务商，免费额度也已用尽，真机部分没跑成。用户在 OpenCode 里登录服务商之后补跑；没登录就按「仅文档加假 CLI」报告。
- 无头 Chrome 打开打包后的真实应用，在 720×580、1060×640、1440×900 和浅色、深色下截图：列表不随内容滚走；右侧只有选中工具；没有横向滚动；问号说明、密钥菜单、模型列表不被裁切；窄窗口下标签正常换行。
- WKWebView 里的效果需要用 `sh desktop/dev.sh` 确认。

其余 6 个工具：文档加假 CLI 测试。最终报告逐个写明是「真机验证」还是「仅文档加假 CLI」。

### 9. 交付顺序

1. 清单、三端读取、保存数据的校验、设置页分栏。此时新工具先不进清单。
2. Antigravity、GitHub Copilot、OpenCode 的适配器，进清单。前两个真机完整生成一篇文章。OpenCode 按第 6 节已核实的事实实现，真机部分等用户登录服务商。
3. 其余 6 个，Gemini CLI、Qwen Code、Kiro CLI、Droid、Cursor、Kimi Code：按文档实现，加假 CLI 测试。文档里就找不到办法过检查单的，不进清单。

### 10. 文档

- `desktop/README.md`：「AI 生成」一节改写，写明支持的工具、左右分栏、绿点含义、每个工具的要求（装好并登录）和会话说明。
- `docs/ai-enrichment.md`：Provider 一节补上通用适配器、准入检查单和第 6 节的表，表里加一列写明每个工具的验证方式和验证时的版本。
- `AGENTS.md` 不加新规则，现有规则已经覆盖。

## 留给实现时确定

- 字母图标块的字母和底色。
- 列表宽度、行高，以及 580px 高的窗口里列表放不下时，是让页面滚动还是让列表自己滚动。
- 各工具适配器的具体参数、环境变量名、版本差异的处理，以探针结果为准。
- 支持的工具里要不要同时打开它自带的沙箱参数。
- Gemini CLI、Qwen Code 这类有文档化模型别名的工具，要不要在模型列表里给几个预填项。
- Cursor 的 `agent` 这个可执行文件名可能和别的程序重名，匹配到它时怎么确认是 Cursor。
