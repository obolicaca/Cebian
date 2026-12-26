# 更新日志 / Changelog

本文件记录 Cebian 的所有重要变更。
All notable changes to Cebian are documented in this file.

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

约定 / Conventions

- 所有新条目先写入 `## [Unreleased]`，发版时再整体落成版本节。
- 已发布的版本节不可修改。
- 每个小节正文先列中文、后列英文；来自 issue 的变更附 `(#编号)`。

- New entries go under `## [Unreleased]` first; they are promoted to a version section at release time.
- Released version sections are immutable.
- Each section lists Chinese bullets first, then English bullets; issue-driven changes link `(#number)`.

## [Unreleased]

## 1.12.4 - 2026-12-26

### 新增 / Added

- VFS `.md` 预览态页内编辑支持实时 Markdown 语法渲染与自由新起行：输入标题（`# `–`###### `）、无序/有序/任务列表、引用（`> `）、分割线（`---`）、围栏代码块以及加粗、斜体、删除线、行内代码、链接与图片时实时转换并保持光标位置，兼容中文输入法，支持点击任意块间空白或文末直接新起空行、任务复选框点击勾选、标题回车起新段、块首退格降级及空文件直接点击编辑。
- Magpie 模型思考档位支持全协议与自定义地址自动发现与冷启动同步：拉取 `/v1/models` 声明的 `reasoning_levels`（含 `none`、缺省档位、`xhigh`/`max`/`ultra` 与显式空数组 `[]`）按端点隔离缓存，对话发请求前自动补齐目录并夹取至合法档位；上游返回「模型未开通（`product is not activated`）」时给出清晰的中文/英文提示并保留原始详情。
- 联网搜索新增「搜狗」与「搜狗微信」两个默认内置搜索引擎，支持在对话 `web_search` 工具与网页划词工具栏搜索中使用；划词搜索与设置页的搜索引擎顺序及开关保持联动，搜索微信公众号内容时优先使用已启用的「搜狗微信」。

- VFS `.md` in-preview editing now supports live Markdown syntax rendering and free-form new lines: typing headings (`# `–`###### `), bullet/ordered/task lists, blockquotes (`> `), thematic breaks (`---`), fenced code blocks, and inline bold, italic, strikethrough, code, links, and images converts in real time while preserving caret position and IME composition, with click-between-blocks / end-of-doc new paragraphs, clickable task checkboxes, Enter-after-heading new paragraphs, Backspace block downgrade, and direct editing on empty files.
- Magpie thinking-level auto-discovery now supports custom URLs, all Magpie protocols, and background cold-start sync: declared `reasoning_levels` (including `none`, sparse tiers, `xhigh`/`max`/`ultra`, and explicit empty arrays `[]`) are cached per endpoint and clamped before sending; upstream "product is not activated" errors now display a clear localized hint alongside the raw error details.
- Added "Sogou" and "Sogou WeChat" as built-in default web search engines for both the chat `web_search` tool and page selection toolbar search; selection search now follows the engine order and enabled state configured in Settings and prefers the enabled "Sogou WeChat" engine for WeChat Official Account queries.

### 变更 / Changed

- 重构对话页 Shell 工具卡片（`ShellToolCard`）与普通工具卡片（`ToolCard`）的视觉与排版：折叠态统一收束为极简单行命令/工具栏，不再在折叠态下方额外平铺产物文件条或变更计数徽章；展开态统一展示命令、复用主题图标的文件预览与轻量化下载行、全部变更文件列表与一键撤销、以及 `stdout` / `stderr`。

- Redesigned chat Shell tool cards (`ShellToolCard`) and standard tool cards (`ToolCard`): collapsed cards now stay a single clean header row without extra artifact strips or change-count badges underneath; expanded cards unify command, themed file preview/download rows, the full changed-files list with one-click undo, and `stdout` / `stderr`.

### 修复 / Fixed

- 修复 VFS `.md` 预览态页内编辑换行输入后点击空白处失焦导致内容反复重复追加的问题，确保分块提交后非焦点块 DOM 与最新分块结果严格同步。
- 修复 VFS HTML 预览编辑在同内容回声下吞掉后续更新、使用元素选取器污染用户 HTML 文件以及快速切换视图丢失防抖编辑的问题；修复 CSV/TSV 表格编辑在输入法组合态回车误提交、多行单元格丢失换行以及结构化预览划词误跳源码视图的问题。
- 修复全仓下载文件（VFS 预览页、资料库、工具卡片、图片预览、备份等）在 macOS Chromium / Vivaldi 下保存对话框显示随机 UUID 且丢失扩展名的问题：统一在 `lib/browser/downloads.ts` 优先使用 `showSaveFilePicker`（支持异步内容提供器保住用户手势，且不限制 `types` 避免系统改写扩展名），在降级与后台/远程下载路径补充 `onDeterminingFilename` 文件名强化，并将 Skills / Prompts / Memory / 会话导出收敛到统一保存链路以兼容 Firefox。

- Fixed VFS `.md` in-preview editing repeatedly duplicating newly entered lines on blur by keeping non-focused editable block DOMs strictly synced with the latest split blocks after commit.
- Fixed VFS HTML preview editing swallowing subsequent updates after identical echoes, element picker overlays polluting saved HTML files, and losing debounced edits on quick view switches; fixed CSV/TSV cell editing committing during IME composition, stripping newlines in multiline cells, and structured previews jumping to source view when dragging a text selection.
- Fixed downloaded files across the extension (VFS preview, Library, tool cards, image preview, backups, etc.) showing a random UUID and losing their extension in the macOS Chromium / Vivaldi save dialog: `lib/browser/downloads.ts` now prefers `showSaveFilePicker` with async content providers (preserving user activation and omitting `types` so macOS never rewrites extensions), reinforces filenames via `onDeterminingFilename` on fallback/background/remote downloads, and unifies Skills / Prompts / Memory / session exports with Firefox fallback support.

## 1.12.3 - 2026-12-20

### 新增 / Added

- VFS 文件管理器支持预览内直接编辑：HTML / Markdown 预览点击即改（HTML 编辑态加载禁脚本干净副本，普通点击放光标、Ctrl/Cmd+点击开链接；Markdown 保留 frontmatter，数学 / 内嵌 HTML 块提示到源码视图改），CSV 预览支持单元格编辑与增删行，纯文本 / 代码文件直接可编辑；JSON / YAML / SVG 点击预览跳到可编辑源码视图；图片 / 视频 / PDF / 附件快照保持只读；Firefox 的 HTML 预览退化为源码编辑。
- VFS 文件编辑自动保存：停手 1 秒自动落盘，Ctrl/Cmd+S 立即保存，切换 / 隐藏 / 关闭时兜底保存，页头显示保存状态；文件被外部修改时无未保存改动则静默刷新，有未保存改动弹冲突确认（加载最新 / 保留我的）。
- VFS 文件内容区支持划词工具条：与网页版同一套动作与配置（复制 / 解释 / 翻译 / 总结 / 引用 / 搜索 / 对话 / 收藏），HTML 预览沙箱内划词经中继同样可用；引用与对话携带 VFS 文件路径上下文，收藏新增 vfs 来源（记录文件路径，点击跳回该文件，老收藏不受影响）；目录与页头划词不弹。
- 侧边栏 @ 引用 VFS 文件管理器标签页时直接携带文件正文（不再是「正文不可用」），点击引用胶囊可打开对应 VFS 文件。
- VFS 文件管理器标签页支持输入框指针选取：在 VFS 页面内悬停高亮并点击元素即可生成元素附件（选择器 / 路径 / 属性 / 文本），Esc 或再次点击按钮取消；点击 HTML 预览 iframe 可进入沙箱内部选取元素，坐标换算回宿主视口。
- VFS 文件管理器标签页支持侧边栏截图：捕获 VFS 页可见区或框选区域后在页内打开与网页一致的标注编辑器，应用后图片进入输入框附件；整页长截图对 VFS 目标禁用并说明原因，网页截图行为不变。

- The VFS File Manager now supports in-preview editing: click to edit HTML / Markdown previews (HTML editing loads a script-free clean copy — plain clicks place the caret, Ctrl/Cmd+click opens links; Markdown keeps frontmatter intact and points math / raw-HTML blocks to the source view), CSV previews support cell editing plus adding/removing rows, and plain-text / code files are directly editable; clicking JSON / YAML / SVG previews jumps to the editable source view; images / videos / PDFs / attachment snapshots stay read-only; on Firefox, HTML previews fall back to source editing.
- VFS file edits autosave: changes are written 1 second after you stop typing, Ctrl/Cmd+S saves immediately, switching / hiding / closing flushes pending edits, and the header shows save status; external file changes refresh silently when there are no unsaved edits, or prompt a conflict dialog (load latest / keep mine) otherwise.
- The VFS file content area now shows the selection toolbar: the same actions and configuration as webpages (copy / explain / translate / summarize / quote / search / chat / favorite), including selections inside the HTML preview sandbox via relay; quotes and chats carry the VFS file path as context, and favorites gain a new vfs source kind (recording the file path so clicking jumps back to the file; existing favorites are unaffected); selections in the directory list or header do not trigger it.
- @-mentioning a VFS File Manager tab in the sidebar now includes the file body directly (no longer "body unavailable"), and clicking the reference pill opens the corresponding VFS file.
- The composer's element picker now works on VFS File Manager tabs: hover to highlight and click an element inside the VFS page to attach it (selector / path / attributes / text), with Esc or a second button click to cancel; clicking an HTML preview iframe enters the sandbox to pick inner elements, with coordinates translated back to the host viewport.
- Sidebar screenshots now work on VFS File Manager tabs: capture the visible VFS page or a selected region, annotate in the same in-page editor as webpages, and apply the result as a composer image attachment; scrolling full-page capture is disabled for VFS targets with an explanation, and webpage capture behavior is unchanged.

### 变更 / Changed

- 设置页文件编辑器的自动保存防抖从 500ms 调整为 1 秒，与 VFS 文件编辑共用同一保存管线。

- The settings file editor's autosave debounce changed from 500ms to 1 second, sharing the same save pipeline as VFS file editing.

### 修复 / Fixed

- 修复 VFS 划词「收藏」报「资料库操作失败」、以及「总结 / 翻译 / 解释 / 对话」后「在侧边栏继续」报「无法打开标签页」的问题：VFS 文件来源的收藏与侧边栏会话交接在 Chrome / Vivaldi 真实环境验证通过。
- 修复窄窗口下划词工具条溢出视口、「对话 / 收藏」点不到的问题：视口变化时工具条与结果 / 对话卡片自动重排并夹取在视口内，卡片宽度随窄视口收窄。
- 修复 Windows Vivaldi 下 Shift+Enter / Ctrl+Enter 在输入框被当成发送的问题：Enter 修饰键兜底扩展到所有平台，换行与发送行为与 macOS 一致。

- Fixed VFS selection "Favorite" failing with a library error and "Continue in sidebar" after summarize / translate / explain / chat failing to open the sidebar: VFS-sourced favorites and sidebar handoff now work, verified against real Chrome / Vivaldi profiles.
- Fixed the selection toolbar overflowing the viewport in narrow windows where "Chat / Favorite" became unclickable: the toolbar and result / chat cards reposition on viewport changes and clamp inside the viewport, and cards shrink to fit narrow viewports.
- Fixed Shift+Enter / Ctrl+Enter sending instead of inserting a line break in the composer on Windows Vivaldi: the Enter modifier-key fallback now applies on all platforms, matching macOS behavior.

## 1.12.2 - 2026-12-19

### 新增 / Added

- 新增内置虚拟 Shell 沙箱（`run_shell`），在 Chrome、Edge 与 Firefox 三端均可以当前对话的虚拟工作区（`/workspaces/<sessionId>`）为默认目录、配合独立内存 `/tmp` 运行 `grep`、`rg`、`jq`、`awk`、`sed`、`diff`、`sort`、`uniq`、`find`、`gzip` 等 Unix 管道与文本批处理命令；不访问宿主机文件系统且不新增扩展权限，基于 AST 接入三档审批策略（`ask`、`assist`、`full`）并在只读通道强制启用底层只读锁，非 0 退出码正常返回，超长输出自动溢写至工作区 `.shell-outputs/` 日志。
- 为对话中的 `run_shell` 新增专属终端工具卡片：折叠态展示状态、`$ <命令>`、非 0 退出码徽章与耗时，展开后分区展示命令、工作目录、`stdout` 与高亮 `stderr` 并支持一键复制；卡片下方提供产物预览与下载栏、工作区变更文件徽章（`+` 新增、`~` 修改、`-` 删除）及写时复制「一键撤销」检查点（支持后续改动冲突检测与覆盖确认）。
- 新增 Cebian 专属内置管道命令（`office2txt`、`pdf2txt`、`emit`）与会话级 Shell 上下文持久化：可在管道中直接提取工作区 Office 与 PDF 文档文本并置顶关键产物文件，同一对话连续调用自动保持 `cwd` 目录与 `export` 环境变量，并可在工作区终端中一键重置沙箱状态。
- 无人值守定时任务与 URL 自动任务支持在既有任务审批策略下调用只读 `run_shell`（如 `diff`、`jq`、`grep`）进行网页快照对比与提取分析，写或删命令按任务的审批档位处理并展示清晰命令预览。
- 在 VFS 文件管理器任意目录新增底部可拖拽高度的「终端抽屉」（对话文件夹内与该对话共用终端，其他目录使用独立终端，打开时自动进入当前目录）（支持工具栏开关、上下键命令历史、工作区 Tab 路径补全、`Ctrl+C` 中止、一键重置沙箱、输出中的可点击工作区路径链接以及写操作后自动刷新文件列表），同时在对话终端卡片新增「在工作区终端打开」跳转按钮并自动预填命令。
- 虚拟 Shell 支持全局读写整个虚拟文件系统：可用绝对路径（如 `/uploads`、其他对话工作区或 `~/.cebian/skills`）读写工作区以外的文件，例如直接用命令把文件装进技能目录；AI 执行此类命令按审批档位处理，终端可直接操作并 `cd` 到任意目录。根目录、`/home`、`~/.cebian` 及其 skills / prompts / memories、`/workspaces`、`/uploads`、`/tmp` 与各对话工作区根目录等系统初始目录本身禁止删除、改名或覆盖（其内部文件可正常增删改）。
- 虚拟 Shell 支持 `curl` 与 `wget` 联网（HTTP/HTTPS，不携带浏览器 Cookie，单次响应上限 16 MB）：AI 执行联网命令按审批档位处理（「严格只读模式」下禁止），终端可直接使用。
- 在「设置 → 对话」新增「虚拟 Shell 沙箱」分组，可一键开关沙箱（同步控制工具声明与系统提示词）、切换「读写模式」或「严格只读模式」，并展开查看隐私边界与内置命令速查；配置纳入备份与恢复，提供简体中文、繁体中文与英文三语文案。
- 支持 1 至 3 栏并排独立多模型 AI 侧边栏：点击左上角 `+` 菜单可新建对话或在左侧新增分栏，点击分栏以侧边主题色细边框高亮当前栏，支持直接拖拽栏头换位、拖拽分割线调宽（最小 280px、双击恢复等宽）、栏内独立历史列表防重复打开与「在新分栏打开」、网页划词与悬浮球按当前激活栏优先投递（侧边栏关闭时回落最右侧主栏）、展开/返回独立标签页完整承接布局，以及 `Alt+1/2/3`、`Alt+N`、`Alt+W`、`Esc` 快捷键。
- 在「设置 → 对话」新增「关闭侧边栏时」策略，可配置关闭侧边栏后运行中的对话任务默认在后台继续执行，或立即中断（自动任务始终不受影响）。

- Added a built-in virtual Bash sandbox (`run_shell`) across Chrome, Edge, and Firefox, rooted in the current conversation's virtual workspace (`/workspaces/<sessionId>`) with an ephemeral in-memory `/tmp`, supporting Unix pipelines and text utilities (`grep`, `rg`, `jq`, `awk`, `sed`, `diff`, `sort`, `uniq`, `find`, `gzip`, and more); never touches the host OS filesystem and needs no new permissions, integrates AST-based three-tier approval (`ask`, `assist`, `full`) with a runtime read-only filesystem lock, returns non-zero exit codes normally, and automatically spills oversized output to `.shell-outputs/` logs.
- Added a dedicated terminal tool card for `run_shell` in chat: the collapsed header shows status, `$ <command>`, non-zero exit badge, and duration, while expanding reveals the command, working directory, `stdout`, and highlighted `stderr` with one-click copy; the card also displays an artifact preview and download bar, workspace changed-file badges (`+` created, `~` modified, `-` deleted), and one-click Copy-on-Write undo checkpoints with conflict detection and overwrite confirmation.
- Added Cebian built-in pipe commands (`office2txt`, `pdf2txt`, `emit`) and persistent session shell context: pipe extracted text from workspace Office and PDF files directly into Unix commands, pin key output files to chat cards, preserve `cwd` and `export` environment variables across consecutive calls in the same conversation, and reset sandbox state in one click from the workspace terminal.
- Enabled read-only `run_shell` snapshot analysis (`diff`, `jq`, `grep`) in unattended scheduled and URL automatic tasks under existing task approval policies, while mutating commands follow the task approval mode with clear command previews.
- Added a resizable Terminal Drawer to every folder in the VFS File Manager (sharing the conversation terminal inside a conversation folder, using a standalone terminal elsewhere, and starting in the current folder) (toolbar toggle, command history via arrow keys, Tab path completion, `Ctrl+C` cancel, one-click sandbox reset, clickable workspace path links, and automatic file-view refresh on workspace mutations), plus an "Open in workspace terminal" handoff button on chat `run_shell` cards that opens the drawer with the command pre-filled.
- The virtual shell can now read and write the whole virtual file system: use absolute paths (such as `/uploads`, other conversation workspaces, or `~/.cebian/skills`) to work with files outside the workspace, for example installing a skill with a single command. AI commands that touch such paths follow your approval mode, while the terminal can use them directly and `cd` anywhere. System directories themselves (`/`, `/home`, `~/.cebian` and its skills / prompts / memories folders, `/workspaces`, `/uploads`, `/tmp`, and each conversation workspace root) can never be deleted, renamed, or replaced, though files inside them can be edited freely.
- The virtual shell can now reach the network with `curl` and `wget` (HTTP/HTTPS without browser cookies, up to 16 MB per response): AI commands that use them follow your approval mode (blocked in strict read-only mode), and the terminal can use them directly.
- Added a Virtual shell sandbox panel under Settings → Chat to toggle the sandbox on or off (keeping tool declarations and system prompt guidance in sync), switch between Read & write and Strict read-only modes, and expand the privacy boundary and built-in command reference; settings participate in backup and restore with English, Simplified Chinese, and Traditional Chinese localization.
- Added an independent 1–3 pane side-by-side multi-model AI sidebar: use the top-left `+` menu to start a new chat or open a new pane on the left, click any pane to highlight it with a theme-colored side border, drag pane headers directly to reorder, resize split dividers (280px minimum, double-click to equalize), browse per-pane embedded history with duplicate-open protection and “Open in new pane”, route webpage selection actions and floating ball deliveries to the active pane (falling back to the rightmost main pane when closed), carry the full layout across Expand/Return tab handoffs, and navigate with `Alt+1/2/3`, `Alt+N`, `Alt+W`, and `Esc`.
- Added a “When closing the sidebar” setting in Settings → Chat to keep running chats in the background by default or stop them immediately (automatic tasks are always exempt).
- 「设置 → 外观」新增 6 套低饱和主题风格（经典默认、苹果黑白灰、护眼羊皮纸、磨砂玻璃、雾感石板蓝、鼠尾草灰绿），全部支持浅色、深色与跟随系统，全仓 12 组语义色阶（含警示、媒体/采集胶囊、全量语法高亮与阴影/遮罩）均达 WCAG AA+/AAA 对比度并实时同步生效于侧边栏、独立设置页、文件浏览器、用户授权页、网页悬浮球、划词工具条、内联结果卡与截图图片编辑器；磨砂玻璃主题支持 `prefers-reduced-transparency` 降级与独立清晰边框。
- 对话输入框 `/` 菜单整理为「指令」与「技能」两栏，内置系统指令（`new`、`clear`、`compact [保留重点]`、`prune`、`exit`）与自定义提示词同归「指令」下并采用绿色内联胶囊样式，支持在输入框中悬停图标一键移除或回车 / 发送执行。
- 上下文压缩新增 80% 主动提醒卡片与可展开的压缩结果卡片：达到阈值时可选择「立即压缩（可填保留重点）」「仅轻量瘦身」或「暂不压缩」，接近 92% 硬安全线自动兜底；结果卡片展示前后 Token 对比、节省比例、耗时、结构化摘要与归档索引，并支持「补充重点重新压缩」。
- 悬浮球与图标随 Cebian 浅色 / 暗色 / 跟随系统主题自动切换，暗色主题下使用专属暗底暖橙图标与深色胶囊样式。
- 悬浮球翻译面板在未翻译时支持先切换阅读模式，并通过底部的「开始翻译」「暂停翻译」「继续翻译」和「显示原文」控制整页翻译流程。
- 对话网页的「用此页继续」改为书签按钮。在资料库「收藏」中按「网页」筛选，点击名称打开网页，点击来源返回原对话。
- 悬浮球用绿点表示 Agent 正在操作当前标签页，橙点表示等待批准或回答。关闭侧栏后仍可查看，在「设置 → 页面交互 → 悬浮球」中可单独关闭提示。
- 对话网页和历史记录用绿点标记正在操作的网页和运行中的任务，用橙点提示等待批准或回答。Agent 刷新网页时会等待加载完成。悬停历史记录入口可查看后台任务数量。「设置 → 外观」可关闭运行绿点。
- 拖动排队消息左侧的六点手柄，或聚焦手柄后按上下方向键，可调整发送顺序。新顺序同步到同一对话的其他窗口，已插入当前任务的消息保持原位。
- 在「设置 → 对话 → 联网搜索」中，拖动引擎左侧的六点手柄或聚焦后按上下方向键，即可调整尝试顺序。停用的引擎也能移动，首选始终是排在最前的已启用引擎。
- 网页翻译和划词翻译列表显示翻译方式和模型或服务名称。「工具条操作 → 搜索」可选择 AI 搜索或直接打开搜索引擎。
- 在「工具条操作 → 翻译」中为划词翻译选择 AI 模型或翻译服务，设置翻译方向，或在结果框中仅为本次选文切换来源。划词工具条设有独立的网站规则区，关闭工具条后所有相关设置置灰，重新开启时保留原配置。
- 悬浮球的翻译面板支持切换翻译服务、选择独立模型，也可为已配置的自定义提供商添加模型。选择会同步到网页翻译设置。
- 悬浮球和网页翻译设置可搜索并同步选择原文语言和目标语言，默认自动识别原文，翻译为插件界面语言。
- 10 家免配置翻译服务中，8 家支持多语言翻译，有道和 360 支持英语与简体中文互译。
- 网页翻译支持预览双语译文样式。「仅译文」下可手动开启单词学习，按手动选择或自动识别的原文语言在译文中穿插原文词汇，查阅语境释义、听发音或将原句带到侧边栏追问。
- 在「页面交互 → 悬浮球快捷操作」中点击操作进入独立编辑页，可修改内置操作的按钮文本，设置网页翻译、翻译缓存、标签页分类及各操作的快捷键和生效范围。关闭「悬停展开快捷操作」后，延迟设置、操作列表和已绑定的快捷键会停用。列表显示已绑定的快捷键，在「悬浮球快捷操作」列表下方可直接设置悬浮球生效及排除规则。
- 悬停网页悬浮球可将总结和要点追加到当前对话，在原网页切换双语或仅译文，并按主题或域名整理当前窗口的标签页。可在「设置 → 页面交互」调整外观、快捷键、网站范围和自定义操作。关闭悬浮球后，相关设置置灰，重新开启时保留原配置。
- 在「设置 → 外观」中可为对话里的文件和文件夹选择六种图标，默认使用分层线框。工作区链接跟随网页链接样式，长名称从中间省略，悬停可查看完整路径。
- 点击输入框中的资料库文件、图片、文件夹、技能或提示词，可查看对应的原件。提示词预览保留模板变量。
- 本地附件支持临时预览和逐层浏览文件夹。可选择保存位置、修改名称，将单个文件或整个文件夹保存到资料库。同名文件可确认覆盖，部分失败时可重试。
- 图片编辑器顶部工具栏新增「保存到资料库」。可将当前画面保存为 PNG，继续编辑后再用 ✓ 将另一个版本应用到对话附件。

- Added 6 low-saturation theme styles in Settings → Appearance (Classic Default, Apple Mono, Parchment, Frosted Glass, Mist Slate, and Sage Green), each calibrated across Light, Dark, and System modes to WCAG AA+/AAA contrast (including warning, media/capture pills, complete syntax highlighting, overlays, and Shadow DOM surfaces) and syncing live across the sidebar, standalone Settings, VFS browser, permission page, floating ball, selection toolbar, inline action cards, and screenshot image editor, with reduced-transparency fallbacks for Frosted Glass.
- Reorganized the chat `/` menu into Commands and Skills sections, placing built-in system commands (`new`, `clear`, `compact [focus]`, `prune`, `exit`) alongside custom prompts under Commands and rendering selected commands as removable inline green pills in the composer before executing on Enter or Send.
- Added an interactive 80% compaction prompt bar and expandable compaction report cards: choose Compact now (with optional focus), Light prune, or Not now at the threshold with an automatic 92% safety net, and expand any compaction card to inspect before/after tokens, savings percentage, duration, structured summary, archived originals, or re-compact with a new focus.
- The floating button and its icon now follow Cebian’s light, dark, and system theme preference, using a dedicated dark capsule and icon in dark mode.
- The floating button’s translation panel lets you pick a reading mode before translating and control page translation with Start, Pause, Resume, and Show original buttons at the bottom.
- Bookmark a page from the conversation with the button that replaces “Continue with this page”. Filter favorites by Webpage in the library, click the title to open the page, or click its source to return to the chat.
- A green dot on the floating ball means the agent is working in this tab. An orange dot means it needs your approval or answer. These indicators work with the side panel closed and have a separate switch in Settings → Page interaction → Floating ball.
- Green dots mark pages the agent is using and running tasks in history. Orange dots indicate a pending approval or question. When the agent reloads a page, it waits for the page to finish loading. Hover over History to see background task counts. Hide green dots in Settings → Appearance.
- Drag the six-dot handle beside a queued message or focus it and press the up or down arrow key to change the sending order. The new order syncs across windows showing the same conversation. Messages already steering the current task stay in place.
- In Settings → Chat → Web search, drag an engine’s six-dot handle or focus it and use the up and down arrow keys to change the search order. You can move disabled engines too. The first enabled engine is preferred.
- Page and selection translation rows show the translation method and model or service. Choose AI search or open a search engine directly under Toolbar actions → Search.
- Choose an AI model or translation service and direction under Toolbar actions → Translate, or switch sources for just the current selection in the result card. The selection toolbar has a dedicated website rules section. Turning the toolbar off disables its settings and preserves your preferences.
- Switch translation services, pick a dedicated model or add a model to a configured custom provider from the floating button. Your selection syncs with web translation settings.
- Search and select source and target languages in the floating button or Settings. By default, Cebian detects the source language and translates into the extension language.
- Eight keyless services support multiple languages. Youdao and 360 translate between English and Simplified Chinese.
- Preview bilingual translation styles or opt into vocabulary learning in translation-only mode. Study words from the selected or detected source language in context, check their meanings, hear pronunciation, or draft a follow-up in the sidebar.
- Open a shortcut in Page interaction → Floating ball shortcuts to rename built-in buttons and edit web translation, caching, tab grouping, keyboard bindings and per-action website rules. Turning off “Show shortcuts on hover” disables the delay, action list and key bindings. Bound keys appear in the list. Edit website rules directly below the floating ball shortcut list.
- Hover over the floating button to send summaries and key points to the current chat, read a page in bilingual or translation-only mode, or group tabs in the current window by topic or domain. Customize appearance, shortcuts, site rules and actions in Settings → Page interaction. Turning off the floating button disables its settings and preserves your preferences.
- Choose from six file and folder icon styles in Settings → Appearance, with Layered outline selected by default. Workspace links follow the web link style, shorten long names in the middle, and show the full path on hover.
- Click a library file, image, folder, skill or prompt in the composer to preview the original. Prompt previews show the template variables.
- Preview local attachments and browse nested folders. Choose a destination and name to save a file or a whole folder to the library. Confirm replacements for existing files and retry partial uploads.
- Use Save to library in the image editor’s top toolbar to save the current image as a PNG. Keep editing and use ✓ to apply a different version to the chat attachment.

### 变更 / Changed

- 优化本地与 WebDAV 备份恢复体系：将悬浮球停靠位置与浏览器 MCP（WebMCP 开关/允许站点白名单与扩展 MCP 源）纳入普通设置迁移；自动省略未改动的内置默认技能并在恢复时防止旧备份反向降级新版默认技能，同时在覆写技能时撤销本机旧权限授权。
- 精简备份包体积并清理跨环境脏数据：工作区备份严格过滤已删会话的孤儿目录与内部 `.context-archive` 压缩归档；自动任务支持选择是否附带历史执行记录（「完整备份」默认仅留任务规则），导出阶段自动清理孤儿草稿确认、过期一次性调度与运行态字段；导出与恢复双端清洗 `memorySettings.followUpEpoch` 及会话网页记录中的旧 `tabId` / `boundTabId`。
- 升级「创建备份」与「恢复预览」弹窗：支持在自定义备份中按需选择是否包含 OAuth 登录 Token，清晰区分「导入即用」的长期凭据与「可能需重登」的 OAuth / 会话级凭据；恢复预览补齐资料库、自动任务、工作区文件与非敏感凭据分类统计。
- 提升全部 6 套主题（浅/深共 12 组）下对话页与辅助文字清晰度：移除已回答提问卡（`AskUserBlock`）与已决策权限卡（`PermissionRequestBlock`）整卡 `opacity-60` 叠灰，改为柔和淡色只读卡片与淡色主题底纹已选按钮（保持主题色文字清晰可见且明确表示不可再操作，交互态提问卡始终提供自由补充输入框），加深全主题 `--muted-foreground` 与代码注释对比度至 WCAG AAA 级，并优化浅色模式字体渲染及思考过程、工具卡片、引用块和底部折叠条文字层级。
- 统一审批规则：不再按 AI 使用的是文件工具还是命令行区分，改为按操作类别判断。「请求批准」下除查看外都需批准；「帮我批准」下只有删除（含文件工具覆盖已有文件、无法预先看懂的命令）需要批准，其余如工作区内外写入、联网、网页操作、外部工具都自动通过（采用「帮我批准」的自动任务同样适用）；「完全访问」全部自动。「总是允许」改为在当前对话内对同一类操作生效（联网按网站、外部工具按服务、其他浏览器能力按工具区分），修复了同一工具换参数仍反复弹卡的问题，AI 文件工具与命令行共用同一份系统目录保护名单。

- Improved local and WebDAV backup/restore for seamless upgrades and cross-browser migration: included floating ball position and Browser MCP configuration (WebMCP toggle/allowed origins and extension MCP sources) in general settings; automatically omit unmodified built-in skills on export, prevent older backups from downgrading newer built-in skills on restore, and revoke stale local skill grants when skill files are replaced.
- Reduced backup bloat and stripped environment-specific state: filtered deleted sessions' orphaned workspaces and internal `.context-archive` dumps from workspace backups; made automatic task run history optional (full backup now keeps task rules cleanly by default) while pruning orphaned draft confirmations, expired one-time schedules, and transient run fields; scrubbed `memorySettings.followUpEpoch` and stale session `webPages` `tabId` / `boundTabId` on both export and restore.
- Upgraded Create Backup and Restore Preview dialogs: added an optional toggle for OAuth login tokens with clear messaging distinguishing ready-to-use long-lived credentials from OAuth / session-scoped logins, and added full category statistics (Library, automatic tasks, workspace files, and non-sensitive credential breakdowns) to the restore preview.
- Improved chat and theme text legibility across all 6 theme presets (12 light/dark combinations): replaced whole-card `opacity-60` washout on settled ask-user and permission cards with recessed read-only surfaces and soft theme-tinted selected option pills that keep theme-colored text crisp while indicating locked choices (and always provide the free-text reply box on interactive ask-user prompts), raised `--muted-foreground` and syntax comment contrast to WCAG AAA levels, limited `-webkit-font-smoothing: antialiased` to dark mode for crisper light-mode rendering, and strengthened text hierarchy in thinking blocks, tool cards, blockquotes, and composer disclosures.
- Unified approval rules: approvals now depend on the kind of operation instead of whether the AI uses file tools or the shell. Ask requires approval for everything except viewing; Assist only asks before deletions (including file-tool overwrites of existing files and commands that cannot be understood in advance) and automatically approves writes inside or outside the workspace, network access, page actions, and external tools; Full access approves everything (automatic tasks using Assist follow the same rules). "Always allow" now covers the same kind of operation for the rest of the conversation (network per site, external tools per service, other browser abilities per tool), fixing cards that kept reappearing when the same tool was called with different arguments, and AI file tools and shell commands share one protected system directory list.
- 统一重构整个「设置中心」（外观、AI 提供商、MCP、对话、页面交互、提示词、技能、记忆、数据、关于及所有子编辑页）与全插件模态弹窗、确认框、下拉菜单及用户授权页为一致的 macOS 分组呼吸卡片体系，精简语言说明文案，统一滑杆数值胶囊、药丸单选组与小圆角克制层级，保留 100% 原有设置与交互能力；文件图标强调色、代码高亮与拖拽指示线随当前主题自适应。
- 上下文压缩升级为水线微压缩前置、高保真头尾序列化、8 段结构化账本与关闭冗余深度思考的并发分块归约，并将被折叠的大工具输出与压缩前历史自动归档至会话工作区以支持后续按需回查；「设置 → 对话 → 上下文压缩」新增触发方式（提醒我确认 / 静默自动压缩）与自动微压缩开关。
- 新对话欢迎页的「整理我的标签页」改为直接按悬浮球的标签页分类设置分组当前窗口标签页并支持撤销；悬浮球的「总结当前页面」与「提取页面要点」改为向侧边栏 Agent 发送标准提示词，完整启用读页等工具能力。
- 保存附件、上传文件和上传文件夹时，目录选择框与资料库筛选框样式统一。保存时可直接采用建议名或确认覆盖同名文件。
- 图片预览区改用与浅色聊天页一致的浅灰色背景。
- 图片编辑器的画布上下使用相同的分割线，标题与底部图片信息的字号统一。
- 悬浮球将学习语言和原文比例放在同一组，缩短比例滑条，并提供选择学习模型的提示入口。
- 悬浮球的翻译服务移至阅读模式下方，新增地球图标，与单词学习选项对齐。
- 悬浮球与设置页同步保存阅读模式、单词学习开关、学习语言和原文比例，换页或重启浏览器后沿用上次选择。
- 悬浮球和设置页将免配置翻译服务合并为一组，服务名称和分组标题省去语言方向后缀。
- 网页翻译优先处理首屏，免费服务继续翻译已加载的正文。AI 和官方云服务可选择翻译已加载全文。阅读中可直接切换双语对照和仅译文。
- 下拉框的选中标记与审批菜单使用同款对号，统一线条和颜色。
- 在「页面交互」里，划词工具条和悬浮球的操作都可通过左侧手柄拖动排序，或聚焦手柄后按上下方向键调整顺序。右侧三点菜单可编辑操作、删除自定义操作。

- Unified the entire Settings hub (all 10 sections and sub-editors), dialogs, alert dialogs, popovers, dropdown menus, and the permission page into a cohesive macOS-style inset grouped card system with concise descriptions, consistent chip radios, tabular slider value badges, and subtle small radii while preserving every existing option; file icon accents, syntax highlighting, and drag drop indicators now adapt to the active theme.
- Upgraded context compaction with zero-cost watermark micro-compaction, head/tail serialization, an 8-section structured ledger, parallel chunk reduction with thinking disabled, and automatic session-workspace archiving for on-demand recall; added trigger mode (Ask before compacting / Compact automatically) and auto micro-compaction controls in Settings → Chat → Context compaction.
- “Organize my tabs” on the new-chat welcome screen now directly groups tabs in the current window using the floating button’s tab-grouping settings with undo support; “Summarize this page” and “Extract key points” on the floating button now send standard prompts to the sidebar agent with full tool access.
- Destination menus for saving attachments and uploading files or folders now match the library filters. When saving, choose a suggested name or confirm overwriting the existing file.
- The image preview now uses the same light gray background as the chat in light mode.
- The image editor now has matching dividers above and below the canvas. The title and image details use the same font size.
- The floating button groups the learning language and original text percentage together, with a shorter slider and a prompt to choose a model.
- The floating button now shows the translation service below the reading mode selector, with a globe icon aligned with the vocabulary learning option.
- The floating button and Settings now share the reading mode, vocabulary learning toggle, learning language and original text percentage across pages and browser restarts.
- The floating button and Settings group keyless translation services together and omit language pairs from service names and headings.
- Web translation prioritizes visible text. Free services continue through loaded content. AI models and cloud APIs offer an option to translate all loaded text. Switch between bilingual and translation-only views while reading.
- Dropdowns now use the same checkmark shape and color as the approval menu.
- Reorder selection toolbar and floating button actions by dragging the handle or focusing it and pressing the arrow keys. Use the three-dot menu to edit actions or delete custom ones.

### 修复 / Fixed

- 修复在对话表格中划词点击「引用」「复制 Markdown」或「收藏」时因缺少表头行而输出原始 `<table class="...">` HTML/CSS 代码的问题：单格划词直接输出干净文本与行内 Markdown，跨格/多行局部划词输出规范 Markdown 表格行，完整选中含表头表格输出标准 GFM Markdown 表格；同时清理 Markdown 渲染表格/列表等元素上泄露的 `node="[object Object]"` DOM 属性。
- 修复任务运行中切换到「完全访问」不立即生效、本轮剩余工具调用仍弹审批的问题：切换后后续审批判定立即按新档位执行，已在等待的审批卡自动放行；仅 AI 主动向你提问的卡片仍会等待回答。

- Fixed quoting, copying as Markdown, or favoriting selections inside Markdown tables emitting raw `<table class="...">` HTML/CSS when the table header was not included: single-cell selections now output clean text/inline Markdown, partial multi-cell/multi-row selections output clean Markdown table rows, and full tables with headers output standard GFM Markdown tables; also stopped leaking react-markdown's `node="[object Object]"` prop onto rendered DOM elements.
- Fixed switching to Full access mid-turn not taking effect until the next message: subsequent approval checks now use the new policy immediately and any waiting approval card is released; only questions the AI asks you still wait for an answer.
- 修复系统明暗模式与 Cebian 主题不一致时，GitHub 等纯单色网站图标在浅色主题下发白隐形或在深色主题下发黑不可见的问题，自动按像素极性随当前主题反色适配。
- 修复 Firefox 环境下缺少 `chrome.sidePanel` 导致后台启动报错及悬浮球切换异常的问题。
- 修复划词工具条右键拖拽手柄卡死、可被拖出视口以及在 RTL 或竖排网页中页面注入控件布局错乱的问题。
- 修复划词「在侧边栏继续」时历史记录遮罩未自动关闭，以及侧边栏断开重连期间新建对话误报已连接的问题。

- Fixed monochrome website favicons (such as GitHub's dark-mode white icon) blending into the background when OS and Cebian light/dark themes differ, automatically adapting single-tone favicons to the active theme.
- Fixed background startup and floating-button toggle errors on Firefox where `chrome.sidePanel` is unavailable.
- Fixed the selection toolbar getting stuck on right-click drag, being dragged off-screen, and injected page UI breaking on RTL or vertical-writing pages.
- Fixed the History overlay staying open after handing off a selection to the sidebar, and fixed new chats falsely reporting a connected state while disconnected.

## 1.12.1 - 2026-12-12

### 新增 / Added

- 可以从聊天中的网页配置或在设置中粘贴 JSON 导入 MCP。手动添加、聊天配置和导入在保存后自动连接并验证工具。已开启的连接会尝试自动恢复，主动断开的状态在浏览器重启后仍保留。
- 可以从网页和聊天回复的划词工具条收藏选中的片段。在资料库里查看并跳回来源，或通过「从资料库添加」将片段和来源引用到新消息中。

- Configure MCP from a webpage in chat or import JSON in Settings. Saving a manual, chat or imported configuration automatically connects and discovers tools. Cebian retries enabled connections after temporary failures and remembers a manual disconnect after restart.
- Save a selection from a webpage or chat reply to Library favorites. Reopen the source from the Library or insert the snippet and its source into a new message with Add from Library.

### 变更 / Changed

- 自动连接校验 MCP 实际请求目标。如果服务地址发生浏览器无法校验的跳转，请在设置中填写最终端点。
- 页面元素标签在输入框和消息中使用与录制标签相同的黄色配色。
- 可在「外观」中为 AI 回复的网页链接选择并预览四种样式，默认使用细下划线。链接跟随对话字体和字号缩放。

- Automatic connections check the MCP request destination. If the browser cannot verify a redirect, enter the final endpoint in Settings.
- Page element chips now use the same yellow colors as recording chips in the composer and sent messages.
- Choose and preview one of four styles for web links in AI replies in Appearance. Thin underline is the default, and links follow the chat font and text scale.

### 修复 / Fixed

- 从已发送的消息复制并粘贴回输入框时，网页、截图、文件、目录、元素、录制和历史引用会恢复为可交互的标签。Office 文件与大文件可继续作为附件发送。
- 窄侧栏会为会话标题留出独立一行，并把部分工具栏和对话网页操作收进更多菜单，避免文字和图标挤在一起。
- 资料库的「最新」「收藏」和「文件目录」都支持点击来源。上传文件定位到目录，对话生成的文件优先定位到生成消息，聊天收藏和网页片段仍可回到原处。窄侧栏也可点击名称下方的来源。

- Pasting a copied sent message back into the composer restores interactive chips for pages, screenshots, files, folders, elements, recordings, and chat history. Office documents and large files can be sent again as attachments.
- In narrow side panels, the chat title gets its own row and some header and conversation-page actions move into overflow menus to prevent crowding.
- Open sources from Latest, Favorites, and File directory, including in narrow side panels. Uploads locate the file in its folder, generated files link to their originating message when available, and chat and web favorites reopen their original source.

### 移除 / Removed

- 移除 MCP 设置中的千问听记专属授权区。已配置的服务统一从服务器列表管理和验证。

- Remove the dedicated QwenNote authorization section from MCP settings. Manage and verify configured services in the shared server list.

## 1.12.0 - 2026-12-11

### 新增 / Added

- 在 MCP 设置中按远程服务器查看、搜索和排序上次发现的工具。切换对话后仍能看到本次浏览器会话中的连接测试结果。浏览目录只读取本地数据，不会连接服务器或打开授权窗口。
- 普通对话回复后可在空输入框显示一条结合当前对话与已启用记忆的追问建议。按 Tab 采纳或 Esc 忽略，可在对话设置中关闭或选择生成模型。
- 对话输入框上方可查看本次对话用过的网页、跳转标签、复制链接或引用到草稿；展开时正在操作的网页优先，其余按最近操作排序。可在对话设置中开关。
- 工作表预览支持按表切换并显示行列坐标。CSV、TSV 和文档预览会说明截断范围或内容来源。
- 自定义提供商可以选择 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 或 Gemini generateContent 协议。
- 已配置 Magpie 后，仍可在提供商列表底部点击「添加 Magpie」新增一套配置。
- 设置中的提示词、技能和记忆支持预览与源码编辑。VFS 可预览 CSV、TSV、JSON、JSONL、NDJSON、YAML 和办公文件内容。
- 在设置的「本地备份」区域拖入备份文件，即可预览并选择恢复内容。
- 完整备份可在浏览器之间迁移普通、自动和归档会话、自动任务及其执行记录，以及资料库的文件、目录和收藏。
- 历史记录新增「归档任务」页签，集中查看和恢复普通任务及自动任务的归档记录。
- 从资料库查看最近生成和上传的文件，按 VFS 目录浏览，在浏览器内容区预览，并收藏文件、消息和历史会话。收藏可以跳回仍存在的原对话，上传文件和收藏快照可以随备份恢复。
- 可以引用自己的消息，也可以在确认后删除单条消息或当前回复版本。对话生成的实体文件仍保存在工作区。
- 每轮回复结束后，在回复操作栏显示本地完成时间。

- Browse, search and sort previously discovered tools by remote server in MCP settings. Connection test results remain visible when switching chats within the same browser session. Browsing reads local data without connecting to servers or opening authorization windows.
- The empty composer can suggest a follow-up question after a chat reply, using the conversation and enabled memories. Press Tab to use it or Esc to dismiss it. Choose its model or turn it off in chat settings.
- View the pages used by a conversation above the composer, jump to their tabs, copy links, or reference them in a draft. Expanding the list shows active pages first, then the most recently used pages. Toggle the list in chat settings.
- Switch worksheets in a grid with row and column headers. Delimited tables and document previews indicate truncation or extracted content.
- Choose OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or Gemini generateContent for a custom provider.
- Add another Magpie configuration from the bottom of the provider list even when one already exists.
- Preview and edit prompt, skill and memory files in Settings. VFS previews CSV, TSV, JSON, JSONL, NDJSON, YAML and Office document contents.
- Drop a backup file onto Local backup in Settings to preview and choose what to restore.
- Move regular, automatic, and archived conversations, automatic tasks and their run history, and Library files, folders, and favorites between browsers with a full backup.
- Find and restore archived regular and automatic task records from the Archived tasks tab in History.
- Use Library to browse recent files and VFS folders, upload or preview files, and save files, messages, and conversations. Saved items can open available source conversations, and backups can include uploads and saved snapshots.
- Quote your own messages, or confirm deletion of a message or the current reply version. Generated files stay in the workspace.
- See the local completion time beside the actions below each finished reply.

### 变更 / Changed

- 排队消息默认折叠为数量，展开后可立即发送、编辑或移除。
- 对话网页和任务队列使用更紧凑的折叠条标题栏，展开后的网页列表行也减少了上下留白。可通过右侧按钮确认隐藏，原有项目仍会保留，出现新网页或新任务时重新显示。

- Queued messages now show a collapsed count by default. Expand it to send, edit, or remove an item.
- Conversation pages and the task queue use more compact disclosure headers. Expanded webpage rows also use less vertical space. Confirm hiding a bar with its right-side close button. Existing items are kept, and the bar reappears when a new page or task arrives.

### 修复 / Fixed

- JSON、JSONL 和 NDJSON 预览保留原始数字写法，避免长整数舍入。
- 收藏时可一次勾选完整的 AI 回复，按原对话的顺序预览和保存思考、工具卡片与最终正文。
- 对话运行期间保留消息菜单里的「删除」入口，结束后即可操作。
- 统一消息操作图标尺寸与菜单位置，用户消息的操作栏在悬停或聚焦时出现。资料库收藏详情沿用对话的气泡、附件与工具卡片样式。
- 资料库表头与各列内容统一左对齐，收紧文件名称和来源对话之间的间距。
- 聊天可从资料库或本地添加最大 300 MB 的文本文件，也可将它与文件夹一起添加。大文本文件保存在当前会话工作区，模型可按需读取。
- 编辑已发送的消息时，图片、技能、提示词、网页引用等胶囊会按原顺序显示，修改正文后重新发送也会保留胶囊和对应内容。
- 历史会话引用胶囊的时钟图标与文字居中对齐，尺寸和其他胶囊图标一致。
- 点击「新开对话」，或从历史记录、自动任务、资料库和设置返回新对话时，输入框自动获得焦点，可以接着打字。

- Select a whole AI reply as one favorite and preserve its thinking, tool cards, and final text in conversation order.
- Keep Delete visible in message menus while a conversation is running, and enable it again when the turn ends.
- Preserve original numeric literals in JSON, JSONL and NDJSON previews, including large integer IDs.
- Match message action icons and center their menus. User message actions appear on hover or focus, and Library favorites use the conversation layout for bubbles, attachments, and tool cards.
- Align Library column headings with their contents and tighten the spacing between file names and source conversations.
- Attach text files up to 300 MB from the Library or local storage, including alongside folders. Large text files go into the conversation workspace for the model to read as needed.
- Show image, skill, prompt, webpage, and other pills in their original order when editing a sent message. Resending the edited text preserves the pills and their contents.
- Align the history reference clock icon with its label and match the size of other pill icons.
- The composer takes keyboard focus when you start a new chat or return to it from History, Automatic Tasks, Library, or Settings.

## 1.11.0 - 2026-12-06

### 新增 / Added

- 历史记录页可切换主题，也可展开到独立标签页。浏览器支持时可返回侧栏，切换视图时保留当前历史分类。
- 在侧栏通过表单、模板或对话草稿创建定时和网址触发任务。每个任务可独立设置模型、思考强度与审批权限，暂停后仍可手动试跑。
- 自动任务的执行记录可按日期、任务和状态筛选，并保留每轮启动时的输入。模型或网页预检失败时，仍可打开原始输入对话。恢复备份后，任务对话仍与普通历史和搜索分开。
- 同一个自动任务每次只运行一轮，上一轮收尾后才能重跑。自动任务不会等待问答表单，工具授权仍可在运行中审批。
- 聊天中的「上传文件」支持将 `.tar.gz` 和 `.tgz` 项目压缩包解压到对话工作区。
- 本地备份恢复、提示词和记忆导入支持 `.tar.gz` 和 `.tgz`，macOS 的技能导入也可以直接点选这些压缩包。
- 聊天支持本地解析 Word、Excel、PowerPoint、Numbers、OpenDocument、文本 PDF、RTF 和 EPUB，也可以读取文件夹和压缩包内的办公文件。
- 可以在对话中生成可编辑的 Word、Excel 和 PowerPoint 文件，并从会话工作区下载。
- 聊天上传可解析 Excel 二进制和宏工作簿、Word 和 PowerPoint 格式变体、EML、MSG、Jupyter Notebook、FODS、ET 和 DBF。
- 聊天上传可读取 Pages、Keynote、OFD、MHTML、Safari 网页归档、draw.io 和 Visio（VSDX）的内容，并可将 RAR、7z 和 TAR 解压到对话工作区。

- Change the theme or open History in a browser tab from the History header. Return to the sidebar where supported, with the selected history category preserved across views.
- Create scheduled and URL-triggered tasks from a form, a template, or a chat draft. Each task has its own model, thinking level, and approval settings and can run manually while paused.
- Browse automatic task runs by date, task, and status. Each run retains the input it started with, and its original conversation can be opened after a model or webpage preflight failure. Task conversations stay out of ordinary chat history and search after restoring a backup.
- Each automatic task runs one round at a time. It can run again once the previous round has finished cleaning up. Automatic tasks proceed without waiting for answers to forms and can still pause for tool approval.
- Chat file uploads support extracting `.tar.gz` and `.tgz` project archives into the conversation workspace.
- Local backup restore, prompt import, and memory import support `.tar.gz` and `.tgz`. The macOS skill importer can also select these archives directly.
- Chat can parse Word, Excel, PowerPoint, Numbers, OpenDocument, text PDFs, RTF, and EPUB locally, including office files inside folders and archives.
- Generate editable Word, Excel, and PowerPoint documents in chat and download them from the conversation workspace.
- Chat uploads can parse binary and macro-enabled Excel workbooks, additional Word and PowerPoint formats, EML, MSG, Jupyter notebooks, FODS, ET, and DBF.
- Chat uploads can read Pages, Keynote, OFD, MHTML, Safari web archives, draw.io, and Visio (VSDX) files, and extract RAR, 7z, and TAR archives into the conversation workspace.

### 修复 / Fixed

- 切换到新对话时，保留草稿里的提示词胶囊和已加载的提示词正文。
- 生成办公文件、Markdown、HTML 或纯文本后，可从工具卡片直接打开或下载实际写入的文件。同一轮回复中，文件名正确但目标路径不存在时，可用工具回执修正链接。
- 点击侧栏顶部的「新开对话」后，输入框自动获得焦点，可以直接打字。
- 修复 macOS 上 Vivaldi 网页面板的 Enter 快捷键。发送按钮获得焦点时，Shift+Enter 和 macOS 上的 ⌘+Enter 也会在草稿中换行，避免误发。
- 网页划词工具条的模型不可用时会改用主聊天模型。两者都不可用时会提示重新选择模型。屏幕阅读器可读出划词结果的「已复制」状态。
- 模型提供商提示未开通或无权限时，划词动作结果和划词对话会说明该模型需要开通。
- 统一自动任务、历史记录和设置中的操作菜单样式，缩小留白，并对齐图标与文字。
- 修复 Vivaldi 侧栏中「从文件恢复」无法打开本地 ZIP 文件选择窗口的问题。
- 未选择模型时也可以将 PNG、JPEG、WebP 等图片加入聊天草稿。发送图片时需选择支持图片输入的模型。
- 聊天模型菜单中的「前往设置添加更多提供商」直接打开「AI 提供商」。
- 在可编辑的聊天草稿中，点击上传、粘贴或截图图片的胶囊，都直接打开图片编辑器。

- Keep selected prompt pills and their loaded content in the draft when starting a new conversation.
- Open or download saved Office, Markdown, HTML, and plain text files from their tool cards. When a reply names the file correctly but links to a missing path, the link uses the tool's saved path.
- Clicking New Chat in the sidebar focuses the composer so you can start typing immediately.
- Fixed Enter shortcuts in Vivaldi's web panel on macOS. Shift+Enter (and ⌘+Enter on macOS) also inserts a line break in the draft when the Send button is focused.
- Page selection actions fall back to the main chat model when the toolbar model is unavailable. If neither is available, they prompt you to choose a model. Screen readers can identify the copied state of selection results.
- Selection results and selection chat identify when the provider reports that the model is unavailable to the current account.
- Compact action menus across tasks, history, and settings use consistent icon spacing and typography.
- Fixed the local ZIP file picker when restoring a backup from Vivaldi's sidebar.
- PNG, JPEG, WebP, and other supported images can be attached to chat drafts before selecting a model. Sending images requires a model that supports image input.
- The chat model menu's add-provider shortcut opens AI Providers directly.
- In an editable chat draft, clicking an uploaded image, pasted image, or screenshot opens the image editor directly.

## 1.10.0 - 2026-12-04

### 新增 / Added

- 回复操作栏新增用量图标。悬停可查看和复制模型、Token 用量、模型耗时和平均输出速率。
- 窄侧栏中的输入工具和发送控件会按可用宽度换行，较长的模型名称会显示省略号。
- 打开聊天侧栏或发送消息后，可直接在输入框继续打字。
- 聊天达到四轮后，左侧可预览和跳转到历史提问、查看本轮产物并保存轮次书签。已加书签的短条右侧显示圆点。
- 网页截图可以直接在选区下方编辑。草稿图片支持再次编辑、裁剪、标注、马赛克和橡皮擦，并可复制或下载合成 PNG。
- 网页和侧栏划词支持切换 AI 搜索与直接打开搜索引擎。两种模式均支持 Vivaldi 和 Chrome。AI 搜索默认开启，优化中文检索，支持点击正文中的来源编号
- 划词工具条的「引用」可把选中文字添加到原生侧栏或分屏聊天的草稿。侧栏未能打开时，引用会送到聊天标签页
- 支持把网页图片拖入对话，作为可点击预览的图片附件
- 内置阿里云百炼供应商，保存 API Key 后自动发现可选的对话、推理和视觉模型
- AI 提供商设置新增 Magpie 预设，支持加载本机模型并使用 Chat Completions、Responses、Anthropic Messages 和 Gemini 协议。
- 从 Magpie 导入 GLM-5.4、Step 5、Ling 3.1 Flash 和 Kimi K3.1 等模型时，会带上显示名称、Token 上限和工具调用能力。百炼直连也支持 GLM-5.4、Step 5 系列和 Ling 3.1 Flash 的思考设置。
- 打开聊天或切换本机 Magpie 的 Chat Completions 模型时，自动读取目录声明的思考档位，已添加的模型无需重新导入。
- 声明支持 Ultra 的 Chat Completions 和 Responses 模型会在思考菜单中单独显示该档位，选择后会随会话保存。本机 Magpie 的 Responses 模型也会自动刷新思考档位。
- 网页划词对话可从最新一条已完成的回复继续到侧栏，保留原始选区和多轮记录，侧栏不可用时会打开聊天标签页
- 网页和侧栏的划词搜索边生成边渲染 Markdown，复制时保留正文引用链接和来源列表
- 图片预览打开时按原比例完整显示，支持滚轮缩放，放大超出预览范围后可拖动查看。草稿中的截图和粘贴图片可直接打开图片预览与编辑窗口。已发送图片的预览支持下载。预览和编辑弹窗的右上角图标与编辑工具栏同尺寸，编辑弹窗只在右上角显示关闭按钮，工具栏用无底色的对号表示确认。两个弹窗共用标题和滚动条样式。
- 截图菜单新增窗口截图和滚动长截图，可直接截取网页可见区或从页首截到页尾，再进入图片编辑器裁剪与标注。
- 历史记录支持按对话标题和消息正文搜索，结果保留置顶、日期和归档分组。
- MCP 设置支持添加兼容的扩展服务，并按站点启用 WebMCP 网页工具。
- Agent 可在 Chrome 和 Vivaldi 的对话中请求运行粘贴或上传的 Python 代码。浏览器使用内置 Pyodide 离线执行。
- 对话工具栏的上传菜单支持选择文件或文件夹。每个文件夹最多上传 500 个文件，总大小上限为 300 MB。文件可以在发送前逐项筛选，发送后保留子目录和相对路径。支持本地目录读取的浏览器会使用其目录选择器。
- Chrome 和 Vivaldi 中，Agent 可用 run_code 运行 Python 或 JavaScript 单文件、聊天上传的文件夹和 ZIP 项目。项目保留目录结构，支持本地模块、相对路径资源及双向跨语言调用。已安装 Skill 的 run_skill 也支持多文件。
- Agent 可直接用 run_code 运行在当前对话虚拟工作区创建的 Python 或 JavaScript 项目。
- 自动获取模型时启用已声明的推理和图片输入能力，对话按模型声明显示思考档位。
- 技能页可以导入 `.tar`、`.tar.gz`、`.tgz`、`.rar` 和 `.7z` 技能包。RAR 和 7z 导入支持未加密的单卷归档，固实压缩的 RAR4 除外。
- 审批入口位于对话底栏右侧的用量指示器前，菜单在空间允许时居中显示在按钮上方。三档采用统一盾牌图标，菜单与模型菜单使用相同的单行文字样式和图标尺寸。底栏图标随档位切换，「完全访问」以红色标示，悬停或聚焦可查看各档说明。每个会话记住各自的档位，必须人工确认的操作仍会显示审批卡。
- 「请求批准」和「帮我批准」的审批卡可选择「总是允许」。同一对话内，网页交互、前台打开网页和刷新可跨标签页、网站和页面框架沿用授权。截图授权按标签页、网站和页面框架生效。同一工作区文件的编辑和同一搜索端点的查询也可沿用授权。

- Hover over the usage icon after a reply to view and copy its model, token counts, model duration, and average output rate.
- Composer controls wrap in narrow panels and long model names truncate to fit.
- Start typing directly when opening the chat panel or after sending a message.
- Chats with four or more turns have a left-hand navigator for previewing and revisiting questions, viewing outputs, and bookmarking turns. A dot appears beside each bookmarked tick.
- Edit a webpage screenshot directly below the selection. Reopen any draft image to crop it, annotate it, apply mosaic or erase marks, and copy or download the flattened PNG.
- Page and sidebar selection search can switch between AI search and opening a search engine in Vivaldi and Chrome. AI search is enabled by default, with improved Chinese retrieval and clickable inline citations
- The selection toolbar can quote selected text in a native side panel or Split View chat draft. If the panel cannot open, a chat tab receives the quote
- Drag web images into chat as image attachments with click-to-open previews
- Alibaba Cloud Bailian is built in and discovers available chat, reasoning, and vision models when you save an API key
- The Magpie preset discovers local models and supports Chat Completions, Responses, Anthropic Messages, and Gemini.
- Importing models such as GLM-5.4, Step 5, Ling 3.1 Flash, and Kimi K3.1 from Magpie now includes display names, token limits, and tool support. Direct Bailian connections also support thinking controls for GLM-5.4, the Step 5 series, and Ling 3.1 Flash.
- Opening a chat or switching local Magpie Chat Completions models refreshes the thinking levels declared by the catalog. Existing models do not need to be imported again.
- Chat Completions and Responses models that declare Ultra offer it as a separate thinking level and retain the selection in the conversation. Local Magpie Responses models also refresh their thinking levels automatically.
- Continue a page selection chat from the latest completed reply, keeping the original selection and all turns. If the sidebar is unavailable, the chat opens in a tab
- Page and sidebar selection search render Markdown as it streams and preserve inline links and sources when copied
- Image previews fit the full image at its original aspect ratio, with scroll to zoom and drag to pan once it extends beyond the preview area. Screenshot and pasted image pills in drafts open the image editor directly. Sent image previews support downloads. Both dialogs match the toolbar icon size and share title and scrollbar styling. The editor has a single close button in the top-right corner and uses a plain checkmark for confirmation.
- The screenshot menu can capture the visible webpage or the full page from top to bottom, then open the image editor for cropping and annotation.
- Search history by conversation title and message text while keeping the pinned, date, and archived groups.
- MCP settings can connect to compatible browser extensions and enable WebMCP tools by site.
- In Chrome and Vivaldi, the agent can run pasted or attached Python code offline with bundled Pyodide.
- The chat toolbar upload menu accepts files and folders. A folder can contain up to 500 files totaling 300 MB. Review and exclude individual files before sending a folder. Included files keep their relative paths. Cebian uses the browser’s local directory picker when available.
- In Chrome and Vivaldi, run_code executes Python and JavaScript snippets, single files, and uploaded folder or ZIP projects. Projects retain their directory structure and support local modules, relative resources, and calls between languages. Installed Skills support multi-file execution through run_skill.
- The agent can use run_code to run Python or JavaScript projects it creates in the current conversation's virtual workspace.
- Discovered models inherit supported reasoning and image input, and the chat uses each model’s declared thinking levels.
- The Skills page can import `.tar`, `.tar.gz`, `.tgz`, `.rar`, and `.7z` skill packages. RAR and 7z imports accept unencrypted, single-volume archives, excluding solid RAR4 archives.
- The approval control sits before the context usage indicator on the right side of the chat composer, with a menu centered above the control where space allows. The control shows the selected policy’s shield icon and highlights Full access in red. The menu uses the model menu’s typography and icon sizing, with single-line labels and explanations on hover or keyboard focus. Each conversation remembers its policy, and operations that require user approval still show a confirmation card.
- Approval cards in Request approval and Approve for me offer Always allow. Within a conversation, page interactions, foreground opens and reloads share approval across tabs, sites, and frames. Screenshot approvals apply to the same tab, site, and frame. They can also cover edits to the same workspace file, and queries to the same search endpoints.

### 变更 / Changed

- 截图工具框跟随对话字体和字号设置，并使用方形色块、带进度的滑杆和居中的方形数值框。
- 截图工具的子选项、滑杆和调色板合并到同一行，子工具图标支持悬停和键盘聚焦提示。
- 网页和侧栏的划词工具条使用相同的高度、圆角和图标规格。两处的文字随「外观」里的对话字体和字号设置变化。
- 截图主栏和子工具使用统一对齐的图标，编号图标显示圆圈里的 1，橡皮擦使用实线。
- 聊天工具栏只保留一个录制按钮，可选择页面操作、网络请求或同时录制，也可用同一按钮停止。录制菜单和截图菜单同宽，字体与字号和 Prompt／Skill 菜单一致，将鼠标停在录制方式上可查看范围说明，点击选项立即开始录制。
- 截图与图片编辑工具会记住本次编辑中最近一次调整的尺寸。新标注可在确认前拖动，确认后位置锁定。
- 划词结果卡用带悬浮提示的图标呈现底部操作，并支持重新生成结果
- 图片编辑器支持滚轮缩放和拖动查看，工具栏可以一键恢复适应窗口。
- 聊天输入区的「@」引用菜单与「/」菜单使用统一的弹窗、选中行和滚动条样式。
- 「@」引用菜单中的浏览器标签页按打开顺序倒序显示，最新打开的标签页排在最上方。
- 截图、录制和上传菜单在各自图标上方居中显示，靠近侧栏边缘时会向内避让。
- 截图和录制菜单的六个选项采用与聊天工具栏协调的圆角线框图标。
- 网页划词对话与侧栏共用会话管理。切到侧栏时保留选区、历史和模型，网页弹窗只做文本问答。
- 输入框的 Prompt、Skill、引用、截图、录制和上传菜单支持方向键选择和 Enter 确认。鼠标悬停和键盘选择用深浅不同的底色区分。通过工具栏打开 Prompt／Skill 或引用菜单时自动聚焦搜索框，方向键可在结果和搜索框之间循环。确认引用后可继续编辑草稿或按 Enter 发送。
- 下载截图、图片、文件、文件夹、录制、本地备份和更新包时，会打开「另存为」以选择位置和文件名。
- Chrome 构建可以运行已导入 Skill 根目录或任意子目录里的 Python 脚本。导入预览会提示包内任意目录的 Python 和 JavaScript 脚本。
- 技能页的 ZIP 导入和文件夹导入上限提高到 300 MB，ZIP 解压后的文件总大小也可达 300 MB。
- 内置联网搜索和在后台打开 HTTP(S) 网页在三种审批策略下都直接执行。
- 「完全访问」直接执行工具和技能操作。模型提问时仍会等待用户选择或回答。
- 三档策略都可直接在标签页执行 JavaScript。Chrome 和 Vivaldi 中，只声明网页脚本或自身工作区权限的 JavaScript 技能可直接启动。声明 `vfs.write` 的技能可在自身工作区直接创建目录和写入或更新文件，技能文件接口拒绝越界路径。
- 在 Chrome 和 Vivaldi 中，同包附带 Node CLI 依赖的技能可直接运行独立的 `.js` 浏览器入口。使用 `module.exports` 并通过技能接口操作网页或工作区的入口无需加载 CLI 依赖。
- Chrome 和 Vivaldi 的浏览器代码项目运行上限提高到 300 MiB，单次执行最长 5 分钟。

- Screenshot editor controls follow the chat font and font size settings and use square swatches, filled sliders, and compact number fields.
- Screenshot tool variants, sliders, and the palette share one row. Icon-only variants show tooltips on hover and keyboard focus.
- The page and sidebar selection toolbars share their height, corner radius, and icon sizes. Their text follows the chat font and size in Appearance settings.
- Screenshot tool icons share a centerline, with a circled 1 for numbering and solid outlines for erasers.
- One chat toolbar button starts page interaction recording, network recording, or both, and stops the active recording. The recording and screenshot menus share a width and follow the Prompt and Skill menu typography. Hover over a recording mode to see its scope, or click it to start recording immediately.
- Image editing tools reuse their last adjusted sizes during the edit. New annotations can be dragged before confirmation, then their positions are locked.
- Selection result cards use icon buttons with tooltips and let you retry a completed action
- The image editor supports zooming with the mouse wheel and dragging to pan. A toolbar button restores the fit-to-window view.
- The chat composer’s @ reference and slash menus share the same popup, selected-row, and scrollbar styling.
- The @ reference menu lists browser tabs in reverse opening order, with the newest at the top.
- Screenshot, recording, and upload menus open centered above their buttons and shift inward near sidebar edges.
- The six screenshot and recording menu options use rounded outline icons that match the chat toolbar.
- Page selection chat and the sidebar share session management. Continuing in the sidebar keeps the selection, history, and model. The page popup stays text-only.
- Use the arrow keys and Enter in the composer’s Prompt, Skill, reference, screenshot, recording, and upload menus. Pointer hover and keyboard selection use distinct background shades. Opening the Prompt and Skill or reference menu from the toolbar focuses search. The arrow keys cycle through the results and search field. After inserting a reference, keep editing the draft or press Enter to send it.
- Downloading screenshots, images, files, folders, recordings, local backups, and update packages opens a Save As dialog to choose the location and filename.
- Chrome builds can run Python scripts from the root or any subdirectory of an imported Skill. The import preview flags Python and JavaScript scripts throughout the package.
- The Skills page accepts ZIP files and folders up to 300 MB. Extracted ZIP contents can also total up to 300 MB.
- Built-in web search and opening HTTP(S) pages in background tabs run without prompts under all three approval policies.
- Full access runs tool and Skill actions without approval prompts. Model questions still wait for the user’s choice or answer.
- All three policies can run JavaScript on browser tabs directly. In Chrome and Vivaldi, JavaScript Skills declaring only page execution or scoped workspace permissions can start without prompting. Skills with `vfs.write` can create directories and write or update files directly in their own workspace. The Skill file interface rejects paths outside its workspace.
- In Chrome and Vivaldi, Skills bundled with Node CLI dependencies can run standalone `.js` browser entries. Entries using `module.exports` and the Skill’s page or workspace APIs can run without loading CLI dependencies.
- Browser code projects in Chrome and Vivaldi can load up to 300 MiB and run for up to five minutes.

### 修复 / Fixed

- 主动停止当前任务后，已排队的消息会按顺序自动发出。任务异常结束时，队列仍会暂停以便检查。
- 截图连接中断或编辑器启动超时后可重新截图，已添加到草稿的图片会保留。重复启动截图和在受限页面截图时会显示对应提示。滚动长截图被扩展重载打断时，网页会恢复原来的滚动位置和样式。
- 百炼端点的已知千问、DeepSeek、Kimi、GLM、MiniMax 和 Macaron 模型自动显示各自支持的思考档位，并转换旧会话的档位
- 网页和侧栏的 AI 搜索卡始终显示来源编号，并与正文引用对应
- 语音输入支持连续听写。中途停顿后可以继续说，约 20 秒没有语音时自动结束
- 点击麦克风时不再一直等待本地语言包。浏览器完成转写后，使用当前模型润色听写片段并保留草稿供编辑
- 对话输入框和 Vivaldi 侧栏按 Enter 发送，任务运行期间按 Enter 排队。Shift+Enter、Windows 上的 Ctrl+Enter 和 Mac 上的 ⌘+Enter 换行。任务运行时，⌘+Shift+Enter（Mac）或 Ctrl+Shift+Enter（其他平台）插话。输入法确认不会发送消息。
- 上传按钮直接交给浏览器的原生文件控件处理，支持一次选择多个附件
- 麦克风开始采集后才显示正在听写。采集超时会恢复语音按钮并提示检查系统声音输入，保留草稿
- 修复 Vivaldi 网页加载时的存储报错。Chrome 和 Vivaldi 重载扩展后，会自动清理旧标签页的悬浮球和划词工具条。
- 修复 Vivaldi 联网搜索偶尔无法打开后台结果页的问题
- Chrome 扩展构建和 ZIP 安装包会自动包含离线 Pyodide 运行时，授权后可直接运行 Skill 中的 Python 脚本。
- GitHub 暂时拒绝或限制更新检查请求时，Cebian 会等待后再允许重试，并在「关于」页保留检查结果和发行页入口。
- 已发送消息的气泡会贴合引用和正文，长引用截断后减少末尾留白。

- Stopping the current task sends queued messages in order once it finishes stopping. Task failures still pause the queue for review.
- Screenshot sessions can be retried after a connection loss or editor startup timeout. Images already added to the draft are kept. Duplicate requests and restricted pages show specific notices. If the extension reloads during a full-page capture, the webpage restores its original scroll position and styles.
- Known Qwen, DeepSeek, Kimi, GLM, MiniMax, and Macaron models on DashScope offer their supported thinking levels and adjust previously saved levels
- AI search cards in the page and sidebar always display source numbers that match inline citations
- Dictation continues across pauses and ends automatically after about 20 seconds of silence
- Dictation no longer gets stuck waiting for an on-device language pack. After transcription, the selected model polishes the dictated text in the editable draft
- Enter sends from the chat composer, including in the Vivaldi side panel, and queues messages while a task runs. Shift+Enter, Ctrl+Enter on Windows, and ⌘+Enter on Mac insert a line break. ⌘+Shift+Enter on Mac or Ctrl+Shift+Enter elsewhere steers a running task. Confirming IME input does not send.
- The upload button directly activates the browser's native file input and supports selecting multiple attachments
- Dictation shows a listening state once microphone capture starts. A capture timeout resets the microphone button, keeps the draft, and prompts users to check system sound input
- Fixed storage errors on page load in Vivaldi. Stale floating buttons and selection toolbars are removed after the extension reloads in Chrome or Vivaldi.
- Fixed web search sometimes failing to open its background results tab in Vivaldi
- Chrome builds and ZIP archives bundle the offline Pyodide runtime so authorized Python Skill scripts can run without manually staging runtime files.
- When GitHub blocks or rate-limits update checks, Cebian waits before allowing another attempt and keeps the check status and releases link available on the About page.
- Sent message bubbles fit the displayed references and text, removing excess space after truncated references.

## 1.8.6 - 2026-11-25

### 新增 / Added

- 对话的网页引用胶囊支持点击标题或预览网址打开网页，也可以在预览中复制完整链接
- 引用和历史对话的长文本可在预览中滚动。三种引用浮层统一样式，网页简介在上，网址和复制图标在底部
- 输入框中的历史对话胶囊居中显示与技能图标同尺寸的时钟图标。悬停预览按用户和助手分段，支持 Markdown 排版
- 在 macOS 上从 Vivaldi 网页面板点击上传按钮，可直接打开系统文件选择器
- 提示词和技能可从系统选择器导入文件或文件夹。复制已发送的消息再粘贴到输入框时，会恢复录制和选中元素的胶囊
- 输入框支持 Shift+Enter 和 macOS 上的 Command+Enter 换行。运行中仍可停止任务，取消时无需等待在途浏览器脚本返回
- Vivaldi 网页面板中的 Enter 键用于换行，点击发送按钮提交草稿，避免组合键被识别成普通 Enter 时误发
- 划词搜索失败时可在标签页中打开搜索结果。浏览器语音服务失败时，可尝试已安装完成的本地语言包
- Vivaldi 网页面板首次听写时，等待可用的本地语言包下载完成后再开始识别
- 已发送的指令在上下文开始压缩时即从输入框清空
- 技能说明、提示词正文和 Markdown 附件可在浮层中滚动。提示词支持一键复制全文

- Open page references from the chip title or the preview URL, or copy the full link from the preview
- Long quotes and chat history can be scrolled in the preview. All three previews share a compact layout, with the page URL and copy icon below the description
- Skill descriptions, prompt bodies, and Markdown attachments are scrollable in their previews. Prompt bodies can also be copied in full

### 修复 / Fixed

- 修复自定义接口使用 GLM-5.3 Prime 时因发送不支持的思考档位而报 400 的问题。旧会话的档位会转换为模型支持的值
- 修复对话输入框光标在暗色模式下难以看见的问题。光标颜色随主题切换，点击定位和方向键移动时正常闪烁
- 网页引用优先发送正文，读取失败时保留标题和可共享链接，继续发送消息与其他引用。未附正文的引用会在对话中标记

- Fixed invalid reasoning effort errors for GLM-5.3 Prime on custom endpoints. Saved thinking levels are adjusted to the supported values
- Fixed the chat composer caret contrast in dark mode. The caret follows the theme and blinks after clicks and arrow-key movement
- Page references fall back to visible text, then to title and a shareable link if the body cannot be read. The message and its other references still send, and the chat marks entries without page content

## 1.8.5 - 2026-11-24

### 变更 / Changed

- 关于页的 GitHub 链接和更新检查改用 `obolicaca/Cebian`。有新版时可下载适合当前浏览器的安装包，也可查看公开发版记录

- The About page links to `obolicaca/Cebian` and checks its releases for updates. It links to the public release list and offers a compatible ZIP when a newer version is available

## 1.8.4 - 2026-11-24

### 新增 / Added

- 已完成的助手回复支持划词复制纯文本或 Markdown、插入引用及使用 Cebian 首选搜索引擎搜索。回复操作栏也可引用整条回复，两种引用均以可预览、可移除的纯文本胶囊插入草稿
- 对话可从侧边栏展开为居中的独立标签页，并返回原侧边栏及会话
- 实验性 Chrome 构建可加载离线 Pyodide 运行时。经授权后，`run_skill` 可执行已安装 Skill 的 Python 脚本；测试 Skill 可将选中的网页打包为可导入的 Skill ZIP

- 侧边栏输入框支持通过 `/` 搜索 Prompt 和 Skill，可在同一条消息中插入多个 Prompt 和 Skill 胶囊
- 通过 `@` 引用其他窗口的标签页和历史对话。发送时读取网页正文，追问和重试可复用已保存的页面快照
- 标签页和 Skill 的选择菜单标记已选项。草稿中的胶囊可悬停查看简短介绍，也可点击叉号移除
- 插件安装或更新时提供默认的 `skill-creator` 和 `find-skills`
- 新增模型：Claude Fable 5.2（Anthropic、GitHub Copilot、OpenRouter、Vercel AI Gateway），GPT-6.2 Astra 与 GPT-6.2 Sol（OpenAI、OpenAI Codex、GitHub Copilot、OpenRouter、Vercel AI Gateway），Gemini 4 Carbon / Hydrogen / Neon（Google、GitHub Copilot、OpenRouter、Vercel AI Gateway），GitHub Copilot 的 MAI Code 2 与 MAI Code 2 Flash，OpenAI 的 GPT-6 Cyber，Kimi K3.1 Pro（Fireworks、Hugging Face、Together），Qwen4 Max（OpenRouter、Vercel AI Gateway）；其余提供商的内置模型列表也同步到了最新

- Select text in a completed assistant reply to copy plain text or Markdown, quote it, or search with Cebian's preferred engine. The reply toolbar also quotes the whole reply. Both quote actions insert removable plain-text chips with previews
- Expand a chat from the side panel into a centered browser tab and return to the original side panel and conversation
- Experimental Chrome builds can bundle an offline Pyodide runtime. With approval, `run_skill` runs installed Python Skill scripts, and the demo Skill packages selected tabs into an importable Skill ZIP
- Search Prompts and Skills with `/` in the side panel composer and insert multiple Prompt and Skill chips in one message
- Reference tabs across browser windows and previous chats with `@`. Page content is captured on send and can be reused for follow-ups and retries
- Tab and Skill pickers mark references already in the draft. Hover over a draft chip for a short preview or click its remove button
- Install or update Cebian to get the bundled `skill-creator` and `find-skills`
- Added models: Claude Fable 5.2 (Anthropic, GitHub Copilot, OpenRouter, Vercel AI Gateway), GPT-6.2 Astra and GPT-6.2 Sol (OpenAI, OpenAI Codex, GitHub Copilot, OpenRouter, Vercel AI Gateway), Gemini 4 Carbon / Hydrogen / Neon (Google, GitHub Copilot, OpenRouter, Vercel AI Gateway), MAI Code 2 and MAI Code 2 Flash on GitHub Copilot, GPT-6 Cyber on OpenAI, Kimi K3.1 Pro (Fireworks, Hugging Face, Together), and Qwen4 Max (OpenRouter, Vercel AI Gateway); the built-in model lists of the other providers are refreshed too

### 变更 / Changed

- GitHub Copilot 的 Gemini 3.8 Flash、Gemini 4 Argon 与 Kimi K3 现在会真正按所选思考档思考（之前选了也不生效），可选档位改为「低 / 中 / 高」（Kimi K3 为「低 / 高 / 最大」），不再提供「关闭」；Mistral 的 Mistral Large (latest) 现在是思考模型，可选「低 / 中 / 高」（没有「关闭」），上下文窗口从 262K 增至 1M。之前选的档位不再可用时，会自动调整为该模型支持的档位
- 部分模型的上下文窗口随上游更新：例如 OpenRouter 上 Llama 4 Maverick 从 128K 增至 524K、Nemotron 3 Super 从 1M 降至 262K、Qwen3 235B A22B 2507 从 262K 降至 131K，Vercel AI Gateway 上 Qwen3.8 Max 从 262K 增至 1M、Qwen3.8 27B 从 1M 降至 262K、MiniMax M3 从 512K 增至 1M，Google 的 Deep Research 预览模型从 131K 增至 1M；上下文用量和自动压缩按新的窗口计算

- GitHub Copilot's Gemini 3.8 Flash, Gemini 4 Argon and Kimi K3 now actually think at the selected thinking level (previously the selection had no effect); their levels are now "Low" / "Medium" / "High" ("Low" / "High" / "Max" for Kimi K3) and "Off" is no longer offered. Mistral Large (latest) on Mistral is now a thinking model with "Low" / "Medium" / "High" (no "Off"), and its context window grows from 262K to 1M. A previously selected level that is no longer available is adjusted to one the model supports
- Some models' context windows follow upstream updates: for example, on OpenRouter Llama 4 Maverick grows from 128K to 524K, Nemotron 3 Super shrinks from 1M to 262K and Qwen3 235B A22B 2507 from 262K to 131K; on Vercel AI Gateway Qwen3.8 Max grows from 262K to 1M, Qwen3.8 27B shrinks from 1M to 262K and MiniMax M3 grows from 512K to 1M; Google's Deep Research preview models grow from 131K to 1M. Context usage and auto-compaction follow the new windows

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 OpenRouter 上的 Seed 1.6 / Seed 1.6 Flash / Seed-2.0-Code、Mercury 2 / 2.5 / 3、MiniMax M1 / M2 / M2.1、Grok Build 0.1 与 Step 3.5 Flash，Vercel AI Gateway 上的 Qwen3 235B、Qwen3 Coder、Seed 1.6 / 1.8、MiMo V2.5 / V2.5 Pro 与 Grok Build 0.1，Fireworks 的 GPT OSS 120B、Inkling 与 Nemotron 3 Ultra，以及 NVIDIA NIM 的 Kimi K2.6、DeepSeek V4.1 Flash 与 Llama 3.2 Vision 系列。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example Seed 1.6 / Seed 1.6 Flash / Seed-2.0-Code, Mercury 2 / 2.5 / 3, MiniMax M1 / M2 / M2.1, Grok Build 0.1 and Step 3.5 Flash on OpenRouter; Qwen3 235B, Qwen3 Coder, Seed 1.6 / 1.8, MiMo V2.5 / V2.5 Pro and Grok Build 0.1 on Vercel AI Gateway; GPT OSS 120B, Inkling and Nemotron 3 Ultra on Fireworks; and Kimi K2.6, DeepSeek V4.1 Flash and the Llama 3.2 Vision models on NVIDIA NIM. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 修复对话输入框的 `@` 与 `/` 菜单键盘交互。方向键切换高亮项，Enter 将其作为胶囊插入输入框
- 选完网页后可用 Enter 发送草稿，Shift + Enter 在输入框换行。若网页引用导致发送失败，保留草稿并提供移除失败引用的操作
- 修复独立设置页中 Skill ZIP 导入预览无法打开的问题
- 修复后台断线后输入框仍等待发送确认而无法编辑的问题，恢复编辑时保留草稿

- 修复停止任务后，模型同一批发起、还没来得及执行的工具调用卡片一直转圈：现在显示为已中止的失败结果
- 修复 GitHub Copilot 上的 GPT、Grok 与 MAI Code 模型调用工具时，会把没填的可选参数补成空字符串或编造的值
- 修复 Groq 上的 Qwen 等推理模型报 `400 Unexpected message role`：走 Chat Completions 接口时，除 OpenAI 官方接口外，系统提示词改用 `system` 角色发送
- 修复 Claude 调用定义里带 `$defs` 引用的工具（常见于 MCP 服务器）时参数出错，例如把对象传成 JSON 字符串，部分兼容 Anthropic 的网关还会直接拒绝请求
- 修复 OpenRouter 上输出上限接近上下文窗口的模型（如 DeepSeek Flash）报 400「超过最大上下文长度」

- Fixed keyboard navigation in the composer's `@` and `/` menus. Arrow keys move the highlight, and Enter inserts the highlighted item as an inline chip
- After selecting a page, use Enter to send the draft or Shift + Enter to insert a line break. If a page reference blocks sending, the draft is preserved and the failed references can be removed
- Fixed the Skill ZIP import preview in standalone settings
- Fixed the chat composer staying locked while waiting for a send confirmation after a background disconnect. The draft remains available for editing
- Fixed tool calls that the model requested in the same batch but that had not started yet spinning forever after you stop a task; they now show as aborted, failed results
- Fixed GitHub Copilot's GPT, Grok and MAI Code models filling optional tool arguments they left out with empty strings or invented values
- Fixed reasoning models such as Qwen on Groq failing with `400 Unexpected message role`: on Chat Completions endpoints other than OpenAI's own API, the system prompt is now sent with the `system` role
- Fixed Claude passing wrong arguments to tools whose definitions use `$defs` references (common in MCP servers), for example a JSON string instead of an object; some Anthropic-compatible gateways also rejected such requests outright
- Fixed OpenRouter rejecting models whose output limit is close to their context window (such as DeepSeek Flash) with a 400 "maximum context length" error

## 1.8.3 - 2026-11-09

### 新增 / Added

- 任务运行中也能接着发消息，用法与 Codex 一致：按 Enter 排队，当前任务正常跑完后按顺序自动发出；按 Shift+⌘+Enter（Windows / Linux 上为 Shift+Ctrl+Enter）插话，在当前这一步结束后插入正在进行的任务。排队的消息显示在输入框上方，可以立即发送、编辑或删除。任务运行中输入框里有文字时，停止按钮会换成发送按钮，这时按 Esc 停止任务；任务出错或被停止时队列会保留并暂停，不会自动发出。Enter 默认排队还是插话，可以在设置 → 对话 →「任务运行中发送消息」里切换 ([#96](https://github.com/maotoumao/Cebian/issues/96))
- 划词工具条可以设为出现在选区上方或下方：在设置 → 页面交互 →「划词工具条」下选择「位置」，选定的一侧放不下时会自动换到另一侧 ([#93](https://github.com/maotoumao/Cebian/issues/93))
- 新增模型：GPT-6.1 Terra（OpenAI、OpenAI Codex、GitHub Copilot、OpenRouter、Vercel AI Gateway，可以关闭思考），Kimi K3.1 Pro（Kimi Coding Plan、Moonshot、Moonshot (CN)、OpenRouter、Vercel AI Gateway）与 Kimi K3.1 Pro Highspeed（Kimi Coding Plan、Moonshot、Moonshot (CN)、Vercel AI Gateway），MiniMax-M3.1-Flash（Fireworks、Hugging Face、NVIDIA NIM、OpenRouter），OpenAI 的 Chat Latest 与 GPT-5.6 Cyber，Google 的 Gemini Robotics-ER 2 Preview；其余提供商的内置模型列表也同步到了最新

- You can keep sending messages while a task is running, the same way as in Codex: press Enter to queue a message, and queued messages are sent in order once the current task finishes normally; press Shift+⌘+Enter (Shift+Ctrl+Enter on Windows / Linux) to steer, inserting the message into the running task as soon as the current step finishes. Queued messages appear above the input box, where you can send one now, edit it or delete it. While a task is running and the input has text, the stop button turns into the send button and Esc stops the task; if the task fails or you stop it, the queue is kept and paused instead of sending on its own. Whether Enter queues or steers can be changed in Settings → Chat → "Sending while a task runs" ([#96](https://github.com/maotoumao/Cebian/issues/96))
- The selection toolbar can now appear above or below the selection: choose its "Position" under Settings → Page interaction → "Selection toolbar". If there isn't room on that side, it switches to the other side ([#93](https://github.com/maotoumao/Cebian/issues/93))
- Added models: GPT-6.1 Terra (OpenAI, OpenAI Codex, GitHub Copilot, OpenRouter, Vercel AI Gateway; thinking can be turned off), Kimi K3.1 Pro (Kimi Coding Plan, Moonshot, Moonshot (CN), OpenRouter, Vercel AI Gateway) and Kimi K3.1 Pro Highspeed (Kimi Coding Plan, Moonshot, Moonshot (CN), Vercel AI Gateway), MiniMax-M3.1-Flash (Fireworks, Hugging Face, NVIDIA NIM, OpenRouter), Chat Latest and GPT-5.6 Cyber on OpenAI, and Gemini Robotics-ER 2 Preview on Google; the built-in model lists of the other providers are refreshed too

### 变更 / Changed

- 部分模型的可选思考档随上游调整：Mistral 的 Mistral Large 4 不再提供「关闭」，改为「低 / 中 / 高」三档；Fireworks 的 Qwen Max Latest（Qwen3.8 Max）改为「关闭 / 低 / 中 / 极高」。之前选的档位不再可用时，会自动调整为该模型支持的档位
- 部分模型的上下文窗口随上游更新：例如 OpenRouter 上 Xiaomi 的 MiMo-V2.5-Pro 从 1M 降至 262K、Mistral Small 3.2 24B 从 256K 降至 128K，Nemotron 3 Super 从 262K 增至 1M、Ling 3.1 Flash 从 262K 增至 1M，Vercel AI Gateway 的 Mistral Large 4 从 512K 增至 1M；上下文用量和自动压缩按新的窗口计算
- 模型调用工具（包括 MCP 工具）时，本该是数组的参数只给了单个值，会先自动包成数组再调用，不再判为调用失败。参数校验失败时返回给模型的错误说明也换了写法

- Some models' thinking levels follow upstream changes: Mistral Large 4 on Mistral no longer offers "Off" and now offers "Low" / "Medium" / "High", and Qwen Max Latest (Qwen3.8 Max) on Fireworks now offers "Off" / "Low" / "Medium" / "Extra High". A previously selected level that is no longer available is adjusted to one the model supports
- Some models' context windows follow upstream updates: for example, on OpenRouter Xiaomi's MiMo-V2.5-Pro shrinks from 1M to 262K and Mistral Small 3.2 24B from 256K to 128K, while Nemotron 3 Super grows from 262K to 1M and Ling 3.1 Flash from 262K to 1M; Mistral Large 4 on Vercel AI Gateway grows from 512K to 1M. Context usage and auto-compaction follow the new windows
- When a model calls a tool (MCP tools included) and passes a single value where an array is expected, the value is now wrapped into an array before the call instead of failing it. The error text sent back to the model when argument validation fails is also worded differently

### 移除 / Removed

- 内置模型列表移除了上游已下架或不再作为对话模型提供的模型，例如 OpenAI 的 GPT-Realtime-2.1，Google 的 Gemini 3.1 Flash Live Preview 与 Nano Banana 2 Lite，Mistral 的 Devstral 系列、Mistral Large 2.1、Mistral Nemo 与 Pixtral Large，NVIDIA NIM 的 GLM-5.3，Hugging Face 的 GLM-4.5、MiMo-V2-Flash 与 Qwen3-Next-80B-A3B-Thinking，以及 OpenRouter（如 GPT-3.5 Turbo、GPT-4 Turbo、o1、o3 Mini、o4 Mini）和 Vercel AI Gateway 上的一批模型。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream, or no longer offered as chat models, are removed from the built-in lists — for example GPT-Realtime-2.1 under OpenAI; Gemini 3.1 Flash Live Preview and Nano Banana 2 Lite under Google; the Devstral models, Mistral Large 2.1, Mistral Nemo and Pixtral Large under Mistral; GLM-5.3 under NVIDIA NIM; GLM-4.5, MiMo-V2-Flash and Qwen3-Next-80B-A3B-Thinking under Hugging Face; plus a number of models on OpenRouter (such as GPT-3.5 Turbo, GPT-4 Turbo, o1, o3 Mini and o4 Mini) and Vercel AI Gateway. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 深色模式下，文件页「预览 / 源码」切换按钮看不清当前选中的是哪一个；鼠标悬停在另一个上时，看起来也像已经切换了过去
- 选中多行文字时，划词工具条会挡住选中的内容；结果卡出现在选区上方时也会挡住，选区很长时还可能开到屏幕外 ([#93](https://github.com/maotoumao/Cebian/issues/93))
- 模型调用工具时参数很长（例如一次写入很大的文件），生成过程不再越来越慢、内存占用也不再越涨越高
- Anthropic 账号所在组织把思考强度上限设在「高」以下时，较新的 Claude 模型（Claude Opus 5 / 5.5、Sonnet 5.5、Haiku 5.5、Fable 5.1）即使选了「低」或「中」思考也不再报 `Invalid effort level`
- 同一对话里先用其他模型调用过工具、再换到 OpenAI 的 GPT-5.4 或 GPT-5.5 时，不再报 `Missing namespace for function_call`
- OpenRouter 上的 Claude 最新版别名（如 Anthropic: Claude Sonnet Latest）每次调用工具后不再丢掉之前的思考内容
- 通过 Google 接口使用 Gemini 模型时，工具参数里限定的固定取值（例如操作类型只能是几个指定值）现在会被模型遵守，传错取值的情况会减少

- In dark mode, the "Preview / Source" toggle on the file page made it hard to tell which one was selected, and hovering over the other one looked as if it had been switched to
- When selecting several lines of text, the selection toolbar covered part of the selected text; the result card did too when it opened above the selection, and for very long selections it could open off-screen ([#93](https://github.com/maotoumao/Cebian/issues/93))
- Generation no longer gets slower and slower, with memory use climbing, when a model calls a tool with very long arguments, such as writing a very large file in one go
- Newer Claude models (Claude Opus 5 / 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.1) no longer fail with `Invalid effort level` at "Low" or "Medium" thinking when the Anthropic account's organization caps effort below "High"
- GPT-5.4 and GPT-5.5 on OpenAI no longer fail with `Missing namespace for function_call` when you switch to them in a chat where another model has already called tools
- The latest-version Claude aliases on OpenRouter (such as Anthropic: Claude Sonnet Latest) no longer lose their earlier thinking after each tool call
- Gemini models used through the Google API now respect fixed values in tool parameters (such as an action that must be one of a few given values), so they pass invalid values less often

## 1.8.2 - 2026-10-24

### 新增 / Added

- 设置 → 外观新增「语言」：可在跟随浏览器、English、简体中文、繁體中文之间切换界面语言，选择会被记住。在设置页切换后当前页面立即生效，其他已打开的页面重新打开或刷新后生效；划词翻译的默认目标语言、斜杠提示词里的 `{{ui_language}}`、日期格式与语音识别也随之切换。扩展名称等由浏览器自身显示的内容仍跟随浏览器语言 ([#50](https://github.com/maotoumao/Cebian/issues/50))
- 新增模型：Claude Haiku 5.5（GitHub Copilot），Gemini 4 Argon（Google、GitHub Copilot、OpenRouter、Vercel AI Gateway），DeepSeek V4.1 Flash 1017（Fireworks、Hugging Face、OpenRouter、Vercel AI Gateway），MiniMax-M3.1-Flash（MiniMax、MiniMax (CN)、Vercel AI Gateway）；其余提供商的内置模型列表也同步到了最新

- Settings → Appearance gains a "Language" option: switch the interface between Follow browser, English, 简体中文 and 繁體中文, and the choice is remembered. The settings page you change it in switches right away; other open pages switch after you reopen or refresh them. The default target language of selection translation, `{{ui_language}}` in slash prompts, date formats and speech recognition follow it too. The extension name and other text shown by the browser itself still follow the browser language ([#50](https://github.com/maotoumao/Cebian/issues/50))
- Added models: Claude Haiku 5.5 (GitHub Copilot), Gemini 4 Argon (Google, GitHub Copilot, OpenRouter, Vercel AI Gateway), DeepSeek V4.1 Flash 1017 (Fireworks, Hugging Face, OpenRouter, Vercel AI Gateway) and MiniMax-M3.1-Flash (MiniMax, MiniMax (CN), Vercel AI Gateway); the built-in model lists of the other providers are refreshed too

### 变更 / Changed

- 部分模型的可选思考档随上游调整：例如 Anthropic 的 Claude Opus 5 与 Claude Haiku 5.5 可以选「关闭」，xAI 的 Grok 4.3 / 4.5 新增「极高」档，Xiaomi MiMo 的 MiMo-V2.6 系列只保留「关闭 / 高」两档，OpenRouter 上 OpenAI 的 o1 / o3 / o4-mini 系列与 Kimi Coding Plan 的 Kimi For Coding HighSpeed 不再提供「关闭」。之前选的档位不再可用时，会自动调整为该模型支持的档位（优先调到更高的最近一个可用档位，没有更高档时再往下调）
- 部分模型的上下文窗口随上游更新：例如 OpenAI Codex 的 GPT-6.1 Sol 从 272K 增至 500K，Mistral 的 Mistral Large 4 从 512K 增至 1M，Anthropic 的 Claude Sonnet 4.5 从 1M 调整为 200K；上下文用量和自动压缩按新的窗口计算
- 同一对话中途换模型后，之前模型的思考内容不再发给新模型。原先它会以普通文字发过去，新模型可能把它当成自己回复的一部分，把推理写进可见的回答里
- Kimi Coding Plan 改用 Kimi Code 官方客户端所用的 OpenAI 兼容接口

- Some models' thinking levels follow upstream changes: for example, Claude Opus 5 and Claude Haiku 5.5 on Anthropic can now be set to "Off", Grok 4.3 / 4.5 on xAI gain "Extra High", the MiMo-V2.6 models on Xiaomi MiMo now offer only "Off" / "High", and OpenAI's o1 / o3 / o4-mini models on OpenRouter and Kimi For Coding HighSpeed on the Kimi Coding Plan no longer offer "Off". A previously selected level that is no longer available is adjusted to one the model supports (the next level up first, or the next one down if there is none higher)
- Some models' context windows follow upstream updates: for example, GPT-6.1 Sol on OpenAI Codex grows from 272K to 500K, Mistral Large 4 on Mistral from 512K to 1M, and Claude Sonnet 4.5 on Anthropic changes from 1M to 200K; context usage and auto-compaction follow the new windows
- After you switch models in the middle of a chat, the previous model's thinking is no longer sent to the new model. It used to be sent as plain text, and the new model could take it as part of its own replies and write its reasoning into the visible answer
- The Kimi Coding Plan now uses the OpenAI-compatible endpoint of the official Kimi Code client

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 GitHub Copilot 的 GPT-5.5、GPT-5.4、GPT-5.4 mini、GPT-5 Mini、Claude Opus 4.7、Gemini 3.5 / 3.6 / 3.7 Flash、Kimi K2.7 Code 与 MAI-Code-1-Flash，OpenAI Codex 的 GPT-5.5 与 GPT-5.3 Codex Spark，OpenAI 的 GPT-5.2 Chat 与 GPT-5.3 Chat，Xiaomi MiMo 的 MiMo-V2.5 系列，Mistral 的 Mistral 7B 与 Mixtral 系列，NVIDIA NIM 的 Kimi K3 与 Nemotron 3 Super，以及 OpenRouter、Together AI、Vercel AI Gateway 上的一批模型。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example GPT-5.5, GPT-5.4, GPT-5.4 mini, GPT-5 Mini, Claude Opus 4.7, Gemini 3.5 / 3.6 / 3.7 Flash, Kimi K2.7 Code and MAI-Code-1-Flash under GitHub Copilot; GPT-5.5 and GPT-5.3 Codex Spark under OpenAI Codex; GPT-5.2 Chat and GPT-5.3 Chat under OpenAI; the MiMo-V2.5 models under Xiaomi MiMo; Mistral 7B and the Mixtral models under Mistral; Kimi K3 and Nemotron 3 Super under NVIDIA NIM; plus a number of models on OpenRouter, Together AI and Vercel AI Gateway. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 修复在侧边栏对话页按 Tab 时，界面可能偏移出半个历史记录页并卡住、只能重开侧边栏才能恢复的问题 ([#91](https://github.com/maotoumao/Cebian/issues/91))
- 模型发出的工具调用参数无法解析为 JSON 时，不再带着解析出的残缺参数执行，而是作为一次失败的调用把原始参数返回给模型，让它重新调用
- 工具参数的字符串里出现以 `\u` 开头、但不是合法转义的文本（如 LaTeX 的 `\usepackage`）时，不再丢失参数字段
- 工具只返回空白内容时，走 OpenAI（含 OpenAI 兼容）或 Google 接口的模型不再报 400 错误
- 经 LiteLLM 等 OpenAI 兼容代理接入的自定义提供商，思考内容不再显示在回答之后
- Mistral 的模型长时间思考或长回复时，不再因请求超时在中途被中断

- Fixed pressing Tab on the side panel chat page sometimes shifting half of the history page into view and getting stuck there until the side panel was reopened ([#91](https://github.com/maotoumao/Cebian/issues/91))
- A tool call whose arguments can't be parsed as JSON no longer runs with the partially parsed arguments; it fails and the raw arguments go back to the model so it can call the tool again
- Tool-call arguments no longer lose fields when a string contains text starting with `\u` that isn't a valid escape, such as LaTeX's `\usepackage`
- Tools that return only whitespace no longer cause a 400 error on models served through OpenAI (including OpenAI-compatible) or Google APIs
- Custom providers behind OpenAI-compatible proxies such as LiteLLM no longer show thinking after the answer
- Mistral models are no longer cut off by the request timeout during long thinking or long replies

## 1.8.1 - 2026-10-10

### 新增 / Added

- 新增模型：Claude Sonnet 5.5（Anthropic、GitHub Copilot），Claude Haiku 5.5（Anthropic、OpenRouter、Vercel AI Gateway），GPT-6.1 Sol（OpenAI、OpenAI Codex、GitHub Copilot），Mistral Large 4（Mistral、OpenRouter、Vercel AI Gateway）；其余提供商的内置模型列表也同步到了最新
- 设置页的 MCP 服务器卡片会显示最近一次连接失败的原因（如鉴权失败、服务器拒绝）；打开该页时会在后台试连已启用的服务器，不必先开一个对话才知道能不能连上 ([#81](https://github.com/maotoumao/Cebian/issues/81))
- 自定义提供商的模型新增「工具调用」开关：只支持对话、不支持 function calling 的模型关掉它后即可正常使用，请求不再携带工具。同一对话里从能调用工具的模型切换过来也能继续，之前的工具调用会以文字形式保留在上下文中。记忆整理要靠工具完成，不会使用这类模型 ([#83](https://github.com/maotoumao/Cebian/issues/83))
- 录制可以同时记录网络请求：录制按钮旁的「录制选项」里可勾选「页面操作」与「网络请求」（网络请求默认关闭）。接口调用、页面加载与 WebSocket / EventSource 会和操作排在同一条时间线上发给模型，完整记录（含请求与响应内容）在发送时保存为 HAR 文件，放在该对话工作目录的 `recordings/` 下。能识别出的令牌、密码等敏感值会被打码，Cookie 从不记录，静态资源不录，已识别的常见统计 / 监控服务的请求会被过滤。Chrome 录制期间会显示调试提示条；Firefox 首次使用需授予权限，且只记录请求信息（含请求体）、不含响应内容 ([#16](https://github.com/maotoumao/Cebian/issues/16))
- 输入框旁的「上下文用量」小窗新增「立即压缩」：上下文增长到压一次能明显减少占用时出现，可以在达到自动压缩阈值之前，手动把较早的历史压成摘要以节省后续的 token；关掉自动压缩时同样可用，压缩中可随时停止 ([#85](https://github.com/maotoumao/Cebian/issues/85))
- 自定义提供商的模型列表支持多选：点「选择」后可勾选或全选模型，一次删除 ([#86](https://github.com/maotoumao/Cebian/issues/86))

- Added models: Claude Sonnet 5.5 (Anthropic, GitHub Copilot), Claude Haiku 5.5 (Anthropic, OpenRouter, Vercel AI Gateway), GPT-6.1 Sol (OpenAI, OpenAI Codex, GitHub Copilot) and Mistral Large 4 (Mistral, OpenRouter, Vercel AI Gateway); the built-in model lists of the other providers are refreshed too
- MCP server cards in Settings now show why the last connection attempt failed (e.g. rejected credentials or a refused request); opening the page also tries to connect enabled servers in the background, so you no longer have to start a chat to find out whether a server works ([#81](https://github.com/maotoumao/Cebian/issues/81))
- Custom provider models gain a "Tool calling" switch: turn it off for chat-only models without function calling support and they work normally, with requests carrying no tools. A chat can also switch to such a model from one that used tools; earlier tool calls stay in the context as text. Memory organizing needs tools, so it never uses such a model ([#83](https://github.com/maotoumao/Cebian/issues/83))
- Recordings can capture network requests too: "Recording options" next to the record button lets you choose "Page actions" and "Network requests" (network requests are off by default). API calls, page loads and WebSocket / EventSource traffic go to the model on the same timeline as your actions, and the full log (including request and response contents) is saved as a HAR file in the chat's workspace under `recordings/` when you send. Recognizable tokens, passwords and other secrets are redacted, cookies are never recorded, static assets aren't recorded and recognized requests to common analytics and monitoring services are filtered out. Chrome shows a debugging bar while recording; in Firefox the first use asks for a permission, and only request details (including request bodies) are recorded, without response contents ([#16](https://github.com/maotoumao/Cebian/issues/16))
- The "Context used" popover next to the input gains "Compact now". It appears once compacting would noticeably shrink the context, so you can fold earlier history into a summary before the automatic threshold is reached and save tokens on later turns. It also works with automatic compaction turned off, and you can stop it while it runs ([#85](https://github.com/maotoumao/Cebian/issues/85))
- The model list of a custom provider supports multi-select: click "Select", check models (or select all) and delete them in one go ([#86](https://github.com/maotoumao/Cebian/issues/86))

### 变更 / Changed

- OpenAI Codex 下的 GPT-6 Sol / Luna 现在可以选择「关闭思考」档
- 部分模型的可选思考档随上游调整：例如 Anthropic 的 Claude Opus 5 不再提供「关闭思考」，Kimi Coding Plan 改为低 / 高 / 最高三档，Google 的 Gemini 3.1 Pro Preview 新增「中」档，Mistral 的 Magistral Medium 只保留「关闭 / 高」两档。之前选的档位不再可用时，会自动调整到该模型支持的最接近档位
- 修改 MCP 服务器或搜索引擎设置后，正在进行中的任务从下一次模型请求起就使用新的工具集，不必等到下一轮对话
- 修改自定义提供商的模型设置（上下文窗口、最大输出、推理、多模态、工具调用）后，已打开的对话从下一条消息（含重试、编辑重发）起就按新设置请求，不必新开对话
- 自定义提供商的「自动获取」改为先在弹窗中勾选要添加的模型（可搜索、可全选），不再把提供商返回的全部模型一次性加入列表；已在列表里的模型默认勾选，删掉的模型不会因再次获取而回来 ([#86](https://github.com/maotoumao/Cebian/issues/86))
- 文档补充真实扩展配图，覆盖上下文压缩、模型管理、备份、VFS 和输入工具，同步简体中文、繁体中文与英文说明。
- 更新三语使用文档与隐私说明，明确语音识别和联网功能的数据流向、备份恢复规则、浏览器差异及各项功能的使用限制。
- 官网增加三语搜索标题与摘要、产品与文档结构化数据、分享大图，并按真实内容历史提供 sitemap 更新时间；导航名称与文档地址保持不变。

- Under OpenAI Codex, GPT-6 Sol and Luna now offer the "off" thinking level
- Some models' thinking levels follow upstream changes: for example, Claude Opus 5 on Anthropic no longer offers "off", the Kimi Coding Plan now offers low / high / max, Gemini 3.1 Pro Preview on Google gains "medium", and Magistral Medium on Mistral now offers only "off" / "high". A previously selected level that is no longer available is adjusted to the closest level the model supports
- After you change MCP servers or search-engine settings, a task already in progress picks up the new tool set from its next model request instead of waiting for the next turn
- After you change a custom provider model's settings (context window, max output, reasoning, multimodal, tool calling), chats that are already open use them from the next message (including retries and edits) instead of requiring a new chat
- "Auto-fetch" for a custom provider now opens a dialog to pick which models to add, with search and select all, instead of adding every model the provider returns. Models already in the list start checked, so models you removed no longer come back on the next fetch ([#86](https://github.com/maotoumao/Cebian/issues/86))
- Documentation gains real extension screenshots for context compaction, model management, backups, VFS, and input tools, with captions in Simplified Chinese, Traditional Chinese, and English.
- Update the guides in all three languages and the privacy disclosures to clarify speech and network data flows, backup restore rules, browser differences, and feature limits.
- Add localized search titles and descriptions, product and documentation structured data, a large sharing image, and sitemap dates based on content history; navigation labels and document URLs stay unchanged.

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 DeepSeek 的 DeepSeek V4 Flash，GitHub Copilot 的 Claude Opus 4.5 / 4.6、Claude Sonnet 4 / 4.5、GPT-4.1、GPT-5.2、GPT-5.2 Codex 与 Gemini 3.1 Pro Preview，Moonshot 的 Kimi K2 预览版、K2 Thinking、K2 Turbo 与 K2.5，Together 的 DeepSeek V4 Pro（已改名为 DeepSeek V4 Pro 0813），以及 Vercel AI Gateway 的 Kimi K2 Thinking。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example DeepSeek V4 Flash under DeepSeek; Claude Opus 4.5 / 4.6, Claude Sonnet 4 / 4.5, GPT-4.1, GPT-5.2, GPT-5.2 Codex and Gemini 3.1 Pro Preview under GitHub Copilot; the Kimi K2 previews, K2 Thinking, K2 Turbo and K2.5 under Moonshot; DeepSeek V4 Pro under Together (renamed DeepSeek V4 Pro 0813); and Kimi K2 Thinking under Vercel AI Gateway. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 修复无法连接 Cloudflare 等会校验请求来源（Origin）的远程 MCP 服务器的问题 ([#81](https://github.com/maotoumao/Cebian/issues/81))
- 修复开着手机模式的标签页上，执行脚本被页面安全策略拦下后改用调试器执行时失败的问题，现在两者可以同时使用
- 修复打开开发者工具后手机模式按钮被误显示为已开启的问题
- Firefox 下不再显示无法使用的手机模式按钮
- 录制里输入、滚动和页面变化的时间改为按实际发生的时刻记录，不再滞后最多一两秒，事件顺序更准确
- 修复在新标签页中打开设置时，创建或恢复备份失败并提示「backup messages are not allowed from tab contexts」的问题 ([#87](https://github.com/maotoumao/Cebian/issues/87))
- 修复再次「自动获取」时，手动添加、但不在提供商模型列表中的模型被删掉的问题 ([#86](https://github.com/maotoumao/Cebian/issues/86))

- Fixed connecting to remote MCP servers that validate the request Origin, such as Cloudflare's ([#81](https://github.com/maotoumao/Cebian/issues/81))
- Fixed running scripts on a tab in mobile mode when the page's security policy forces the debugger fallback; both now work together
- Fixed the mobile mode button showing as on after opening DevTools
- The mobile mode button, which cannot work there, is no longer shown in Firefox
- Typing, scrolling and page changes in a recording are now timed by when they actually happened rather than up to a couple of seconds later, so events appear in the right order
- Fixed creating or restoring a backup failing with "backup messages are not allowed from tab contexts" when Settings is opened in a browser tab ([#87](https://github.com/maotoumao/Cebian/issues/87))
- Fixed "Auto-fetch" removing models you added manually that the provider's model list doesn't include ([#86](https://github.com/maotoumao/Cebian/issues/86))

## 1.8.0 - 2026-09-29

### 新增 / Added

- 新增「设置 → 对话 → 自动压缩超长对话」：可开关自动压缩，并用滑杆调整触发阈值（占模型上下文窗口的百分比，默认 80%）。此前触发点写死为「窗口 − 16384 token」，换算成百分比会随窗口漂移——128k 模型 87%、1M 模型要到 98.4% 才压，基本等于压不到就已经撑爆 ([#72](https://github.com/maotoumao/Cebian/issues/72))
- 输入框右下角新增上下文用量环：一眼看出当前会话占了模型上下文窗口的多少，点开显示已用 / 总量、自动压缩的触发比例；用量逼近压缩点时环会变色。数字与自动压缩用的是同一套估算，界面上的占用就是压缩判据比较的那个值
- 新增「设置 → 外观」：可调整对话字号（80%–150%）和对话字体（默认 / 衬线 / 等宽，浏览器支持读取本机字体时还可从本机已安装的字体中选择），只作用于消息与输入框，工具卡片等其余界面保持原样，并带实时预览；主题也可在这里直接选择跟随系统、浅色或深色 ([#75](https://github.com/maotoumao/Cebian/issues/75))
- 新增拖拽添加附件：把文件拖到侧边栏的聊天页（消息区或输入框都可以）即可添加，校验规则与点击上传一致，拖入文件夹会提示不支持；同时，在侧边栏其他位置松开文件也不会再被浏览器直接打开、把整个 Cebian 界面替换掉 ([#55](https://github.com/maotoumao/Cebian/issues/55))
- 新增模型：Claude Opus 5.5、Claude Fable 5.1（Anthropic、GitHub Copilot），GPT-6 Sol / Luna / Astra（OpenAI、OpenAI Codex、GitHub Copilot），Grok 4.7（xAI、GitHub Copilot），Gemini 3.8 Flash（Google、GitHub Copilot），DeepSeek V4.1 Flash（DeepSeek）。OpenAI Codex 下的 GPT-6 Sol / Luna 暂不提供「关闭思考」档

- Added Settings → Chat → Auto-compact long chats: a switch for automatic compaction plus a slider for the trigger threshold (a percentage of the model's context window, 80% by default). The trigger used to be hard-coded at "window − 16384 tokens", which drifts with window size — 87% on a 128k model but 98.4% on a 1M one, so large-window models would blow past the limit before compaction ever ran ([#72](https://github.com/maotoumao/Cebian/issues/72))
- Added a context-usage ring next to the composer: see at a glance how much of the model's context window the current chat is using, and click it for the exact amount and the threshold at which earlier history is compacted. The ring changes colour as usage approaches that threshold. It reports the same estimate automatic compaction uses, so the number on screen is exactly the one the threshold is compared against
- Added Settings → Appearance: adjust the chat font size (80%–150%) and chat font (default / serif / monospace, or — where the browser can read installed fonts — any font installed on your device). It applies to messages and the input box only, leaving tool cards and the rest of the interface unchanged, and comes with a live preview. The theme can also be picked here directly: system, light or dark ([#75](https://github.com/maotoumao/Cebian/issues/75))
- Added drag-and-drop attachments: drop files onto the sidepanel chat page — anywhere over the messages or the input box — to attach them, with the same checks as the upload button; dropped folders are reported as unsupported. Dropping a file anywhere else in the sidepanel no longer makes the browser open it in place of the whole Cebian interface ([#55](https://github.com/maotoumao/Cebian/issues/55))
- Added models: Claude Opus 5.5 and Claude Fable 5.1 (Anthropic, GitHub Copilot), GPT-6 Sol / Luna / Astra (OpenAI, OpenAI Codex, GitHub Copilot), Grok 4.7 (xAI, GitHub Copilot), Gemini 3.8 Flash (Google, GitHub Copilot) and DeepSeek V4.1 Flash (DeepSeek). Under OpenAI Codex, GPT-6 Sol and Luna don't offer the "off" thinking level for now

### 变更 / Changed

- 语音输入需要授权时，重复点击麦克风不再叠开多个授权页或 Chrome 设置页，而是切回已经打开的那个；标签页打不开时会给出提示
- 附件数量上限只计入能添加的文件：一次选中的文件里有不支持或超大的，不再占掉后面合格文件的名额；一批文件只能加进去一部分时，会提示有几个没有添加。粘贴图片与上传一样，只接受 PNG、JPEG、GIF、WebP 和 SVG ([#55](https://github.com/maotoumao/Cebian/issues/55))

- When voice input needs permission, clicking the mic again no longer stacks up duplicate permission or Chrome settings tabs — it switches back to the one already open, and shows a message if the tab can't be opened
- The attachment limit now only counts files that can actually be added: unsupported or oversized files in a selection no longer use up slots meant for the valid ones after them, and when only part of a batch fits you're told how many files were left out. Pasted images are accepted in the same formats as uploads — PNG, JPEG, GIF, WebP and SVG ([#55](https://github.com/maotoumao/Cebian/issues/55))

### 移除 / Removed

- OpenAI Codex 的模型列表不再显示 GPT-5.4 和 GPT-5.4 mini：ChatGPT 账户已无法使用这两个模型

- GPT-5.4 and GPT-5.4 mini are no longer listed under OpenAI Codex, as they are no longer available to ChatGPT accounts

### 修复 / Fixed

- 修复 Skill 的 `bgFetch:<match-pattern>` 域名权限可被 HTTP 重定向绕过的问题：受限请求现在会在网络层拒绝重定向，避免请求、凭据或响应流向声明范围外的地址；裸 `bgFetch` 仍保留原有的自动跟随行为
- 修复长会话在上下文写满后彻底卡死、已完成的工作全部白费的问题：AI 连续调用工具收集内容时，现在会在轮次中途自动压缩上下文，而不是只在用户发下一条消息前才压；压缩摘要生成失败时也不再原样重发整段超长上下文（那必然再次报错），改为丢弃最早的历史并在对话里标出；确实压不动时 AI 会主动暂停并说明原因，而不是反复报错。另外修正了中文内容的上下文用量估算——此前按英文经验值估算，中文被低估 2.7–4 倍，导致压缩触发过晚 ([#72](https://github.com/maotoumao/Cebian/issues/72))
- 修复在新设备上用「合并」方式恢复备份时，对话自定义指引、主题、模型、思考档位、自动压缩、页面交互等设置全部没有恢复的问题：合并现在会把本地从未设置过的项从备份补上，本地已经设置过的仍保留本地 ([#76](https://github.com/maotoumao/Cebian/issues/76))
- 修复选完文件立即发送时，还没读取完的附件被悄悄漏掉的问题：现在发送会先等所有已选文件读取完成 ([#55](https://github.com/maotoumao/Cebian/issues/55))
- 修复技能授权卡片等待确认期间，技能权限声明或脚本被修改后仍会执行新内容的问题：授权现在绑定当时的权限与脚本快照，内容变化会拒绝执行并要求重新授权；“始终允许”也只保存卡片中实际展示的权限 ([#79](https://github.com/maotoumao/Cebian/issues/79))

- Fixed an HTTP redirect bypass in Skill `bgFetch:<match-pattern>` URL permissions. Scoped requests now reject redirects at the network layer so requests, credentials and responses cannot escape the declared URL scope; unrestricted `bgFetch` keeps its existing automatic-follow behavior
- Fixed long chats wedging permanently once the context filled up, losing all the work already done. While the AI is making back-to-back tool calls, the context is now compacted mid-turn instead of only before the user's next message; when summarization fails, the over-long context is no longer resent verbatim (which could only fail again) — the earliest history is dropped and marked in the transcript instead; and when nothing can be compacted any further the AI pauses itself and explains why instead of failing over and over. Context-usage estimates for Chinese text were also corrected — they previously used an English-tuned heuristic that underestimated Chinese by 2.7–4×, so compaction triggered far too late ([#72](https://github.com/maotoumao/Cebian/issues/72))
- Fixed restoring a backup with "Merge" on a new device leaving custom chat instructions, theme, model, thinking level, auto-compaction, page-interaction and similar settings unrestored. Merge now fills in any setting that was never set locally from the backup, while settings you have already changed locally still keep their local value ([#76](https://github.com/maotoumao/Cebian/issues/76))
- Fixed attachments being silently dropped when you sent a message right after picking files that were still being read: sending now waits until every selected file has finished loading ([#55](https://github.com/maotoumao/Cebian/issues/55))
- Fixed a Skill executing modified permissions or script content when it changed while its permission card was awaiting confirmation. Authorization is now bound to the permissions and script snapshot shown at approval time; changed content is rejected and must be authorized again, and “Always allow” persists only the permissions actually displayed ([#79](https://github.com/maotoumao/Cebian/issues/79))

## 1.7.1 - 2026-09-15

### 新增 / Added

- 新增「设置 → 对话 → 联网搜索」：可调整 Bing、Brave、Google、DuckDuckGo、百度的顺序与启停，修改搜索地址、抽取脚本和适用场景，也可添加自定义引擎（如 Kagi、Startpage、自建 SearXNG）。AI 改用 `web_search` 工具取得标题、链接和摘要，不再自行拼接搜索地址、逐个打开引擎结果页；工具默认按配置顺序尝试，支持优先使用指定引擎，被拦截、没有结果或执行失败时自动尝试其余引擎，都没有结果时汇总各引擎的情况 ([#63](https://github.com/maotoumao/Cebian/issues/63))
- 支持从历史任意一轮的收尾 assistant 回复处分叉出独立的新会话：回复操作行新增「分叉」按钮，新会话保留截至该回复（含）的完整上下文，并复制分叉时的工作区文件，标题、模型、思考档沿用源会话且此后互不影响；历史面板给分叉会话标注来源，点击可回到源会话 ([#60](https://github.com/maotoumao/Cebian/issues/60))
- 支持给会话改名：点击页头标题、或在历史面板的会话菜单里选「重命名」，即可行内编辑（Enter 保存、Esc 取消），各窗口的页头与历史列表同步更新；改名不会改变会话在历史列表里的顺序
- 新增「设置 → 对话 → 自动生成会话标题」（默认开启）：首轮回复结束后，用 AI 生成的简短标题替换「首条消息截断」的默认标题；可关闭，也可指定生成标题所用的模型（默认与对话模型相同）。首轮期间已手动改名的会话不会被覆盖

- Added Settings → Chat → Web search: reorder or enable and disable Bing, Brave, Google, DuckDuckGo and Baidu; edit search URLs, extraction scripts and best-for hints; or add custom engines (Kagi, Startpage, a self-hosted SearXNG, …). The AI now uses the `web_search` tool to get titles, links and snippets instead of constructing search URLs and opening engine result pages itself. The tool follows the configured order by default, can try a specified engine first, automatically moves on after blocked searches, empty results or failures, and reports each engine's outcome when nothing usable was found ([#63](https://github.com/maotoumao/Cebian/issues/63))
- Fork an independent new chat from any turn-closing assistant reply in the history: a Fork button in the reply's action row creates a chat that keeps the full context up to and including that reply and copies the workspace files as they are at fork time, inheriting the source chat's title, model and thinking level while staying independent from then on; the history panel marks forked chats with their source, which opens the source chat on click ([#60](https://github.com/maotoumao/Cebian/issues/60))
- Rename chats: click the title in the header, or pick "Rename" from a chat's menu in the history panel, to edit it inline (Enter saves, Esc cancels); the header and history lists in every window update together, and renaming does not change the chat's position in the history list
- Added Settings → Chat → Auto-generate chat titles (on by default): after the first reply, the default "first message, truncated" title is replaced with a short AI-generated one; it can be turned off, and the model used for titles can be chosen (defaults to the conversation model). Chats renamed by hand during the first turn are left alone

### 变更 / Changed

- 设置页导航从 11 个平行入口收成 3 组 9 项：「连接」（AI 提供商、MCP 服务器）、「定制」（对话、提示词、技能、记忆、页面交互）、「系统」（数据、关于）。原「指引」与「高级」合并为「对话」，原「备份与恢复」与「文件系统」合并为「数据」，各项的具体设置不变。窄屏侧边栏里当前分节的图标会展开显示名称，组与组之间用分隔线区分；宽屏左栏显示分组标题。旧的 `#/instructions`、`#/advanced`、`#/backup`、`#/storage` 链接会自动跳到合并后的新分节
- 新会话的默认标题统一为「首条消息压成一行后取前 50 字」，超长以 … 结尾（此前侧边栏用 `...`、划词「在侧边栏继续」取 48 字）

- The Settings navigation collapses 11 flat entries into 3 groups of 9: Connect (AI providers, MCP servers), Customize (Chat, Prompts, Skills, Memory, Page interaction) and System (Data, About). The former Instructions and Advanced sections merge into Chat, and Backup & Restore plus Filesystem merge into Data; every individual setting stays as it was. In the narrow sidepanel the active section's icon expands to show its name and groups are separated by dividers; the wide layout shows group headings in the sidebar. Old `#/instructions`, `#/advanced`, `#/backup` and `#/storage` links redirect to the merged sections
- The default title of a new chat is now consistently the first message collapsed to one line and cut to 50 characters, ending in … when truncated (previously the sidepanel used `...` and "Continue in sidepanel" cut at 48)

### 修复 / Fixed

- 调用 MCP 工具的对话在回答完成几十秒后「消失」、只剩转圈的工具卡片：MCP 服务端不返回 `structuredContent` 时，工具结果里会多出一个值为 undefined 的字段，导致该结果及本轮之后的所有消息都无法写入会话存储；扩展后台被浏览器回收后重新打开，就只剩下第一次工具调用之前的内容。现已修正字段写法，并在存储层递归剔除这类字段、对仍不合规的消息用 JSON 归一化后再写入，不再让一条消息卡住整轮对话的保存 ([#74](https://github.com/maotoumao/Cebian/issues/74))

- Replies that used an MCP tool "vanished" tens of seconds after finishing, leaving only spinning tool cards: when the MCP server returned no `structuredContent`, the tool result carried a field whose value was undefined, so that result and every later message of the turn could not be written to chat storage; once the browser suspended the extension's background worker and it came back, only the content before the first tool call was left. The field is now written correctly, the storage layer strips such fields recursively, and a message that still fails the durability check is JSON-normalized before writing, so one message can no longer block saving the rest of the turn ([#74](https://github.com/maotoumao/Cebian/issues/74))

## 1.7.0 - 2026-09-05

### 新增 / Added

- VFS 文件浏览器升级为通用预览器：HTML 文件在独立的沙箱页里直接渲染成网页（内联脚本与 CDN 脚本都能跑，但拿不到扩展 API 和 Cebian 的数据），页头可随时切到源码；PDF 直接按页阅读，底部有页码与缩放；源代码按语言高亮并带行号；SVG 既能看图也能看源码。Firefox 不支持沙箱页，HTML 预览退化为不运行脚本的静态渲染 ([#48](https://github.com/maotoumao/Cebian/issues/48))
- 新增 `artifact` 技能（随 Release 附件提供，设置页 → 技能 → 导入即可）：教 agent 在用户想要「一个能打开看的东西」时——报表、仪表盘、数据可视化、可交互小工具、原型稿、落地页、小游戏——产出单文件 HTML 写进会话工作区并给出链接，在 VFS 预览器里直接渲染；内含沙箱约束说明、设计准则与起步骨架

- The VFS file browser is now a general-purpose previewer: HTML files render as a live page inside an isolated sandbox (inline and CDN scripts run, but cannot reach the extension APIs or Cebian's data), with a Source toggle in the header; PDFs open as scrollable pages with a page indicator and zoom; source code is syntax-highlighted with line numbers; SVGs can be viewed as an image or as source. Firefox has no sandbox pages, so HTML preview there falls back to a static render without scripts ([#48](https://github.com/maotoumao/Cebian/issues/48))
- New `artifact` skill (shipped as a release attachment; import it from Settings → Skills): teaches the agent to answer "I want something I can open" — reports, dashboards, data visualizations, interactive tools, mockups, landing pages, small games — with a single self-contained HTML file written to the session workspace and linked back, rendering directly in the VFS previewer; includes the sandbox constraints, design fundamentals and a starter skeleton

### 变更 / Changed

- VFS 页面的路径栏改为按语义显示：`/workspaces` 显示为「工作区」，`~/.cebian` 显示为「Cebian」，会话目录用会话标题代替 UUID（悬停可见 UUID），超过四层的路径把中间层级折叠成「…」下拉。需要真实路径时用页头新增的「复制路径」一键复制 ([#48](https://github.com/maotoumao/Cebian/issues/48))
- VFS 文件页去掉了内容外框：文件名进入路径栏，行数、大小、页数等元信息与预览/源码切换、复制、下载一起收进页头，正文直接铺满页面。Markdown 与纯文本保留阅读宽度居中，代码全宽不换行 ([#48](https://github.com/maotoumao/Cebian/issues/48))

- The VFS page's path bar now reads semantically: `/workspaces` shows as "Workspaces", `~/.cebian` as "Cebian", conversation folders show the conversation title instead of the UUID (hover to see it), and paths deeper than four levels collapse the middle into a "…" menu. When you need the real path, the new Copy path button in the header copies it in one click ([#48](https://github.com/maotoumao/Cebian/issues/48))
- The VFS file page drops the framed content box: the file name lives in the path bar, metadata such as lines, size and page count sits in the header next to the Preview/Source toggle, copy and download, and the content fills the page. Markdown and plain text keep a centered reading width; code runs full width without wrapping ([#48](https://github.com/maotoumao/Cebian/issues/48))

## 1.6.0 - 2026-08-31

### 新增 / Added

- 历史对话列表支持置顶与归档：置顶的会话固定在列表最前，不会被后来的对话挤下去；归档的会话收进列表底部默认折叠的「已归档」分组，看得见但不碍事。悬停任一会话即可一键置顶，归档与删除收在「更多操作」菜单里 ([#45](https://github.com/maotoumao/Cebian/issues/45))
- 历史对话列表支持多选批量操作：在会话的「更多操作」菜单里选「选择」进入选择模式，点选若干会话后一次性置顶、归档或删除。按住 Shift 点击可选中一整段连续的会话，适合清理一次性开出来的临时对话 ([#45](https://github.com/maotoumao/Cebian/issues/45))

- The chat history list now supports pinning and archiving: pinned chats stay at the top of the list instead of being pushed down by newer ones, and archived chats move into a collapsed "Archived" group at the bottom — visible but out of the way. Hover any chat to pin it in one click; archive and delete live in its More actions menu ([#45](https://github.com/maotoumao/Cebian/issues/45))
- The chat history list now supports multi-select: pick "Select" from a chat's More actions menu to enter selection mode, then pin, archive or delete several chats at once. Shift-click selects a whole run of consecutive chats, which is handy for clearing out one-off side conversations ([#45](https://github.com/maotoumao/Cebian/issues/45))

### 变更 / Changed

- 用 `/` 选中一条提示词后，不再把整段正文粘进输入框，而是在输入框首行左端挂一枚带色的 `/名字` 标记，你的话从它右边接着写——不额外占一行，也不撑高输入框，再长的模板都不会把你正要写的话淹掉。可以只挂着标记直接发（此时提示词本身就是这一轮的请求）。标记不是文字：选不中它的一部分，光标也进不去；把光标移到最前面按一下退格即可整个摘掉。发出去的消息就以 `/名字` 开头、后面接你自己打的话，和普通文字一个样式 ([#53](https://github.com/maotoumao/Cebian/issues/53))
- 模型选择器现在会明确标出已不可用的模型（被提供商下架、自定义模型被删、或该提供商的凭据已移除），并在发送前就提示重新选择，而不是等请求发出去才失败。对话输入框与设置页里的模型选择器都适用 ([#62](https://github.com/maotoumao/Cebian/issues/62))

- Picking a prompt with `/` no longer pastes the whole body into the input box. Instead a tinted `/name` marker sits at the start of the first line and your own words continue to the right of it — no extra line, no taller input box, so a long template can't bury the message you're actually writing. You can also send with just the marker, and the prompt becomes the request. The marker is not text: you cannot select part of it and the caret cannot go inside it; move the caret to the very start and press Backspace to take it off in one go. The sent message simply starts with `/name` followed by whatever you typed, as plain text like the rest of it ([#53](https://github.com/maotoumao/Cebian/issues/53))
- The model picker now clearly flags a model that is no longer available (removed by the provider, deleted from a custom provider, or left without credentials) and asks you to pick another one before sending, instead of failing once the request goes out. This applies to the composer and to the model pickers in Settings ([#62](https://github.com/maotoumao/Cebian/issues/62))

### 修复 / Fixed

- 会话所用的模型被提供商移除后，切回该会话并改用其它仍然可用的模型，发送时仍报 `No model selected or model not found` 且这一轮消息不会被保存；现在会正确采用你当下选择的模型。同一问题还会让这类旧会话无法重试、编辑消息和切换分支，一并修复 ([#62](https://github.com/maotoumao/Cebian/issues/62))

- After a provider dropped the model a chat was using, switching that chat to another still-available model and sending kept failing with `No model selected or model not found`, and the message was lost. The model you pick now takes effect. The same problem also broke retry, message editing and branch switching on those chats; all are fixed ([#62](https://github.com/maotoumao/Cebian/issues/62))

## 1.5.1 - 2026-08-22

### 新增 / Added

- 官网首页与安装文档新增 Firefox 附加组件商店入口
- AI 回复中的 LaTeX 数学公式现在渲染为真正的公式（支持行内 `$...$`、`\(...\)` 与块级 `$$...$$`、`\[...\]`），深浅色主题下均清晰可读；块级公式悬停可复制 LaTeX 源码；朗读时公式读作其 LaTeX 源码，货币金额（如 $5）不会被误认成公式 ([#61](https://github.com/maotoumao/Cebian/issues/61))
- 悬浮球、划词工具条与每个工具条动作现在都能限定生效页面：在「设置 → 页面交互」里各自配置「仅在这些页面生效」与「但排除这些页面」（Chrome match pattern，如 `*://*.example.com/*`；留空即所有页面，排除优先）
- 页面匹配规则说明新增「查看配置规则」入口，可直接打开 MDN 的完整语法文档
- 划词工具条的动作现在可以自己配置：内置的解释 / 翻译 / 总结可改系统提示词、限定生效页面、调整顺序或关掉；内置提示词会按界面语言提供默认内容，未覆盖时自动回落，编辑页中的设置也可一键重置。也可以新建自己的动作，自定义按钮名称，并用 `{{selected_text}}` 等变量写提示词模板（可用变量：选中文本、选区周边文本、页面 URL、页面标题、当前日期、界面语言）。动作列表集中展示名称、范围与启用状态，排序和删除等低频操作收在「更多操作」菜单
- 划词动作支持输出后处理脚本：写一个 `transform(text, vars)` 函数对 AI 的输出做加工，返回要显示的字符串；`vars` 与提示词模板同一套环境变量。脚本在一次性沙箱中执行——拿不到任何浏览器扩展 API，跑完或超时（5 秒）即销毁，不会影响其它功能；脚本出错时原样显示原始输出并附上错误原因，方便排查。脚本仍能访问网络，故只运行你自己信得过的脚本

- Added a Firefox Add-ons store link to the website homepage and installation guide
- LaTeX math in AI responses now renders as real formulas (inline `$...$` / `\(...\)` and block `$$...$$` / `\[...\]`), clearly readable in both light and dark themes; hover a block formula to copy its LaTeX source; read-aloud speaks the LaTeX source, and currency amounts (e.g. $5) are no longer mistaken for math ([#61](https://github.com/maotoumao/Cebian/issues/61))
- The floating ball, the selection toolbar and every toolbar action can now be scoped to specific pages: each has its own "show only on these pages" and "except on these pages" lists under Settings → Page interaction (Chrome match patterns such as `*://*.example.com/*`; empty means every page, and exceptions win)
- Page match-pattern guidance now includes a "View configuration rules" link to the full MDN syntax documentation
- Selection toolbar actions are now configurable: edit the system prompt for built-in Explain / Translate / Summarize actions, scope them to certain pages, reorder them or turn them off. Built-in prompts have localized defaults, fall back automatically when not overridden, and the settings shown in the editor can be reset with one click. You can also add your own actions with a custom button name and a prompt template using variables such as `{{selected_text}}` (available: selected text, surrounding text, page URL, page title, current date, interface language). The action list keeps names, scope and enabled state easy to scan while moving infrequent reorder and delete commands into a More actions menu
- Selection actions can post-process their output with a script: define a `transform(text, vars)` function that returns the string to display, where `vars` carries the same environment variables as prompt templates. It runs in a throwaway sandbox — no access to any browser extension APIs, torn down as soon as it finishes or times out (5 s) so it cannot affect anything else; if the script fails, the original output is shown unchanged along with the reason so you can debug it. Scripts can still reach the network, so only run ones you trust

### 变更 / Changed

- 移除单独的「翻译目标语言」设置；内置翻译动作默认翻译为界面语言，需要其它目标语言时可直接修改该动作的系统提示词
- Firefox 版本现通过浏览器内置的数据同意机制声明会把用户主动提交的聊天、网页上下文、浏览活动、书签与认证信息发送给用户配置的 AI / MCP 服务，并将最低支持版本调整为 Firefox 140
- AI 回复流式输出时改为按块增量渲染，公式与代码高亮不再随每个字符全量重渲染，长回复输出更流畅 ([#61](https://github.com/maotoumao/Cebian/issues/61))
- AI 回复的流式更新现在按 80 毫秒窗口合并、只传输新增内容（此前每个模型输出片段都全量重发整条消息），长回复与工具调用期间的 CPU 占用大幅降低，打字机效果保持连贯
- 技能的 `matched-url` 改用与扩展其它部分一致的 Chrome match pattern 语法（如 `https://github.com/*`），不再用 picomatch glob；旧写法仍能向 AI 传达意图，新技能建议改用新语法
- 代码编辑器在 macOS 上的块注释快捷键改为 `Ctrl-Shift-A`，避免与使用 `Alt-A` 输入特殊字符的键盘布局冲突；整行选择与扩大语法选择现在也会按移动方向自然扩展

- Removed the separate translation target language setting. The built-in Translate action now targets the interface language by default; edit its system prompt to use another language
- The Firefox build now uses the browser's built-in data consent mechanism to disclose that user-submitted chats, page context, browsing activity, bookmarks, and authentication information are sent to user-configured AI/MCP services, and now requires Firefox 140 or later
- Streaming responses now render incrementally block by block, so formulas and code highlighting no longer re-render on every character, making long responses smoother ([#61](https://github.com/maotoumao/Cebian/issues/61))
- Streaming updates are now coalesced into 80 ms windows and carry only newly generated content (previously every model output chunk re-sent the entire message), greatly reducing CPU usage during long responses and tool calls while keeping the typing effect smooth
- A skill's `matched-url` now uses the same Chrome match-pattern syntax as the rest of the extension (e.g. `https://github.com/*`) instead of picomatch globs; older globs still convey intent to the AI, but new skills should use the new syntax
- The code editor's block-comment shortcut on macOS is now `Ctrl-Shift-A`, avoiding conflicts with keyboard layouts that use `Alt-A` for special characters; whole-line and parent-syntax selections now also extend naturally in the direction of movement

### 修复 / Fixed

- 修复 AI 回复中的粗体紧邻中日韩标点与后续文字时，Markdown 强调标记会原样显示的问题
- 修复自定义操作编辑器中长提示文本会把光标撑高的问题；已添加的页面匹配规则现在以普通文本显示，并可直接编辑，无需删除后重新添加
- 修复读取页面、截图、PDF 或划词后处理遇到一次临时初始化失败后会持续报错、只能重启浏览器恢复的问题；现在后续操作会自动重试

- Fixed Markdown emphasis markers appearing literally in AI responses when bold text ended with CJK punctuation and was immediately followed by more text
- Fixed long placeholder text stretching the caret in the custom action editor; saved page match patterns now appear as plain text and can be edited directly instead of being removed and re-added
- Fixed page reading, screenshots, PDF processing, or selection-action post-processing continuing to fail after one temporary initialization error and requiring a browser restart; later operations now retry automatically

## 1.5.0 - 2026-08-15

### 新增 / Added

- 支持编辑已发送的消息：鼠标悬停在自己的消息气泡或下方操作区可复制、编辑文案，点击「发送」后 AI 会从这条消息重新生成回复（附件保持不变） ([#44](https://github.com/maotoumao/Cebian/issues/44))
- 消息支持分支切换：编辑或重试产生的历史版本不再被删除，存在并列版本的消息会在气泡下方操作区显示「‹ n/m ›」切换器，可在不同提问 / 回复版本间来回切换，切走的分支随时可以切回来
- 所有密码类输入框新增显示 / 隐藏切换（眼睛图标），方便核对填入的内容：自定义 Provider 的 API Key、MCP 服务器的 Bearer Token、WebDAV 密码、备份加密与恢复密码

- Edit sent messages: hover over your own message bubble or its action area to copy or revise the text; after you click “Send,” the assistant regenerates its response from that message (attachments are preserved) ([#44](https://github.com/maotoumao/Cebian/issues/44))
- Branch switching on messages: past versions produced by editing or retrying are no longer deleted — messages with sibling versions show a "‹ n/m ›" switcher in the action area below the bubble, letting you flip between alternative prompts/responses and return to any branch at any time
- All password-style inputs gain a show/hide toggle (eye icon), making it easy to double-check what was entered: a custom provider's API Key, an MCP server's Bearer Token, the WebDAV password, and backup encryption/restore passwords

### 变更 / Changed

- 会话历史底层迁移为树状存储（首次启动自动无损迁移，原数据保留作保险）：这是消息编辑与分支切换的基础。备份格式保持兼容——新备份会额外携带分支信息（旧版本导入时忽略、仅还原当前分支），旧备份照常导入
- 重试不再删除旧回复：任意已完成的回复都可以重试（不再限于最后一条），被替换的版本保留为分支、可随时切回
- 上下文压缩的摘要卡片现在显示在压缩发生的时间点（对话末尾），而非插在历史中间；历史列表的消息数统计口径同步调整（不再计入摘要与授权卡片，包含所有分支）
- 读取本地文件页面（file:// 打开的 PDF / 网页）而扩展的「允许访问文件网址」权限未开启时，不再报无指向性的 "Failed to fetch"：AI 现在会明确说明原因，并给出可直接点击跳转的扩展设置页链接，开启后重试即可 ([#49](https://github.com/maotoumao/Cebian/issues/49))
- AI 回复下方的操作按钮顺序调整为「复制、重试、朗读」，让常用操作排列更符合使用顺序

- Chat history now uses a tree-structured store under the hood (migrated losslessly and automatically on first launch, with the original data kept as a safety net) — the foundation for message editing and branch switching. The backup format stays compatible: new backups additionally carry branch data (older versions ignore it and restore the current branch), and old backups import as before
- Retry no longer deletes the previous response: any completed response can be retried (not just the latest one), and replaced versions are kept as branches you can switch back to
- The context-compaction summary card now appears at the point in time when compaction happened (end of the conversation) instead of being inserted mid-history; the history list's message count changes accordingly (summaries and permission cards are no longer counted; all branches are included)
- Reading a local file:// page (a PDF or web page opened from disk) without the extension's "Allow access to file URLs" permission no longer fails with an unhelpful "Failed to fetch": the assistant now explains the cause and provides a clickable link that jumps straight to the extension settings page, so you can flip the toggle and retry ([#49](https://github.com/maotoumao/Cebian/issues/49))
- Actions below AI responses are now ordered Copy, Retry, then Read aloud, placing common actions in a more natural sequence

### 修复 / Fixed

- 修复自定义 Provider 中勾选「推理模型」后，system prompt 以 `developer` 角色发送、导致通义千问等第三方 OpenAI 兼容 API 返回 400 的问题；现在自定义模型一律使用 `system` 角色（OpenAI 端点会自动为推理模型转换，行为不受影响） ([#46](https://github.com/maotoumao/Cebian/issues/46), [#57](https://github.com/maotoumao/Cebian/issues/57))
- 修复自定义 Provider 的「最大输出 tokens」设置对硅基流动等第三方端点不生效的问题：此前该值以 `max_completion_tokens` 字段发送、被只认 `max_tokens` 的第三方静默忽略，回复会被服务端默认上限截断（表现为思考型模型只输出思考过程、没有正文）；现在自定义模型一律使用 `max_tokens` 字段 ([#54](https://github.com/maotoumao/Cebian/issues/54))

- Fixed custom-provider models marked as "reasoning" sending the system prompt with the `developer` role, which made third-party OpenAI-compatible APIs such as Qwen return 400; custom models now always use the `system` role (OpenAI endpoints auto-convert it for reasoning models, so behavior there is unchanged) ([#46](https://github.com/maotoumao/Cebian/issues/46), [#57](https://github.com/maotoumao/Cebian/issues/57))
- Fixed a custom provider's "max output tokens" setting having no effect on third-party endpoints such as SiliconFlow: the value was sent as `max_completion_tokens`, which providers that only understand `max_tokens` silently ignore, so replies got truncated at the server's default cap (visible as thinking models emitting only their thinking process and no answer); custom models now always send `max_tokens` ([#54](https://github.com/maotoumao/Cebian/issues/54))

## 1.4.2 - 2026-08-11

### 变更 / Changed

- 升级核心 AI 引擎 pi-ai / pi-agent-core 至 0.84.1，跟进上游模型目录更新（新增 Claude Opus 5、Kimi K3 系列与 Qwen Token Plan Individual 等可选模型，调整 xAI/Grok 目录，思考档位收窄为服务商已验证支持的档位），并带来一批服务商健壮性修复：OAuth 登录与刷新现在能正确响应取消且不会因请求卡住而长期占用凭证锁，工具参数的可空联合类型不再把 `null` 错转成其它值，同时修复 Anthropic 首个内容块丢失、Google / Gemini 工具调用回放、OpenAI Codex 跨账号复用连接等问题
- 思考档选择器现在按当前模型动态显示它真正支持的档位：不支持的档位不再出现（如无法关闭思考的模型不再显示「关闭」），支持的模型会多出「极高 / 最大」两档；已选档位超过所换模型上限时会自动夹到该模型的可用档并按此发送，让显示与实际生效保持一致

- Upgraded the core AI engine (pi-ai / pi-agent-core) to 0.84.1, picking up upstream model-catalog refreshes (new selectable Claude Opus 5, Kimi K3, and Qwen Token Plan Individual models, an adjusted xAI/Grok catalog, and thinking levels narrowed to those the provider has verified) and a batch of provider robustness fixes: OAuth login and refresh now honor cancellation without stalled requests holding the credential lock indefinitely, nullable tool-argument unions no longer coerce `null` into another value, and Anthropic initial content blocks, Google/Gemini tool-call replay, and OpenAI Codex cross-account connection reuse are handled correctly
- The thinking-level selector now adapts to the current model, showing only the levels it actually supports — unsupported ones no longer appear (e.g. a model that can't turn thinking off no longer shows "Off"), and models that support them gain "Extra High" and "Max"; a chosen level that exceeds a newly selected model's ceiling is clamped to that model's available range and sent accordingly, so what you see matches what runs

### 修复 / Fixed

- 录制结束后不再把完整录制内容（含页面 URL、输入值与操作轨迹）打印到浏览器控制台，避免敏感信息进入日志
- 加固了页面内容注入提示词结构的防护：网页标题、URL、页面元信息与选中文本中伪造的 `<memories>`、`<user_profile>` 结构标签此前不会被清除，可能让 AI 把网页伪造的内容误当作你的记忆或个人档案；现在会一并剥除
- 修复 AI 在同一轮里连续弹出两个提问表单时、后一个会顶掉前一个的问题；现在这类提问会依次逐个进行
- 修复在设置的文件编辑器里切换文件时、上一个文件在自动保存间隔内的未保存改动会丢失的问题；现在切走前会先把待存内容落盘
- 修复部分对话反复报错「Cannot read properties of null (reading 'length')」、导致无法继续发送的问题：个别模型返回或旧版本遗留的历史消息可能带上非法的空字段，现在会在发送前自动规整，不再整轮崩溃 ([#43](https://github.com/maotoumao/Cebian/issues/43))
- 修复记忆整理在「指定了整理专用模型、但该模型或其服务商后来被删除」时永久不再运行的问题；由于自动整理是后台静默任务，此前这种情况没有任何提示。现在会退回使用当前对话模型
- 修复大型会话备份恢复期间后台休眠可能中断分块缓冲或数据库写入的问题；恢复过程现在会持续保活，并拒绝重复提交同一批恢复数据

- A finished recording no longer dumps its full contents (page URLs, typed values, and action traces) to the browser console, keeping sensitive data out of logs
- Hardened the defense against web pages injecting prompt structure: forged `<memories>` and `<user_profile>` tags in page titles, URLs, page metadata, and selected text were previously left intact, which could make the assistant treat page-supplied content as your memories or profile; they are now stripped as well
- Fixed a case where the assistant popping up two question forms in the same turn would cancel the first; such prompts now run one at a time
- Fixed unsaved edits to the previous file being lost when switching files in the settings file editor within the auto-save window; pending changes are now flushed before switching away
- Fixed conversations repeatedly failing to send with "Cannot read properties of null (reading 'length')": certain model responses or history left over from older versions could carry an invalid empty field on a message, which is now normalized before sending so the turn no longer crashes ([#43](https://github.com/maotoumao/Cebian/issues/43))
- Fixed memory organization silently never running again once its dedicated model — or that model's provider — had been deleted; because automatic organization is a background task, this failure was invisible. It now falls back to the current chat model
- Fixed background suspension interrupting chunk buffering or database writes during large session-backup restores; restore operations now stay alive until completion and reject duplicate submissions of the same restore batch

## 1.4.1 - 2026-07-14

### 新增 / Added

- 新增「页面交互」（设置 → 页面交互，默认开启）：在网页上注入一个贴边的悬浮球，单击即可打开 / 关闭侧边栏，还可拖拽移动、松手后吸附到最近一侧并记住位置；选中文本时弹出一个可拖拽的划词工具条，提供「复制 / 解释 / 翻译 / 总结」，解释、翻译、总结的结果就地流式显示，可一键复制、点击外部关闭，或「在侧边栏继续」把这次问答固化成正式对话接着深聊；AI 处理时会带上页面标题与选区周边的少量上下文以提高准确度；工具条用的 AI 可单独配置（默认跟随对话模型，方便换用更小更省的模型），翻译目标语言可选（默认跟随界面语言）；悬浮球与工具条都能分别关闭，取词 / 录制进行时自动隐藏以免干扰 ([#19](https://github.com/maotoumao/Cebian/issues/19))
- 自定义 Provider 现在可为每个模型单独设置上下文窗口与最大输出 token：上下文窗口用于更准确地触发历史压缩，最大输出可限制单次回复长度，留空则各走默认 ([#41](https://github.com/maotoumao/Cebian/issues/41))
- 自定义 Provider 新增「高级设置 → 自定义 Headers」，可为兼容 OpenAI 的接口附加任意请求头（如 Azure 的 `api-key`、各类网关的鉴权头）；用请求头鉴权时把 API Key 留空即可，且这些请求头会随备份加密保存、不写入明文配置 ([#41](https://github.com/maotoumao/Cebian/issues/41))

- Added "Page interaction" (Settings → Page interaction, on by default): injects an edge-docked floating ball on web pages that opens/closes the sidebar with a click and can be dragged around — it snaps to the nearest side and remembers where you put it; selecting text pops up a draggable mini toolbar with Copy / Explain / Translate / Summarize, where Explain, Translate and Summarize stream their result inline — you can copy it, click outside to dismiss, or "Continue in sidebar" to turn the exchange into a full conversation and keep going; a little surrounding context (page title and text around the selection) is sent along to improve accuracy; the toolbar's AI is separately configurable (defaults to the conversation model, handy for a smaller, cheaper one) and the translation target language is selectable (defaults to your interface language); the ball and toolbar can each be turned off and auto-hide while element-picking or recording is in progress ([#19](https://github.com/maotoumao/Cebian/issues/19))
- Custom (OpenAI-compatible) providers can now set a per-model context window and max output tokens: the context window drives when history gets compacted, and max output caps a single reply's length; leave either blank to use the defaults ([#41](https://github.com/maotoumao/Cebian/issues/41))
- Custom providers gain "Advanced → Custom headers": attach arbitrary request headers to an OpenAI-compatible endpoint (e.g. Azure's `api-key` or a gateway's auth header); to authenticate via a header just leave the API Key empty, and these headers are saved encrypted with a backup rather than written to the plaintext config ([#41](https://github.com/maotoumao/Cebian/issues/41))

### 变更 / Changed

- 把「压缩模型」设置重命名为「上下文压缩模型」，并优化说明文案，让它更明确是指「对话过长时用来自动压缩历史的模型」
- 升级核心 AI 引擎 pi-ai / pi-agent-core 至 0.80.6，跟进上游模型目录更新（新增 GPT-5.6、Claude Sonnet 5 等可选模型）与新增更高的 `max` 思考档（对支持的模型可用），并带来一批服务商健壮性修复（长请求 token 上限、推理内容重放、重试判定、更清晰的错误信息等）
- 优化自定义 Provider 的模型列表交互：手动添加模型改为「先点按钮再输入」，输入 Model ID 后回车或点「添加」即可（此前是常驻输入框，容易输入后忘记点加号而没保存）([#41](https://github.com/maotoumao/Cebian/issues/41))

- Renamed the "Compaction model" setting to "Context compaction model" and refined its description to make clear it's the model used to automatically compact overly long conversations
- Upgraded the core AI engine (pi-ai / pi-agent-core) to 0.80.6, picking up upstream model-catalog refreshes (new selectable models such as GPT-5.6 and Claude Sonnet 5), a new higher `max` thinking level (where the model supports it), and a batch of provider robustness fixes (context-aware max-token caps, reasoning replay, retry classification, clearer error messages, etc.)
- Refined the model-list interaction for custom providers: adding a model manually is now "click to reveal, then type" — enter a Model ID and press Enter or click "Add" (previously an always-present input that was easy to fill in and then forget to click the plus) ([#41](https://github.com/maotoumao/Cebian/issues/41))

### 修复 / Fixed

- 自定义 Provider 点「自动获取」刷新模型列表时，不再清空你已为各模型设置的推理 / 多模态 / 上下文窗口等配置：仍存在的模型保留原设置，新模型补入，已消失的移除 ([#41](https://github.com/maotoumao/Cebian/issues/41))
- 编辑已存在的 MCP Server 时，清空全部自定义请求头现在能正确保存为「无」（此前因浅合并会保留旧请求头）

- Fixed refreshing a custom provider's model list via "Auto-fetch" wiping the per-model settings you had configured (reasoning / multimodal / context window, etc.): models still present keep their settings, new ones are added, and removed ones drop off ([#41](https://github.com/maotoumao/Cebian/issues/41))
- Fixed clearing all custom request headers while editing an existing MCP server not taking effect — it now correctly saves as "no headers" (a shallow merge previously kept the old headers)

## 1.4.0 - 2026-06-30

### 新增 / Added

- 文件浏览器现在把会话工作区目录（原本是一串 UUID）显示成「会话标题 · 日期」，并在进入某个工作区时于顶部展示该会话的标题与创建时间，让 AI 生成的文档更好找；设置新增「文件系统」一节，显示虚拟文件系统已用空间，并可一键打开文件浏览器 ([#26](https://github.com/maotoumao/Cebian/pull/26))
- AI 现在可以用 ask_user 一次性弹出包含多道问题的表单：每题可设单选 / 多选 / 自由文本，并可把某个选项设为默认；用户左右翻页填写、在最后一题统一提交，替代以往多轮逐个提问 ([#28](https://github.com/maotoumao/Cebian/issues/28))
- 新增「压缩模型」设置（设置 → 高级）：可单独指定上下文压缩（自动摘要过长对话）所用的模型，默认与对话模型相同，方便改用更小更省的模型来跑后台摘要 ([#40](https://github.com/maotoumao/Cebian/issues/40))
- 新增跨对话记忆（设置 → 记忆，默认关闭）：开启后 AI 会在对话中自行把关于你的持久信息存成本地 Markdown 文件（如身份、长期偏好、常用资源），下次新对话自动带上相关记忆；核心档案（名字、职业、无障碍特征等）固定写入单个 `user_profile.md` 并每轮完整注入，其余按需读取；所有记忆在设置页完全可见、可编辑、可删除，并可单独纳入备份/恢复；设置页还提供「整理记忆」按钮，一键合并重复、清理过时、规整你的记忆文件，也可开启自动整理（按间隔与新增量在后台定期进行） ([#29](https://github.com/maotoumao/Cebian/issues/29))

- The file browser now shows session workspace folders (previously raw UUIDs) as "conversation title · date", and displays the conversation's title and creation time at the top when you open a workspace, making AI-generated documents easier to find; Settings gains a "Filesystem" section that shows used space and opens the file browser in one click ([#26](https://github.com/maotoumao/Cebian/pull/26))
- The AI can now use ask_user to present a single form containing multiple questions: each can be single-select, multi-select, and/or free text, with an option markable as the default; you page through them and submit on the last question, replacing the old one-question-at-a-time prompts ([#28](https://github.com/maotoumao/Cebian/issues/28))
- Added a "Compaction model" setting (Settings → Advanced): you can pick a separate model for context compaction (auto-summarizing overly long conversations), defaulting to the conversation model, so a smaller and cheaper model can handle background summaries ([#40](https://github.com/maotoumao/Cebian/issues/40))
- Added cross-conversation memory (Settings → Memory, off by default): once enabled, the AI saves durable facts about you as local Markdown files during chats (identity, long-term preferences, where your things live) and automatically brings the relevant ones into new conversations; core profile facts (name, role, accessibility, etc.) live in a single `user_profile.md` injected in full every turn, while the rest are read on demand; every memory is fully visible, editable, and deletable in Settings, and can be included separately in backup/restore; Settings also has an "Organize memory" button that consolidates duplicates, drops stale notes, and tidies your memory files in one pass, or you can enable auto-organize to run it periodically in the background based on a minimum interval and how many new memories have accumulated ([#29](https://github.com/maotoumao/Cebian/issues/29))

### 变更 / Changed

- 升级核心 AI 引擎 pi-ai / pi-agent-core 至 0.80，跟进上游的模型目录更新与服务商兼容性修复；同步升级构建工具链（WXT、CodeMirror）
- 优化 AI 的联网搜索：现在优先用通用搜索引擎（Bing / Brave / Google / DuckDuckGo，中文场景以百度兜底）并直接定位搜索结果区读取，不再默认在当前网站里搜、也不再靠猜域名乱开标签页，找网站和资料更快更准
- 统一并优化侧边栏对话区的图标按钮观感：输入框工具栏、发送/麦克风、复制/朗读/重试等按钮现在大小与内边距一致、点按更从容；模型名称、思考档文字略微加大，输入框最小高度也略有增加
- 设置页顶部导航显示「纯图标」的宽度上限由 640px 提高到 800px：更宽的窗口下才切换为带文字的标签页

- Upgraded the core AI engine (pi-ai / pi-agent-core) to 0.80, picking up upstream model-catalog refreshes and provider compatibility fixes; also bumped the build toolchain (WXT, CodeMirror)
- Improved the AI's web search: it now prefers a general search engine (Bing / Brave / Google / DuckDuckGo, with Baidu as a Chinese fallback) and reads the results region directly instead of searching within the current site or guessing domains and opening dead tabs — finding sites and information faster and more accurately
- Unified and refined the sidepanel chat icon buttons: the composer toolbar, send/mic, and copy/read-aloud/retry buttons now share a consistent size and padding for more comfortable tapping; the model name and thinking-level labels are a touch bigger, and the composer's minimum height was increased a little
- Raised the width below which the Settings top navigation shows icon-only tabs from 640px to 800px, so labeled tabs now require a wider window

### 修复 / Fixed

- 修复站点在移动端（≤820px）导航栏中"赞助"和语言标签文字因 flex 压缩折行的问题；移动端赞助按钮退化为纯图标，极窄屏（≤380px）同步隐藏语言标签文字
- 语音输入改为「本地优先、云端兜底」：本地语音引擎不可用的浏览器（如 Edge）现在自动改用云端识别，不再误报「本设备的本地语音识别不支持当前语言」；云端识别连接失败时给出明确的网络提示 ([#33](https://github.com/maotoumao/Cebian/pull/33))
- 修复从某个对话进入设置后点返回会落到新对话的问题：现在返回会回到进入设置前正在查看的对话
- 修复在进行中的对话里进入设置再返回后，左下角模型选择器被重置为「未选中」的问题：返回正在运行的对话现在会正确恢复该对话所用的模型与思考档
- 修复 skill 导入时错误拒绝合法的 `vfs.read`、`vfs.write`、`bgFetch`、`bgFetch:<pattern>` 权限声明；声明了这些权限的 skill 此前在导入预览时会报 `unsupportedPermission` 并拒绝安装 ([#37](https://github.com/maotoumao/Cebian/pull/37) by [@LinYanZhi](https://github.com/LinYanZhi))

- Fixed nav bar text wrapping on mobile (≤820px) where the sponsor label and language label were line-breaking due to flex shrink; the sponsor button now degrades to an icon-only style on mobile, and the language label is additionally hidden on extra-narrow screens (≤380px)
- Voice input now follows "local first, cloud fallback": browsers without an on-device speech engine (such as Edge) automatically switch to cloud recognition instead of wrongly reporting that the language isn't supported on-device; a clear network message is shown when the cloud service can't be reached ([#33](https://github.com/maotoumao/Cebian/pull/33))
- Fixed the Settings back button landing on a new chat: returning from Settings now restores the conversation you were viewing before opening it
- Fixed the bottom-left model selector resetting to "none selected" after opening Settings and returning during an active conversation: returning to a running conversation now correctly restores the model and thinking level it uses
- Fixed skill import incorrectly rejecting valid `vfs.read`, `vfs.write`, `bgFetch`, and `bgFetch:<pattern>` permission declarations; skills declaring these permissions previously failed at import time with an `unsupportedPermission` error ([#37](https://github.com/maotoumao/Cebian/pull/37) by [@LinYanZhi](https://github.com/LinYanZhi))

## 1.3.3 - 2026-06-21

### 新增 / Added

- 对话输入框支持语音输入：点击麦克风按钮即可把语音实时转写进输入框，离线本地识别（基于浏览器 on-device 语音引擎，音频不离开设备），首次使用会自动下载所选语言的语音模型 ([#20](https://github.com/maotoumao/Cebian/pull/20))
- 新增通用授权页用于在标签页中完成麦克风授权（侧边栏无法直接弹出授权框）
- 每个对话各自记住自己的模型与思考档：在某个对话里切换模型/思考档只影响该对话，新对话沿用你上一次选择的模型作为默认；适合多开标签分散使用、按对话把请求分摊到不同供应商 ([#11](https://github.com/maotoumao/Cebian/pull/11))
- 使用 OpenRouter 时，请求会附带应用标识请求头（`HTTP-Referer` / `X-Title`），让 Cebian 出现在 OpenRouter 的应用榜单中；不含任何用户数据，仅对 OpenRouter 发送
- WebDAV 备份新增「断开连接」：可移除已保存的连接配置（含密码），远程已上传的快照会保留，重新连接后仍可访问
- 扩展升级后，下次打开侧边栏会自动打开更新日志页并定位到新版本，方便查看本次更新内容

- Voice input in the chat composer: click the mic button to transcribe speech into the input in real time, recognized locally on-device (the browser's on-device speech engine — audio never leaves your device); the language model for your locale is downloaded automatically on first use ([#20](https://github.com/maotoumao/Cebian/pull/20))
- Added a generic permission page to grant microphone access from a tab (the side panel can't show the prompt directly)
- Each conversation now remembers its own model and thinking level: switching the model/thinking level inside one chat affects only that chat, and a new chat defaults to the model you last picked; handy for spreading work across multiple tabs and routing requests to different providers per conversation ([#11](https://github.com/maotoumao/Cebian/pull/11))
- When using OpenRouter, requests now carry app-identifying headers (`HTTP-Referer` / `X-Title`) so Cebian appears on OpenRouter's app rankings; they contain no user data and are sent to OpenRouter only
- WebDAV backup can now be disconnected: remove the saved connection (including the password); snapshots already uploaded to the server are kept and stay accessible after reconnecting
- After an extension upgrade, opening the side panel next time automatically opens the changelog page scrolled to the new version, so you can see what changed

### 修复 / Fixed

- 备份文件名使用用户填写的名称
- 规避会话备份/恢复时的 64 MiB runtime message 体积限制
- 工具执行中点击停止后，工具卡片不再一直显示加载图标，「已取消」提示也移到工具卡片下方 ([#21](https://github.com/maotoumao/Cebian/pull/21))
- 询问用户/权限确认卡片的文本现在保留换行，多行时图标与首行对齐 ([#23](https://github.com/maotoumao/Cebian/pull/23))
- 修复文件编辑页右键菜单删除时误打开文件的问题：修复窄屏布局下的误触场景 ([#22](https://github.com/maotoumao/Cebian/pull/22))，并从根本上阻止菜单点击事件冒泡到文件行 ([#25](https://github.com/maotoumao/Cebian/pull/25) by [@Matsuko97](https://github.com/Matsuko97))
- 修复 AI 偶尔不读取页面、凭记忆编造链接就跳转的问题：现在要求链接地址必须来自页面真实 \`href\`、用户输入或工具结果，仅允许基于页面上可见样本的推导（如可见的 \`?page=2\` 翻到 \`?page=3\`），并在跳转失败时回退到重新读取页面
- 修复「关于」页与更新提示里的安装指南链接指向失效旧地址的问题（现指向重构后的文档站安装页），并按界面语言正确区分简体 / 繁体 / 英文

- Use the user-provided name for backup filenames
- Avoid the 64 MiB runtime message limit on session backup and restore
- Stop the tool card from spinning forever after cancelling a running tool, and move the "Cancelled" marker below the tool card ([#21](https://github.com/maotoumao/Cebian/pull/21))
- Preserve line breaks in ask-user and permission-prompt card text, and align the icon to the first line for multi-line text ([#23](https://github.com/maotoumao/Cebian/pull/23))
- Fixed the AI occasionally navigating to a URL invented from memory instead of reading the page: link addresses must now come from a real page \`href\`, user input, or a tool result, with derivation allowed only from a sample visible on the page (e.g. bumping a visible \`?page=2\` to \`?page=3\`), and a fallback to re-read the page when navigation fails
- Fixed the file editor accidentally opening a file when deleting via right-click: addressed the narrow-layout case ([#22](https://github.com/maotoumao/Cebian/pull/22)) and fixed the root cause of click events bubbling from the menu to the file row ([#25](https://github.com/maotoumao/Cebian/pull/25) by [@Matsuko97](https://github.com/Matsuko97))
- Fixed the install-guide link in the About page and update notice pointing at a dead old URL (now points at the rebuilt docs site's installation page), and route it to the correct Simplified / Traditional Chinese / English variant per UI language

### 变更 / Changed

- 升级 pi-agent-core / pi-ai 至 0.79.9（含 GitHub Copilot OAuth 可用模型列表改用登录账号自身的模型目录等修复）
- Skills 技能索引迁入会话级 system prompt，充分命中浏览器 prompt cache，降低安装较多 skill 时的单次请求开销 ([#24](https://github.com/maotoumao/Cebian/pull/24) by [@Matsuko97](https://github.com/Matsuko97))

- Upgrade pi-agent-core and pi-ai to 0.79.9 (includes fixes such as GitHub Copilot OAuth model availability now using the signed-in account's own model catalog)
- Moved the skills index into the session-level system prompt to better hit the browser's prompt cache, reducing per-request overhead when many skills are installed ([#24](https://github.com/maotoumao/Cebian/pull/24) by [@Matsuko97](https://github.com/Matsuko97))

## 1.3.2 - 2026-06-14

### 新增 / Added

- 备份与恢复：本地 `.zip` + WebDAV，支持可选加密
- 历史记录按时间分组并支持折叠（今天 / 7 天内 / 30 天内 / 更早）
- 聊天消息朗读按钮
- 新会话空状态加入示例卡片与品牌回落
- 预提示阶段压缩（compaction），带可取消的交互
- 新增 Ant Ling 与 NVIDIA NIM 供应商
- 按模型多模态能力控制图片上传

- Backup and restore: local `.zip` + WebDAV, with optional encryption
- Group history by time with collapsible sections (today / last 7 days / last 30 days / older)
- Read-aloud button on chat messages
- New-session empty state with example cards and brand fallback
- Pre-prompt compaction with a cancellable UX
- Add Ant Ling and NVIDIA NIM providers
- Gate image upload by each model's multimodal capability

### 修复 / Fixed

- 改用 compaction 感知的 LLM 视图，替换 maxRounds 滑动窗口 ([#9](https://github.com/maotoumao/Cebian/pull/9))
- 连通性测试失败不再阻断 API key 保存
- 自定义供应商改用 uuid 作为内部 id
- 跟随系统主题时改用 SunMoon 图标
- read_page 选择器输入清理杂散引号
- 站点根路径不再出现可见的重定向页

- Use a compaction-aware LLM view to replace the maxRounds sliding window ([#9](https://github.com/maotoumao/Cebian/pull/9))
- Connectivity test failure no longer blocks saving the API key
- Custom providers use a uuid as their internal id
- Use the SunMoon icon when following the system theme
- Sanitize stray quotes in the read_page selector input
- Avoid a visible redirect page at the site root

### 变更 / Changed

- 退役设置中的「高级」标签页并移除未使用的 maxRounds
- run_skill 改由 beforeToolCall 门控授权，不再依赖 LLM 传递 nonce
- 升级 pi-agent-core / pi-ai 至 0.79.x

- Retire the Advanced settings tab and remove the unused maxRounds
- Authorize run_skill via a beforeToolCall gate instead of an LLM-relayed nonce
- Upgrade pi-agent-core and pi-ai to 0.79.x

## 1.3.1 - 2026-05-30

### 新增 / Added

- 应用打开时弹出更新提示对话框

- In-app update notice dialog on app open

### 修复 / Fixed

- 重构 API key 供应商注册表，修复两个设置项缺陷

- Rework the API-key provider registry and fix two settings bugs

### 变更 / Changed

- 迁移 pi-agent-core / pi-ai 至 @earendil-works 0.78.0
- 更新扩展名称

- Migrate pi-agent-core and pi-ai to @earendil-works 0.78.0
- Update the extension name

## 1.3.0 - 2026-05-30

### 新增 / Added

- PDF 工具：在标签页中读取 PDF
- 聊天 markdown 内联渲染 VFS 图片
- 技能沙箱权限：bgFetch、vfs.read / vfs.write

- PDF tool: read PDFs in tabs
- Inline VFS image rendering in chat markdown
- Skill sandbox permissions: bgFetch, vfs.read / vfs.write

### 修复 / Fixed

- 瞬时断连后重新派发重试
- 修复警告对话框文本换行

- Retry dispatch after a transient disconnect
- Fix alert dialog text wrapping

### 变更 / Changed

- 为 code-review 代理指定模型

- Set the model for the code-review agent

## 1.2.1 - 2026-05-24

### 新增 / Added

- execute_js 与 read_page 支持 outputPath，将大结果直接写入 VFS 以免撑爆上下文
- 模型选择器打开时滚动到当前模型

- execute_js and read_page support outputPath to offload large results into the VFS
- Scroll to the active model when opening the model picker

### 修复 / Fixed

- Web Store 审核：shim 掉 pi-ai 的 anthropic oauth 模块
- 流式订阅中途保持会话标题
- 为合成 keypress 补齐 legacy keyCode / which / code
- 守卫历史中重复选中当前会话

- Web Store review: shim out the pi-ai anthropic oauth module
- Preserve the session title when subscribing mid-stream
- Populate legacy keyCode / which / code on synthetic keypress
- Guard against re-selecting the current session in history

### 变更 / Changed

- 技能索引随 VFS 变更事件自动失效
- Settings 路由懒加载，缩小初始包体

- Auto-invalidate the skill index from VFS change events
- Lazy-load Settings routes to shrink the initial chunk

## 1.2.0 - 2026-05-20

### 新增 / Added

- VFS 文件 / 文件夹下载与文件复制
- VFS 媒体渲染：图片与 markdown 预览、frontmatter 表格
- fs_save_url 工具：抓取 URL 并写入 VFS，带文件名推导与大小上限
- 聊天消息重试按钮
- 按 SEP-1865 内联渲染 MCP Apps

- VFS file and folder download, plus file copy
- VFS media rendering: image and markdown preview, frontmatter table
- fs_save_url tool: fetch a URL into the VFS with filename derivation and a size cap
- Retry button on chat messages
- Inline MCP Apps rendering per SEP-1865

### 修复 / Fixed

- 首次发送立即显示标题与用户消息
- 重试后停止按钮卡住与中止标记不一致
- 内联重命名时防止误激活与拖拽
- 历史面板在 flex 列中可正常滚动
- 修复 sidepanel 首帧 150px 高度残留

- Show the title and user message immediately on first send
- Fix the stop button stuck after retry and aborted-marker inconsistency
- Prevent activation and drag during inline rename
- Allow the history panel to scroll in a flex column
- Avoid a stale 150px height on sidepanel first paint

### 变更 / Changed

- 技能的 matched-url 改为否决式过滤，去掉脚手架默认通配

- Make skill matched-url a veto-only filter and drop the wildcard default

## 1.1.0 - 2026-05-09

### 变更 / Changed

- 升级 pi-agent-core / pi-ai 至 0.73.0

- Upgrade pi-agent-core and pi-ai to 0.73.0

### 移除 / Removed

- 移除 Google Gemini CLI OAuth 供应商

- Drop the Google Gemini CLI OAuth provider

## 1.0.0 - 2026-04-26

### 新增 / Added

- 首个公开版本

- Initial public release
