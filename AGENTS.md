# LinkRead Desktop 开发规则

本文件只保留全局产品原则、不可违反的约束和必要的开发入口。具体界面规范见 [DESIGN.md](DESIGN.md)，功能行为见 [desktop/README.md](desktop/README.md)，技术细节见 [docs/](docs/)，可自动验证的规则由测试保证。新增全局规则前，确认其是否涉及用户明确要求、不可逆损失或跨模块约束；不要把局部实现细节重复写入此处。

## 产品定位与开发原则

- LinkRead 是将视频、播客及字幕转化为高质量可阅读文章的个人多媒体阅读库。目标是精致、耐看、值得长期使用的独立开发者产品，而非功能堆砌的 AI 工具。
- 优先改善内容发现、生成体验、阅读体验、视觉审美与交互效率。技术架构服务于产品体验；不要为追求技术完美而进行无关重构。
- 新增功能前先考虑能否简化现有流程；优先采用简单、稳定、可维护的实现，不为假设中的未来需求提前设计抽象或引入依赖。
- 修复根因而非堆叠补丁；保持改动范围与需求一致，不因实现方便而降低用户体验。
- 本仓库是独立维护的专有桌面应用：`desktop/` 为 Tauri + React 前端，`src/linkread_desktop/` 为 Python 后端。不依赖相邻的 CLI 仓库，不安装或执行 GPL 的 `linkread` CLI，不把 CLI 命令打进后端或将运行时逻辑写回 `SKILL.md`。
- 保持「提取 → JSON → AI 丰富 → 渲染」的数据流，视频与本地字幕共用同一 AI 生成链路；生成编排见 [AI 整理文档](docs/ai-enrichment.md)。不引入绕过 AI 的本地文件生成旁路。

## UI 与交互

- 所有 UI 开发遵循 [DESIGN.md](DESIGN.md)，以 [Folo](https://github.com/RSSNext/Folo) 为主要视觉与交互参考，独立实现，不直接复制受 AGPL 约束的代码、样式或资源。
- 重视封面、信息密度、字体、对齐、留白和阅读舒适度；使用统一 Design Token 与公共组件，避免营销区块、装饰性卡片和不必要的动效。
- 界面状态必须真实：进度按实际完成的阶段或批次估算，不按计时器虚增；任务终态优先于最后一条阶段快照。迟到的响应不得覆盖更新的输入、配置或用户操作。
- 修改 UI 时尽可能运行应用，检查真实界面、键盘操作、深浅色主题及窗口尺寸适配；编译通过不等于视觉验收通过。布局可演进，但不得丢失已有功能和用户数据。

## 原文保真与兼容性

- `transcript.json` 和用户导入的原始字幕文件不可变：不丢弃、不改写、不伪造时间戳。新内容写入独立文件或向后兼容的 Schema 版本。
- 解析与渲染为确定性代码，AI 只做语义分析及受校验的内容处理。AI 对原文的引用只能是字幕索引，时间戳和逐字引文由程序回填；非法引用必须报错，不得补造内容。
- 原语言校对只能修改标点和空白，并按非标点、非空白字符及顺序逐字比对；失败时提示或回退，不得丢失内容。翻译独立保存并绑定原文索引，不改写原文。
- 缺少数据或 AI 结果时不展示虚构的摘要、章节、导图或金句；AI 生成的小标题仅用于导航，不冒充原文。
- 保持 `com.yano.linkread`、`linkread-reader` 协议、`linkread-sidecar`、JSON 文档类型和持久化键向后兼容，不损坏旧用户数据。

## 用户数据

- 重新生成和重新整理在隔离工作区进行，全部必需阶段完成后才原子替换归档；失败或取消保留旧归档和已通过校验的阶段产物。
- 永久删除归档文件夹须由用户二次确认并严格校验路径；删除失败任务只移除任务记录，不动阶段缓存。
- 已读、收藏、标题与分类覆盖等手动数据独立于生成结果保存，重新生成、重启和恢复后都要保留；已读和收藏仅由用户手动标记。
- 状态文件原子写入；写入失败时不启动新任务、不覆盖原记录，也不先改界面。
- 阅读缓存和书架索引是可丢弃的派生数据，必须能从归档重建；缓存失效规则见 [渲染文档](docs/rendering.md)。

## 凭据、安全与费用

- Token 只保存在应用数据目录的私有文件（权限 0600），不进 localStorage、命令行参数或任务记录；日志与错误不含 Token 或完整字幕。不得提交 API Key、Cookie、音频缓存或签名私钥。
- 自定义 API 仅接受 HTTPS（本机 loopback 可用 HTTP）且不跟随重定向；YouTube Cookie 仅在用户于设置中显式启用后使用，不自动读取浏览器会话。
- 不可信文本渲染到 HTML 时必须转义，跳转链接用可信 ID 重建；单文件 HTML 可离线运行，不依赖 CDN、外部脚本或外部字体。
- 第三方网络调用必须有超时和可理解的错误提示，不绕过平台访问控制、订阅或内容保护。
- ASR 默认关闭；仅在用户显式开启且确认没有可用字幕后转写。网络或权限错误、损坏字幕、受保护音源和任何未确认状态不得触发收费转写；使用独立 Token，不隐式复用聊天密钥。
- 已提交云任务持久化任务 ID 并优先恢复，不重复提交；取消本地等待不等于取消云任务。
- 模型调用、重新生成和补取简介仅由用户明确操作触发；阅读、导出和缓存重建使用已保存内容，不调用模型；重启后未完成任务须点击继续才执行。
- 文章生成始终隔离：Codex CLI 使用 read-only sandbox 且不传入搜索参数，Claude Code 使用 bare 模式和 API Key 并禁用工具及 MCP，Antigravity 与 Copilot 禁用工具并拒绝已执行的工具调用。交互式文章问答默认只开放只读网页工具，仅文章模式禁用工具。用户主动开启后才可使用本机 CLI 配置的能力，且禁止跳过权限确认或沙箱的危险参数。此规则不限制开发 LinkRead 的 Coding Agent 按授权修改项目文件。
- 模型请求与 ASR 使用各自的全局并发预算，不得在不同阶段重复放大；具体上限见 [生成性能](docs/generation-performance.md) 与 [ASR](docs/preview-and-asr.md)。

## 协作与许可

- 根 `LICENSE` 仅覆盖有权专有的材料，没有 CLA；不得从 GPL CLI 同步社区贡献后改为专有。遵守第三方许可，详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [许可文档](docs/licensing.md)。
- GitHub Actions 自动 CI 保持禁用，提交与合并信息保留 `[skip ci]`。用户已明确授权 `.github/workflows/build-windows.yml`，仅允许通过 `workflow_dispatch` 手动构建和验证 Windows 安装包。其他工作流的创建、恢复、触发或重跑仍需用户明确授权。
- `LjyYano/skill-pack` 和 `LjyYano/html-library` 保持只读。
- 未经验证不得声称完成 macOS App、Developer ID 签名或公证验收；构建及签名产物不入库，打包保留项目许可与依赖原始声明。

## 开发与验证

| 用途 | 命令（仓库根目录） |
| --- | --- |
| 启动与界面验证 | `sh desktop/dev.sh` |
| 后端环境（首次） | `python3 -m venv .venv && .venv/bin/python -m pip install -e '.[youtube,test]'` |
| 后端测试 | `.venv/bin/python -m pytest -q` |
| 前端构建与测试 | `npm ci --prefix desktop && cd desktop && npm run build && node --test tests/*.test.mjs` |

- 修改 Parser、Extractor、Schema 或跨语言协议时补充离线测试；前端、Rust、Python 共用的规范化逻辑共用 `tests/fixtures/` 下的用例。推送前验证后端测试与前端构建；环境不具备时说明未验证项。
- 前端模块名不能仅靠大小写或 `.ts` / `.tsx` 扩展名区分（macOS 文件系统大小写不敏感）。
- 修改产品行为时同步更新对应文档与测试；不得将未经实现或验证的目标写成现有功能。

## 文档索引

| 职责 | 位置 |
| --- | --- |
| 全局原则与硬性约束 | `AGENTS.md` |
| 视觉、布局、字体、组件、交互 | [DESIGN.md](DESIGN.md) |
| 用户产品介绍 | [README.md](README.md)、[README_CN.md](README_CN.md) |
| 桌面功能行为与开发 | [desktop/README.md](desktop/README.md) |
| AI、校验、Provider 与恢复 | [docs/ai-enrichment.md](docs/ai-enrichment.md)、[docs/generation-performance.md](docs/generation-performance.md) |
| 预览、ASR 与 Apple Podcasts | [docs/preview-and-asr.md](docs/preview-and-asr.md) |
| 渲染、格式、许可 | [docs/rendering.md](docs/rendering.md)、[docs/schema.md](docs/schema.md)、[docs/licensing.md](docs/licensing.md) |
| macOS 构建、发布与迁移 | [docs/macos-release.md](docs/macos-release.md)、[docs/migration.md](docs/migration.md) |
| Windows 构建与发布 | [docs/windows-release.md](docs/windows-release.md) |
| 行为回归 | `tests/`、`desktop/tests/` |
