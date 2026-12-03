# M2：静态 HTML 阅读书架

## 输出与组件许可

正常导出的阅读页面适用根 [LICENSE](../LICENSE) 中的生成输出授权，允许授权用户使用和分享页面所需的项目渲染材料；不授予整个应用、后端或独立渲染库的再分发权。视频、字幕、文章及图片的原有权利独立保留。

D3、Markmap、jsx-dom 和 js-yaml 的原有许可证保存在 `src/linkread_desktop/renderers/vendor/`，并嵌入导出的阅读页；第三方声明须随输出保留。修改这些声明也会使派生阅读缓存失效，确保新导出页面使用更新后的 notices。组件与来源清单见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

## 设计约束

- `TranscriptDocument v1.0` 是不可变数据来源，渲染器不修改字幕 JSON。
- 渲染只读取已有数据。全文取自字幕或校对稿，金句可由 `quotes.json` 指定。关键词和解释取自 `concepts.json`，旧文章可显示 `NoteDocument` 中的关键词。摘要和章节可由 `reading.json` 指定。
- 桌面导出使用后端 API 生成单文件 HTML 或 Markdown；`build_site()` 可生成包含首页和文章页的文件夹。
- 字幕和元数据在 HTML 内容区经 `html.escape(..., quote=True)` 转义；不会拼接进 JS 字符串。
- 视频链接由可信视频 ID 重建，拒绝不合法的协议和 ID。
- YouTube 和 B 站在每个正文段落组的开头用原始字幕时间生成链接。桌面打开链接时保留经校验的秒数和分 P。段落时间不进入本地搜索、划词问答、阅读锚点或打印。
- 有已保存译文的文章将译文和原文渲染在同一个字幕索引锚点下。译文、双语、原文三种视图通过 `linkread-lang-view-v1` 保存显示偏好。搜索和打印使用当前视图，切换只使用已归档内容。
- 模板内的 JS 处理搜索、目录、标签切换、主题、字号、复制和本地笔记。搜索展开时，工具栏浮层避开搜索框和匹配操作。目录高亮当前章节，文章开头高亮第一章。HTML 内嵌 CSS/JS，不依赖 CDN 或外部字体。
- 阅读字体应用于标题、正文、简介、摘要和金句。衬线选项优先使用本机 `ui-serif`，按字形回退到 Georgia 等本机拉丁字体与宋体。紧凑、标准和宽松同时调整正文行高与段落间距。
- 桌面内嵌与独立 HTML 共用正文段落排版。从阅读页视口 561 px 起，正文两端对齐并根据段落的 `lang` 启用断字。560 px 及以下靠左。回退段落保留 `reading-paragraph unpolished` 类，与章节标题及其他段落共用左边线，栏外提示线在 520 px 及以下隐藏。
- 封面优先内嵌归档中的本地图片（不超过 1 MiB），否则引用三个白名单图片域名（`i.ytimg.com`、`*.hdslb.com`、`*.mzstatic.com`）上的在线封面；封面加载完成前不可见，加载失败、离线或 8 秒内没有响应时移除。除此之外页面不请求任何网络资源；读取和重建阅读缓存只使用已保存的封面文件和网址。
- 页面只展示阅读内容、实际来源和必要操作；正常校对不显示流程说明，失败回退时保留简短提示。数据版本、字幕片段数等信息留在 JSON 中。明确的本地导出标题后缀仅在展示时去除，显示标题不改变原始数据或笔记存储键。

## API

```python
from linkread_desktop.renderers.html import render_html
from linkread_desktop.renderers.site import build_site
from linkread_desktop.renderers.markdown import render_markdown

html_text = render_html(transcript)
markdown_text = render_markdown(transcript)
count = build_site(source_path, output_dir)
```

## 结构

- `renderers/formatting.py`：时长标签、安全跳转链接、按原文时间顺序分段。
- `renderers/html.py` + `renderers/reader.html` + `renderers/reader.js`：无需网络的单篇阅读器。
- `renderers/site.py` + `renderers/home.html`：生成索引首页及 `pages/<slug>/index.html`。
- `renderers/markdown.py`：带时间戳的 Markdown 转录。

## 静态站和旧仓库的关系

模板取自 `LjyYano/html-library` 的 `bca81c0`。静态书架首页保留原版 CSS，阅读页样式随桌面阅读体验更新。

- `home.html` 取自 [`scripts/build.py` 的 `render_home`](https://github.com/LjyYano/html-library/blob/bca81c0d07a2849c154b3f621cfc92e32df5468b/scripts/build.py#L84)。文章地址使用本地 `pages/<slug>/index.html`，搜索元数据存入 `application/json` 数据块。
- `reader.html`、`reader.js` 和金句卡片样式取自 [《查理·芒格》文章页](https://github.com/LjyYano/html-library/blob/bca81c0d07a2849c154b3f621cfc92e32df5468b/pages/charlie-munger-etf-trap/index.html)。摘要沿用导语、主题行和可选来源说明，桌面与移动端目录和正文标题使用相同序号。
- 思维导图沿用 [`scripts/mindmap.py`](https://github.com/LjyYano/html-library/blob/bca81c0d07a2849c154b3f621cfc92e32df5468b/scripts/mindmap.py) 的画布、Markmap 组件和全屏交互，增加概览与全部展开控制。原版页面使用的 D3 7.9.2、markmap-lib 0.15.5 和 markmap-view 0.18.13 随包分发并内嵌到 HTML，组件许可证在 `renderers/vendor/` 及生成页面中。标题作为纯文本显示。

`build_site()` 生成独立站点，文章按 `pages/<slug>/index.html` 和 `article.json` 保存。将文章发布到 `html-library` 时，按该仓库的构建规则另行准备 `mindmap.md` 等文件。

## 视频目录

桌面应用默认将归档保存在 `~/Library/Application Support/com.yano.linkread/library`，也可通过 `LINKREAD_DESKTOP_LIBRARY` 指定根目录。新归档为纯数据目录：`transcript.json` 是原始字幕，`note.json` 保存分析与校对结果，`manifest.json` 作为已发布归档标记（同时兼容旧归档的 `article.html`）。阅读页 HTML 不再在生成阶段静态落盘，而是在打开阅读、浏览器查看或导出 HTML 时按当前阅读设置动态渲染并缓存为可丢弃的 `.reader.html`；读取、重建阅读缓存和导出仅消费已有数据，不重新调用模型；重新生成走独立任务流程并保留失败前的完整归档。

`CACHE_VERSION = 28` 使已有归档在打开时离线刷新正文语言视图与段落时间链接。已归档文章从首页、书架、快速打开或任务中心进入时共用桌面阅读工作区。窗口从 1180 px 起显示导航、列表和阅读区，960–1179 px 显示列表和阅读区，低于 960 px 使用单栏。未归档的字幕预览始终使用单栏。窗口至少 960 px 宽时，标题栏图标和 ⇧⌘F / Ctrl+Shift+F 可切换纯净模式。切换分栏时，内嵌阅读页通过现有尺寸变化逻辑恢复阅读锚点。

## 思维导图和金句文件

渲染与书架 API 从输入 JSON 的同目录读取 `mindmap.md` 和 `quotes.json`。同名文件优先，例如 `note.mindmap.md`、`note.quotes.json`。生成编排读取视频目录中的已有数据，并将缺失的摘要、导图和金句卡片合并为一次模型调用。没有 `quotes.json` 的旧笔记会使用其中的原句摘录。静态书架 API 的目录扫描跳过文章附属数据、旧 Anki 文件和隐藏目录。

`mindmap.md` 使用一个一级根标题与至少一个分支。模型按大纲顺序给出节点文字和层级，每个分支可有不同深度，最多六层和 80 个分支节点。遇到跳级时，程序使用当前可达的最深标题层级保留该节点。已有导图直接读取归档。初始概览折叠深层细节，支持逐节点展开、Expand all、Fit 与 Fullscreen。

`quotes.json` 的 `cards` 包含按字幕顺序排列的 1–8 张卡片。每张卡片包含 `title`、`start_segment_index`、`end_segment_index`、`front` 和 `back`。字幕索引从零开始，包含区间两端。`front` 是区间内的原句，`back` 附上区间前后各最多两条字幕。`bold` 和 `red` 可选，各填最多两段连续原文。渲染时核对原句和上下文，时间从字幕读取。卡片支持展开、富文本复制和跳转到文稿。

## 摘要和目录

`reading.json` 包含一段 `lead`、可选的 `source_note` 和按顺序排列的 `sections`。每一节填写从零开始的 `start_segment_index`、`title`、简短的 `summary`，以及可选的短标签 `label`。章节序号由模板添加。每篇最多显示六节。没有此文件时，HTML 会从旧笔记提取一段导语，并在全文范围内选取最多六个已有章节作为目录和摘要主题。目录在正文工具栏中以浮层展开。原始逐句字幕和分块笔记可从 JSON 查看。

## 关键词

`concepts.json` 是可选文章数据，包含 `version: 1` 和 `concepts` 数组。新生成的词条保存名称 `term`、级别 `tier`（`core` 或 `related`）及语境解释 `explanation`。读取旧数据时仍接受缺省的解释和有效的可选字幕索引 `segment_index`。

核心关键词按行展示，有解释的相关关键词以双栏展示，阅读区域窄于 620 px 时改为单栏。没有解释的词条显示为词条按钮。没有已保存词条时，从笔记读取关键词，按空白和大小写去重并保留首次出现的词形。没有关键词时省略该标签。

桌面内点击词条会发送关键词和可用的已保存解释，直接发起文章问答。解释可选择并通过划词浮条提问。所有词条都缺少解释时，桌面显示历史文章提示。导出的单文件 HTML 中，点击词条搜索已保存的正文和节目简介，桌面问答按钮、划词浮条和历史提示隐藏。

概念摘录保留匹配原文并高亮显示。长句裁切时保留边缘拉丁词的完整性，并在每个裁切侧标记 `…`。

## 文章 AI 问答

已归档文章在桌面阅读器中可通过 ⌘J / Ctrl+J 开关右侧多轮问答，纯原文归档同样适用。本地生成的推荐问题无需模型调用。点击概念可发问，划词浮条可将选段附到问题或直接请求解释。模型按字幕索引引用，后端校验后回填时间戳与逐字引文，角标和来源点击后跳转并高亮正文。Escape 每次关闭一层，依次处理阅读浮层、问答面板、纯净模式及退出阅读。

对话独立保存在每篇归档的 `.article-chat.json`，原子写入，重新生成时保留，也不参与阅读缓存与书架索引的失效计算。停止会取消当前请求，失败或取消的轮次可保留原问题和附文供重试。独立 HTML 导出只包含已保存的阅读内容和离线阅读工具。

个人高亮与批注独立保存在每篇归档的 `.user-highlights.json`，在归档锁内原子写入，重新生成时保留。时间标签从字幕索引计算。保存后桌面阅读器即时更新，单文件 HTML 显示只读高亮与批注，两个 Markdown 导出模式都包含「我的高亮与批注」。文件变更使阅读 HTML 缓存失效，书架元数据索引继续复用。全文搜索从本地归档读取高亮和批注，跳过云端占位文件。

## 书架元数据

`catalog.json` 保存自动生成的内容分类 `category`、主题标签 `tags`、日期 `date`（YYYY-MM-DD）及 `date_source`。分类标签由已有文章数据生成，与其他缺失的文章数据合并调用；日期完全由程序决定，不让模型猜测。视频有有效发布日期时标记为 `published`，否则使用同源原始字幕的归档日期并标记为 `archived`。日期首次保存后保持不变。

读取时，手工 `video.article.json` 与目录 `article.json` 按字段覆盖自动值，显式空标签数组也有效。生成器不覆盖已有手工元数据或自动目录文件。书架页与单篇 HTML 使用一致的分类，日期来源显示在表格日期的悬浮提示中；原有 Notion 风格表格保留，窄屏可横向滚动查看完整表格。

## Shownotes 与手动阅读标记

`SourceInfo.description` 和 `description_format` 保存原始来源简介，默认 `None` 保持旧文档兼容。`html` 只输出白名单标签与 HTTP / HTTPS 链接；纯文本保留换行并自动链接网页地址。Shownotes 在 Highlights 后显示；在线来源缺少已保存简介时提供原始来源链接，App 还可显式补取。原 Notes 编辑面板移除，但不清理用户已有 localStorage。

App 的 `.source-metadata.json` 来源覆盖层仅更新简介，并核对准确节目 ID；桌面阅读、导出和静态书架共用。`.reading-state.json` 保存 `isRead` 与 `isStarred`，生成成功不等于阅读完成。导出页面与静态书架使用相同来源 key，在同一浏览器来源下共享 `linkread-reading-state-v1` 本地标记；App 持久化状态只作为导出时的初始值，浏览器交互不会回写文件。

## 派生缓存的版本与失效

阅读缓存、书架索引和阅读位置索引均可从归档与阅读位置文件重建。冻结的 sidecar 不包含 Python 源码，修改阅读页渲染算法时提升 `reader_cache.CACHE_VERSION`，修改书架元数据算法时提升 `reader_cache.INDEX_VERSION`，并验证旧缓存可安全失效。重建使用已保存的数据，原始字幕保持不变。

- `.library-index.json` 依据书架元数据代码与相关文件独立失效，阅读模板和脚本更新后仍可复用。书架仅在归档新增或元数据变化时重读字幕和展示信息，通过文件元数据判断是否已有分析和本地封面。冷扫描最多并行处理六篇，归档读取在全库锁外完成。
- 在 macOS iCloud Drive 中，书架和阅读缓存使用文件名、大小、修改时间和文件类型与权限判断归档是否变化。系统逐出或下载占位文件引起的 inode 和 ctime 变化继续复用既有缓存。原生本地资料库额外检查 inode 和 ctime，以识别保留修改时间和文件大小的替换；书架封面始终按大小和修改时间等稳定元数据判断。
- 阅读缓存命中时直接复用已验证的本地 HTML。首次生成时最多并行下载六个需要的占位文件，略过发布标记、旧版 HTML、性能记录及超出内嵌体积限制的封面，完成后复核归档并原子写入派生文件。
- 本机 `.reading-positions-index.json` 按文件大小和修改时间复用首页「继续阅读」所需的摘要；新建和修改的阅读记录最多并行读取六条。遇到损坏的索引时根据保存的阅读位置重建。
