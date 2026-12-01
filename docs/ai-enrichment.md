# 1. 桌面 AI 整理流程

桌面应用通过自己的 `linkread_desktop` 后端执行提取、AI 整理、校对和阅读页生成，不调用 `linkread` CLI。用户在设置中选择本机 AI 工具或自定义 OpenAI 兼容 API，再提交视频、播客链接或本地字幕。

本地字幕解析与已有资料的离线阅读不需要模型。点击“生成文章”或明确重新整理时，才按当前 Provider 发起模型请求。

# 2. 数据与编排

| 数据 | 用途 |
| --- | --- |
| `TranscriptDocument` / `transcript.json` | 保存完整原文、来源与原始时间戳，不被 AI 覆盖 |
| `NoteDocument` / `note.json` | 保存分析、Provider 信息、完整原字幕及校对段落 |
| `ChunkInsights` | 模型仅返回分块内部字幕索引，程序映射回原文与时间 |
| `.ai-checkpoints/` | 保存经过结构和原文校验的成功批次，按配置隔离复用 |
| `article.html` | 必需阶段成功后生成的离线阅读页 |

`generation.generate_article()` 是后端内部编排入口。默认生成批次上限 4500 字符、单次模型超时 300 秒、全局并发预算 4。阶段可并行，但合并结果保持原字幕顺序；更详细的批次和校对说明见[生成时延](generation-performance.md)。

`desktop.py` 负责 JSON Lines 接口、任务进度、归档访问和替换保护；`generation.py` 不依赖命令行框架。前端与原生层始终传入当前 Provider，本地字幕不能绕过 AI 生成链路。

# 3. Provider

工具顺序、可执行文件和思考深度统一定义在 `src/linkread_desktop/ai/tools.json`。前端导入该文件，Rust 编译时嵌入，Python 通过 `importlib.resources` 读取。三端共用 `tests/fixtures/ai_tools_registry.json` 中的校验用例。

- **Codex**：使用本机可信的 Codex CLI 和已有登录；以 read-only sandbox、结构化输出和独立临时目录执行，不允许模型写入项目。
- **Claude Code**：使用 bare API 模式和合法的 `ANTHROPIC_API_KEY` 等 API 认证，不读取订阅 OAuth；禁用工具调用和会话保留。
- **自定义 API**：使用 OpenAI 兼容 Chat Completions。远程地址必须为 HTTPS，loopback 可用 HTTP；禁止跟随跨域重定向，错误和日志不包含密钥或完整字幕。

新增 CLI 共用 `ai/agent_cli.py`。每个 `CliSpec` 定义无交互参数、输入格式、输出解析、环境隔离、错误映射和会话清理。适配器在私有临时目录内通过标准输入送入提示词，剔除 LinkRead 和 Anthropic 环境凭据，并检查 CLI JSON 事件。检测到意外工具事件时丢弃结果。调用超时、任务取消或桌面进程退出时，适配器终止该 CLI 的进程组。错误只包含固定文案或退出码。

接入验证覆盖无交互退出、禁用模型工具、提示词不入参、结构化结果、进程组超时、项目配置和凭据隔离、会话留存方式，以及不兼容 CLI 的可读错误。适配器解析 JSON 后，结果继续由生成链路校验。

| 工具 | 输出 | 会话 | 2026-11-30 本地验证 |
| --- | --- | --- | --- |
| GitHub Copilot | 从 NDJSON 中读取最后一条助手消息 | 禁用 GitHub 同步，尝试清理为本次调用分配的 UUID 目录 | 1.0.117 用合成 SRT 生成并归档，运行前后会话数一致 |
| Antigravity | 读取 NDJSON 的 `structured_output`，向 CLI 提供 Schema 文件 | CLI 保留对话历史 | 1.5.20 用合成 SRT 生成并归档。读取和终端探针均出现工具拒绝事件。终端探针随后超时，标记文件未创建 |

Antigravity 使用严格模式，并显式拒绝文件、终端、网页和 MCP 操作。参数参考见 [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)、[Antigravity 无头模式](https://antigravity.google/docs/cli/headless)和 [Antigravity 权限](https://antigravity.google/docs/permissions)。

读取含有已移除工具的旧状态时，将选中的 OpenCode、Gemini CLI 或 Qwen Code 映射为 Codex，移除对应工具的模型和可执行路径。任务输入、进度和错误详情保留，读取时不会写回状态文件，点击重试后使用当前的 AI 设置。

桌面密钥按设置流程保存在本机应用数据目录的私有文件，权限为 `0600`，并非加密存储；不会写入项目归档或浏览器 localStorage。详情见[桌面说明](../desktop/README.md)。调用第三方模型会发送相应字幕内容，用户需要自行确认内容权利、服务条款与费用。

# 4. 原文与恢复验证

- 模型引用必须落在有效字幕索引范围，章节按原顺序排列；时间戳由程序读取原字幕，不能由模型猜测。
- 提炼批次按内容决定章节、观点和关键词的数量。金句可跨多条连续字幕，程序校验索引范围、顺序及不重叠，并从原文提取完整选段。
- 完整阅读正文覆盖全部字幕；去除 Unicode 标点与空白后，校对段落必须与原文逐字一致。不符时重试，仍不符则保留完整原文并显示说明。
- 小标题是 AI 生成的结构，不冒充原文说过的话。金句卡片由程序按模型选中的索引提取完整原文和上下文，模型给出标题并推荐可逐字核对的强调短语。
- 模型按相关性排列书架主题标签。程序校验标签后最多保留前 4 个。
- 成功的字幕、笔记及批次可复用，错误不会把不完整结果发布为完成文章。放宽提炼数量和长度限制前保存的批次也会在重新校验后复用。重新整理采用隔离工作区，失败保留旧归档。
- 旧笔记即使没有全文校对字段也能离线渲染；是否重新生成由用户明确操作决定。切换 Provider 不把另一模型的半成品冒充新结果。

# 5. 验证范围

离线测试使用模拟 Provider 验证引用、原文完整性、缓存、任务恢复和导出，不代表真实模型的响应速度或输出质量。AI 摘要仍需结合原文判断。

无字幕音源可由用户显式开启 ASR，见[预览与语音识别](preview-and-asr.md)。模型 CLI 的安装、登录、网络和实际付费服务调用需在使用环境中分别验证。
