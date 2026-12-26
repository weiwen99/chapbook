# AGENTS.md

本文件面向在本仓库工作的 AI 编码代理与贡献者。

## 项目简介

**chapbook**（简称 **CB**）是一个轻量静态文件服务器，二进制名同为 `chapbook`。功能：目录与搜索浏览（统一顶栏；书桌/列表/网格；按需预览）、
静态文件服务（Range 请求）、`.md` 经 comrak、`.org` 经 orgize、Office/CSV 文档经 anydoc、EPUB/FB2/CBZ
经私有 books Module、源代码文件经 syntect 渲染（零运行时外部依赖）。

## 界面设计原则

高频操作直接可达，低频偏好适当隐藏，设置一次，长期使用。

- 把日常操作放在使用它的位置。比如点「新增 3」就按当前方式查看文件，首次默认逐个定位。
- 把改变操作方式的选项放在对应区域的菜单里。比如在文件栏「⋯ → 新增文件的查看方式」里切换逐个定位、只看新增或浮层速览。
- 只记住用户明确更改的偏好。临时筛选、链接参数和历史恢复不改写偏好；浏览器禁用存储时，设置在本页仍生效。

## 常用命令

```bash
cargo build                 # 调试构建
cargo build --release       # 发布构建，产物 target/release/chapbook（~5MB，LTO+strip，syntect 内嵌语法集）
cargo test                  # 全部测试（无外部依赖，恒跑）
cargo fmt --check           # 格式检查（提交前必须过）
cargo clippy --all-targets  # 静态检查（零警告基线，提交前必须过）
./target/release/chapbook /path/to/serve   # 运行；--help 查看参数
cargo run --features launcher --bin chapbook-launcher # 三平台可选图形启动器
```

构建与测试全部走 cargo 标准命令；macOS 应用包由 `scripts/build-macos-dmg.sh` 调用 `scripts/package-macos-dmg.sh` 封装。`default-run = "chapbook"` 保持既有 CLI 运行方式。
默认构建仅包含 CLI；三平台图形启动器通过 `launcher` 特性显式启用（`windows-launcher` 为旧别名），
Windows 使用 GUI subsystem。启动器按「扉页」设计用 `eframe`/`egui` 自绘窗口（glow/OpenGL），
内嵌同一 Router，同进程绑定 `127.0.0.1:0` 或配置的端口；访问范围、固定端口与自动打开浏览器等设置保存在平台
标准配置目录的 `config.json`。取消选择或关闭提示页不启动服务；浏览器在独立工作线程打开。
运行页显示文件夹、安全路径、地址与访问范围；浏览器失败以内联状态提示并允许再次打开或复制地址。
关闭/X/停止统一发送 graceful shutdown，由 GUI 线程的 `std::sync::mpsc::recv_timeout` 最多等待 2 秒，
之后不再等待服务 worker 或浏览器任务。不能依赖服务 worker 驱动退出计时器，也不能遗留后台服务。

## CLI

```
chapbook [-h|--host <HOST>] [-p|--port <PORT>] [--verify] <root-directory>
```

- `-h` 是 `--host`（历史约定），帮助只走 `--help`。**不要**把 `-h` 改回 help。
- 曾有 `-c/--css`（Markdeep 主题白名单），已随 Markdeep 一并移除：`.md` 改由 pandoc 渲染，该选项无意义。
  传 `-c` 会直接报 unknown argument，这是有意为之。
- `<root-directory>` 启动时 `canonicalize`，不存在则报错退出。
- `--host` 默认 `127.0.0.1`；局域网分享必须显式传 `--host 0.0.0.0`。
- `--verify` 启用客户端验证（帮助文字 `启用客户端验证（回环连接免验证）`），默认关闭；回环连接免验证。

## 目录结构

```
src/
  main.rs      # 入口：日志初始化、TCP bind、优雅退出（Ctrl-C）
  lib.rs       # 库入口（集成测试依赖 lib target；books 保持私有）
  desktop.rs   # 仅 Windows：CLI native-open 与 GUI 共用的 ShellExecuteExW 默认应用接口
  launcher/
    main.rs    # 启动 eframe 窗口；入口只装配窗口选项
    core.rs    # 配置、最近目录、页面流转与副作用请求（与图形层无关，可单测）
    app.rs     # eframe App：状态机、内嵌服务、平台集成与界面连接
    ui.rs      # 「扉页」界面：首页、运行页、设置与提示页自绘
    service.rs # 同进程内嵌服务、端口冲突与局域网地址
    platform.rs# 默认浏览器打开与原生文件夹选择框
    fonts.rs   # 按字重挑选系统拉丁与 CJK 字体（Linux 不依赖 libfontconfig）
    assets.rs  # 内嵌品牌 PNG 与图标蒙版
    snapshot.rs # 仅 launcher-snapshots 特性：视觉回归场景注入
  opts.rs      # clap CLI 定义与校验
  sort.rs      # SortBy/SortColumn/SortOrder，解析 "Column:Order"
  meta.rs      # FileMeta 精确 PathBuf identity、安全文件名显示、RFC 3986/RFC 8187 编码、时间格式化
  listing.rs   # 共享 ListingOptions：隐藏过滤 + 六键排序；sorted BFS 先取 500 个搜索候选再展示排序
  render.rs    # 目录/搜索/fragment HTML、面包屑、doc_page/.cb-doc 骨架、共享 slug/TOC
  highlight.rs # syntect 代码高亮（org src 块 / md 代码块 / 代码文件共用）+ 语言识别
  math.rs      # LaTeX 数学公式服务端 KaTeX 渲染（md span 替换 / org Text tokenize）
  org.rs       # orgize 渲染 .org：预扫描元数据 + 自定义 HtmlHandler + src 块高亮
  markdown.rs  # comrak 渲染 .md：front matter、HeadingAdapter 锚点/TOC、代码高亮适配器
  office.rs    # anydoc 转换 Office/CSV 为 GFM markdown：格式表（排除 PDF/EPUB）、大小上限
  books/       # EPUB Document / FB2 XML / CBZ 图片页；共享受控 HTML、编码与资源限额（私有）
  verify.rs    # 可选客户端验证：一次性验证码、内存会话表、按 IP 限速与 next 清洗（crate 私有）
  routes.rs    # axum 路由、ResponseMode、fragment/search/native-open、客户端验证门禁与安全响应出口
  assets.rs    # include_str! 内嵌前端资源
assets/        # materialize.min.css / materialize.min.js（v2.3.3 社区分支，仅保留旧资源 URL 兼容，浏览页面不加载）
               # + chapbook-theme.css（统一浏览壳、书桌布局、列表/网格、预览与移动端主题）
               # + chapbook-browser.js（浏览、共享规则/偏好、历史快照、预览面板渐进增强，无构建步骤）
               # + chapbook-desk.js（单层书桌交互）、chapbook-desk.css（纸面与独立阅读页工具栏）
               # + chapbook-paper.js（共享阅读工具）
               # + chapbook-doc.css（`.cb-doc` 内容 + `.cb-doc-page` 页面双作用域）
               # + katex/（KaTeX 0.16.7 样式表 woff2 裁剪版 + 20 个 woff2 字体）
               # + mermaid.min.js（Mermaid 11.17.2 图表渲染，IIFE 单文件自包含构建；见 THIRD_PARTY_NOTICES）
               # + syntaxes/（14 个补充语法定义，syntect 默认集缺失的常见语言；见 THIRD_PARTY_NOTICES）
vendor/        # quick-js 0.4.1（katex crate 的 JS 引擎）本地副本：唯一改动是
               # src/bindings.rs ContextWrapper::new 里 JS_SetMaxStackSize 256KB -> 8MB
               # （KaTeX 解析 7+ 层 \cfrac 嵌套会栈溢出），经 [patch.crates-io] 生效
tests/
  router.rs    # 路由集成测试（渲染/协商/安全）
  books.rs     # 书籍 HTTP 回归（资产/内链/协商/归档和 XML 边界）
  sort.rs      # SortBy 解析测试
  client_verify.rs # 客户端验证集成测试（门禁/验证页/提交/会话/限速）
scripts/
  build-macos-dmg.sh   # cargo 构建 + package-macos-dmg.sh 一键打包（--sign/--ad-hoc）
  package-macos-dmg.sh # 打包 Chapbook.app 与 DMG（--sign 签名/公证，--ad-hoc 本地验收）
```

## 行为契约（改动必须保持，测试锁定）

1. `GET /__/status` 返回 200，body 精确为 `simple static server is running.\n`。
2. 内嵌静态资源按白名单挂载在 `/__/static/`。品牌资源仅从 `docs/brand/` 选取两套顶栏图形和 SVG、32px PNG 标签页图标，挂载在 `/__/static/brand/`。根路径 `/favicon.ico` 留给用户文件。
3. 条目出口统一接受 `?sort=Column:Order&hidden=0|1`；**非法值返回 404**（不是 400）。
   默认 Name:Asc、隐藏关闭；仅按条目自身原始 basename 的 `.` 前缀过滤，root 与 `../` 不过滤，
   不限制隐藏目录/文件直链。除书桌显式请求的混排外，六键双向排序始终目录优先，主键方向不反转次级名称/完整路径升序。
   常规 Name 与次级键用原始 bytes；Type 按末尾扩展名、忽略 ASCII 大小写、无扩展名独立成组，
   目录不按后缀分类；目录大小用 metadata.len()，不递归。完整目录、树 JSON、目录 fragment、
   搜索完整页/fragment 共用 `ListingOptions` 与比较器，不能让 JS 复制元信息排序。
   书桌用 `/__/tree?natural=1`，名称主键按数字段比较，可加 `group=0` 混排。仅 `natural=1` 启用，只有此时 `group=0` 才关闭六键分组。该响应附安全目录文本与条目修改时间/大小版本，版本只供刷新提示；目录读取失败返回 404，常规 `/__/tree` 请求仍返回空列表。
4. 目录与搜索完整页共用统一浏览壳：顶栏含品牌、路径面包屑、上级箭头 `data-cb-parent`
   （目录指向父目录，搜索指向根）、跨目录搜索 `details.cb-finder`（`#cb-search-q`）、刷新与「更多」
   `details.cb-more`；目录视图组是书桌/列表/网格，搜索只提供列表/网格（JS 追加回根目录书桌入口）。
   不再生成 `../` 行。样式顺序固定为 `chapbook-doc.css` → `katex.min.css` →
   `chapbook-theme.css`，不加载 Materialize 资源。服务端同时渲染列表 `#cb-view-list` 与网格
   `#cb-view-grid`（初始 `hidden`），每行/卡片带 `data-browser-entry`、`data-kind` 与可选
   `data-native-path-encoded`。目录列表 `<table>` 带 `<thead>`、表头排序链接与 `data-cb-sort`；
   搜索表格 `<thead>` 只有列名（含位置列），排序入口在工具条 `details.cb-sort`。列表常显名称
   （拆成 `.cb-name-stem`/`.cb-name-suffix`）、类型、大小、修改时间（紧凑到分钟）与 `.cb-extra`
   访问/创建时间列；每行有眼睛预览按钮与原生 `details.cb-item-menu`（预览、书桌/进入、定位、
   新标签、下载、本机打开）。网格分 `.cb-shelf-folders` 与 `.cb-shelf-files`，图片走真实
   `<img class="cb-photo">`，其余走 `.cb-papericon`。右侧 `aside#cb-preview` 默认 `hidden`，
   工具栏含回退、标题、纸面工具槽与动作区。
5. `.md` 经 comrak 0.54 纯 Rust 渲染（GFM 扩展 + footnotes/description lists + smart 排版）；
   `.org` 经 orgize 0.9 纯 Rust 渲染（`Org::parse` 内存解析，不会失败、无子进程、无超时兜底）。
   两者都自建 TOC（`<nav id="TOC">`，与标题锚点由**同一 slug 函数** `render::slugify` 生成；
   org 的 `#+OPTIONS: toc:nil` / `toc:N` 可关闭/限深度）、标题带 `<a id= href=>` 锚点、
   页面骨架由 `render::doc_page` 自组（`<!DOCTYPE>`/head/title/body），输出在 `</head>` 前注入
   `render::DOC_STYLE`（同一视觉系统，覆盖 `#TOC` 与 `.sourceCode`/`.src`/`.example` 代码块）。
   md 的 YAML front matter 剥离并取 `title:`（→ `<title>` 与 `header#title-block-header` 下
   `h1.title`）；org 的 `#+TITLE`/`#+AUTHOR`/`#+DATE` 同渲染。4 级标题完整保留（orgize 与源码一致，
   pandoc/emacs 会结构性丢失）。md 内 raw HTML 转义显示（安全：文档页不执行内嵌 HTML）。
   数学公式**服务端 KaTeX 渲染**（`math.rs`，官方 KaTeX 0.16.7 经 QuickJS 执行）：
   md 开 comrak `math_dollars`/`math_latex` 扩展（`$..$`/`$$..$$`/`\(..\)`/`\[..\]`，pandoc
   同款启发式判定），输出 `<span data-math-style=...>` 由 `math::replace_comrak_math` 后处理
   替换；org 因 orgize 无 LaTeX 节点，在自定义 HtmlHandler 的 `Element::Text` 钩子里
   tokenize `\(..\)`/`\[..\]`/`$..$`/`$$..$$`/`\begin{env}..\end{env}`（环境名限定
   `math::take_environment` 白名单，src/example/code/verbatim 是独立元素不经过 Text，
   shell/Haskell 的 `$` 不会误伤）。**降级约定**：启发式拒绝（`$` 后接空白、超长）或
   KaTeX 解析失败一律回退原文显示，内容不丢；`$ column: $`、`$2 == 'patch'$` 保持原样。
   页面骨架在 `<head>` 注入 `/__/static/katex/katex.min.css`（裁剪版，仅 woff2 引用；
   字体走 `assets/katex/fonts/` 二进制内嵌），`chapbook-doc.css` 对 `.katex-display`
   加横向溢出滚动（长 align 公式不撑破布局），颜色继承正文（亮/暗自适应）。
   Mermaid 图表**浏览器端渲染**（mermaid 无纯 Rust 实现，服务端渲染需 DOM/无头浏览器，
   违反零运行时外部依赖）：md fence ` ```mermaid ` 经 comrak `codefence_renderers` 插件、
   org `#+begin_src mermaid`（大小写不敏感）经 `OrgHtmlHandler` SourceBlock 特判，两者统一输出
   `<pre class="mermaid">` + HTML 转义源码（**不经 syntect 高亮**）；`chapbook-browser.js`
   发现容器才懒加载 `/__/static/js/mermaid.min.js`（全站一次），事务式 `mermaid.render(id, 源码)`
   （不传容器元素——v11 会先清空传入元素，失败即丢源码），成功且节点仍 `isConnected` 才提交
   SVG；`securityLevel: 'strict'`、`suppressErrorRendering: true`。降级约定与数学一致：
   无 JS / 库加载失败 / 图语法错误一律显示原始源码，不出现 mermaid 红色错误图。
   主题固定 `base` 预设：`themeVariables` 每次渲染现场从 `chapbook-doc.css` :root 的 `--cb-*`
   变量读取（GitHub 色板亮/暗自适应，CSS 是唯一真源，JS 不复制色表；`darkMode` 写在
   themeVariables 内——theme-base 读 `overrides.darkMode` 计算派生色，顶层
   `MermaidConfig.darkMode` 不参与主题计算），字体取图所在 `.cb-doc` 的 computed fontFamily；
   监听 `prefers-color-scheme` 切换全量重渲（主题色渲染时烘焙进 SVG）。
   预览面板与书桌 fragment 注入后由同一驱动扫描渲染；Office/CSV 与 .md 同管线自动获得支持。
   已废弃：Markdeep 客户端渲染与 pandoc/emacs 子进程管线（提案
   docs/2026-08-05-proposal-remove-dependency-of-pandoc.org，Phase 1/2 已实施）。
6. 文件服务必须支持 Range（tower-http `ServeFile` 提供）；缺失文件 404。
7. 源代码文件（`highlight.rs` 的扩展名映射表内）按 **Accept 协商**返回：`text/html` → syntect
   高亮 HTML（普通代码带行号 `<span class="ln">`，同一 DOC_STYLE）；否则（curl 等）→ 原文。
   `?raw=1` / `?view=1` 显式覆盖。非 UTF-8 与 >1MB 文件不渲染，裸字节透传。
   JSON 例外：`code_block` 输出无行号的 `.cb-json-source`，CR 用字符引用避免 HTML 换行归一。
   完整页与 fragment 共用客户端折叠／原文切换；只按原始 token 展示，保留重复键、顺序与数值写法，
   不把解析值重新序列化。降级与限额见 [README JSON 预览](README.md#json-预览)。
   未知扩展名（不在任何显式类型表内）在 fragment 或完整页 `?view=1`/`Accept: text/html` 时
   按内容兜底：普通文件、≤1 MiB、非 `.pdf`、整文件严格 UTF-8 且无 NUL → 与代码文件相同的
   `Plain Text` 阅读视图（带行号、转义）；否则维持占位/原字节。raw/download 不嗅探，
   `ServeFile` 的 Content-Type 不变。
8. Office/CSV 文档（`office.rs` 的 anydoc 格式表内：doc/docx/docm、ppt/pps/pot/pptx/pptm/ppsx/ppsm、
   xls/xlsx/xlsm/xlsb、odt/ods/odp、rtf、csv；**PDF 除外**——浏览器原生打开）同样按
   **Accept 协商**返回：`text/html` → anydoc 转 GFM markdown 后经 `render_markdown_response`
   渲染为文档页（与 .md 同一 comrak 管线，TOC/锚点/高亮一致）；否则 → 原文。
   `?raw=1` / `?view=1` 显式覆盖。转换失败（ConvertError：加密/损坏/超限）与 >32 MiB
   （`office::MAX_RENDER_BYTES`）文件不渲染，ServeFile 裸字节透传。
   转换与书籍共用 `document_gate`（容量 1 的 `spawn_blocking` + Semaphore，与搜索门同构、
   共用 `run_blocking_job` seam）：忙即失败不排队——fragment 返回 200 安全占位 HTML
   （绝不回退裸字节），完整页返回 503 + `Retry-After: 1`；permit 由阻塞 job 持有到
   真实转换结束，handler 取消不提前释放容量。
   判定顺序：目录 → .md → .org → EPUB/FB2/CBZ → Office/CSV → 代码 → 未知扩展名纯文本兜底 → ServeFile。
9. 所有文件请求先统一解析 `ResponseMode`，优先级固定为
   `download > raw > fragment > view > 类型默认协商`。`download` 一律返回原始字节并附
   RFC 8187 `Content-Disposition`；`raw` 一律走 `ServeFile`；目录忽略这些模式并返回完整目录页，
   只有 `fragment` 返回迷你列表。
10. `fragment` 是预览面板的严格 HTML 接口：成功和失败都只返回 CB 生成的
    `text/html; charset=utf-8` + `nosniff` 片段；非 UTF-8、超限、Office/书籍转换失败和不支持类型
    返回占位片段，**禁止**回退原始字节。未知扩展名若内容是严格 UTF-8 文本则按纯文本渲染
    （见第 7 条），只有不满足该条件时才返回占位。文档/代码正文统一包在 `.cb-doc`，完整页 body 为
    `.cb-doc-page`；目录页同时加载 `chapbook-doc.css` 供预览使用。
    `.html`/`.htm`（ASCII 大小写不敏感）在 fragment 模式下输出
    `.cb-doc.cb-html-preview` 内嵌 `<iframe sandbox="allow-scripts" src="exact raw URL">`，
    fragment 本身不含原始文件字节；raw/完整页/下载仍是 ServeFile 原文，响应 CSP 不变。
    同名文件加 `?fragment=1&source=1` 时改为复用代码 fragment 管线（syntect/行号/
    1 MiB/严格 UTF-8）；`source` 只是 fragment 修饰符，单独出现或用于非 HTML 时忽略，
    不改变 raw/完整页/下载与 iframe 预览。预览面板与书桌阅读栏共用该 fragment：
    两处都有 HTML 文件专用的 页面/源码 切换，书桌阅读栏切换不写 URL/历史快照。
    最终 ResponseMode 为 fragment 时，参数/缺失路径 404、路径提取 400、穿越 403、搜索忙 429
    等错误也使用安全 HTML + nosniff，保留状态与 Retry-After；download/raw 仍优先。
11. `GET /__/search?q=...` 递归搜索文件名（目录也参与），大小写不敏感、上限 500。
    原始文件名 bytes 排序的 BFS 决定候选集，第 501 个可见 match 标记截断，再按当前规则展示
    前 500 个候选（不是全局 Top-N）。隐藏过滤先于目录 identity、入队和匹配名额；可见链接别名
    仍能进入隐藏目标。跟随目录符号链接，用 Unix `(dev, ino)` 去环，hard link 每条路径保留。
    进程级 `Semaphore(1)` 不排队：忙时 429 + `Retry-After: 1`；
    permit 必须由真实 `spawn_blocking` job 持有到结束。
12. 浏览器 action identity 只来自完整 root-relative UTF-8 `Path` 的逐 segment RFC 3986 编码，
    DOM 只保存 ASCII `data-native-path-encoded`；URL action 全程不 decode，只有 native-open
    form 在 JS 中恰好 decode 一次。非 UTF-8 路径只显示，不生成 anchor、action attribute 或控制。
13. 文件名显示与 identity 严格分离：每段经 `escape_os_name`，再以 `<bdi dir="auto">` 隔离。
    Unicode 17.0 全部 Default_Ignorable、除单个内部 U+0020 外的异常 whitespace/control 与非法
    UTF-8 byte 必须显示为可见大写 escape；禁止用 `Path::display()` / `to_string_lossy()` 生成
    用户可见路径文本。
14. `POST /__/native-open` 仅用于本机默认应用打开：公开 `routes::app(root) -> io::Result<Router>`
    启动时通过 `getrandom` 从系统安全随机源生成 token；请求按 peer loopback → 字面 loopback Host →
    精确 `http://Host` Origin → token → `resolve_within_root` → exists → opener 固定顺序校验。
    Linux/macOS 的 `xdg-open`/`open` 使用单 path argv、null stdio、`kill_on_drop`，由 Tokio task 异步 wait 回收；
    Windows 使用 `ShellExecuteExW` 与 UTF-16 路径，无 shell、无参数拼接，由系统管理默认应用生命周期。
    `.pdf` 文件（按 `data-kind="file"` + 编码后缀 `.pdf` 双条件判定，目录名 `folder.pdf`
    不受影响）在列表、网格的预览与迷你列表点击一律 `window.open` 新 tab 交给浏览器原生查看器，
    不 SPA、不进预览面板；服务端对 PDF 的 200/206 响应省略 sandbox 保证查看器可渲染。书桌用原文件 URL 内嵌 PDF，另提供新标签入口。
15. 浏览视图为书桌、列表、网格；目录默认书桌，文件栏只列一层，打开文件不改变目录，切换目录和刷新不重载正文。
    `tree` 仅是旧偏好或历史输入。按 [ADR 0004](docs/adr/0004-retire-tree-view.md) 在读取时转换，保留 `/__/tree` 目录 JSON。
    列表与网格默认单栏，眼睛/`P`/预览按钮按需在右侧打开 `#cb-preview`（桌面分栏时文件区取
    `clamp(320px, 32%, 520px)` 并随之重排；≤760px 全屏覆盖并能返回原列表滚动位置与选中项）。列表与网格是同一批条目的两份 DOM：
    选中/已打开状态只落在当前激活视图；选中（暖色）与已打开（墨绿 + pin）相互独立，重合优先已打开。
    点击空白/方向键只移动选择，标题链接或 `Enter` 当前页打开完整页，`o` 新标签打开，双击当前页打开完整页；`v` 在列表/网格间原位切换，
    不增历史；书桌与列表/网格之间走可信完整页交接，携带当前目录、选择、已打开文件与滚动，列表/网格恢复为预览。
    搜索页复用同一顶栏与列表/网格（含结果位置列/卡片路径），不提供书桌布局；JS 追加回根目录书桌的可达操作。
    列表常显名称/类型/大小/修改时间，额外访问/创建时间与紧凑密度只在主动切换时保存；筛选当前目录只在页内生效，
    与跨目录搜索分开；`/` 优先聚焦当前筛选或搜索框。无 JS 使用真实列表链接/表单与 `<details>` 菜单。
    独立阅读页不属于浏览视图，使用独立吸顶导航，不显示浏览视图／隐藏／排序控件。
    “所在目录”沿用保存视图（默认书桌）与当前规则，仅定位可见文件，不打开预览、不改偏好。
    “在书桌中打开”记住书桌偏好，在父目录继续阅读当前文件，新增一个历史项，后退恢复独立阅读页及原阅读位置。
    冷进入显式 URL > 同源偏好 > 默认；有效历史快照在 reload/popstate/BFCache 时优先，
    恢复不回写偏好，用户控件只保存改变的字段。同位置控件 replace，实际导航 push；
    URL 分享 q/sort/hidden/hash，不含布局与密度/列偏好，`view=1` 仍是响应模式。
    旧规则下的过期请求不得改写当前内容。隐藏选中项不打开其他条目，排序和隐藏不重新转换打开的文档。
    native-open 仅完整目录/搜索的列表、网格持有 token。进入书桌清除能力，切回列表或网格时经完整可信页恢复；
    fragment、快照与存储永不传播 token。
16. EPUB 不再走 Office 的 Markdown serializer：一次 `anydoc::to_document` 保留资产与源锚点，
    FB2 映射同一 model，共用受控 HTML、slug/TOC 和 `render::dangerous_url`。FB2 各 body（含 notes）
    保持源顺序，内容内 URI fragment 只 percent-decode 一次；不改变文件 action identity。
    CBZ 仅单卷 ZIP32 Stored/Deflated；成员原始完整名字节自然排序，隐藏/非图片/目录/符号链接排除。
    `GET /__/book-page/{*path}?page=N` 只按已校验 ZIP 索引读取，复用 root 路径解析；初始化前绑定
    有界中央目录快照，不能让 zip fallback 到未校验 footer。页任务独立 `page_gate(2)` 等待，
    permit 仍由真实阻塞任务持有；资源成功与错误均 `nosniff`、CSP `sandbox`、`no-store`。
    FB2/SVG XML 在 DOM 前拒绝内部 DTD subset，并限制 `<`/`=` 字面计数；外部实体 resolver 关闭。
    不解包到磁盘、不缓存、不新增前端解析器；完整页无 JS 可读，fragment 复用现有面板/书桌。
    限额、降级与不支持范围以 [.scratch/book-previews/spec.md](.scratch/book-previews/spec.md) 为准。
17. 可选客户端验证（默认关闭；CLI `--verify`、启动器 `verify` 布尔；开启时服务每次启动生成一次性 8 位数字验证码，
    状态全在 `src/verify.rs` 内存，不写盘，不新增依赖或静态资源）：
    - 门禁是包住全部路由（含不存在路径）的中间件，仅开启时安装：回环 peer（`ConnectInfo<SocketAddr>` 的
      `ip().is_loopback()`）免验证；缺失 `ConnectInfo` 视同非回环；请求 `Cookie` 的 `cb_verify` 值命中服务端
      未过期会话才放行；其余未验证请求只放行 `GET`/`HEAD` 精确 `/__/verify` 与 `/__/static/` 前缀、`POST` 精确
      `/__/verify`。其他 `GET`/`HEAD` 303 到 `/__/verify?next=<清洗后的原始 path_and_query 再编码>`
      （保留 `A-Za-z0-9-._~/`，其余 `%HH`；`Cache-Control: no-store`、空体）；其它方法 403 固定纯文本
      `需要客户端验证。\n`（`text/plain; charset=utf-8`、`no-store`、`nosniff`）。门禁不泄露存在性、目录、
      验证码或 token。
    - 验证页：`GET /__/verify` 有效会话 303 到清洗后的 `next`（缺省/非法 `/`）；否则 200 三态页（初始 /
      401 未通过 `aria-invalid="true"` + `role="alert"` / 429 限速 `role="status"` 且秒数等于 `Retry-After`），
      标题为 `客户端验证 · Chapbook` / `验证未通过 · Chapbook` / `请稍后重试 · Chapbook`；独立最小 HTML
      （无 script、无 native token、无目录信息，仅既有 `chapbook-theme.css` 与 `tab_icons` 图标），响应带
      `Cache-Control: no-store`、`Content-Security-Policy: frame-ancestors 'none'; script-src 'self'`、
      `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`。`next` 只进入 HTML 转义的隐藏字段：
      1–2048 字节可见 ASCII（0x21–0x7E）、首字符 `/` 且非 `//`、不含 `\` 与 `#`、路径部分不以 `/__/verify`
      开头；只解查询/表单编码一次，不二次解码。
    - `POST /__/verify` 顺序固定：① 只接受 `application/x-www-form-urlencoded`（允许参数），非表单 415
      `仅接受表单提交。\n`，畸形百分号或非 UTF-8 400 `表单内容无法解析。\n`（先于限速，不计失败）；
      ② 限速命中 429 + 整数秒 `Retry-After`（向上取整、最小 1），不归一化/不比较码/不计失败，页面保留
      清洗后的 `next`；③ 归一化（删 ASCII 空白与 `-`，须恰为 8 个 ASCII 数字）后常量时间比较，失败 401
      并记一次失败，日志仅 `tracing::warn!(peer, "验证失败")`；④ 成功先取新 32 位小写 hex token（随机源
      失败 500 固定正文 `服务器内部错误。\n` 且状态不变），再移除有效旧 token、清该 IP 计数、写入新会话，
      303 到清洗后的 `next`，`Set-Cookie: cb_verify=<token>; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400`
      （无 `Secure`/`Domain`）。
    - 会话为 `cb_verify` → 到期时刻的内存表：TTL 24 小时、上限 64（插入前清过期，仍满淘汰最早到期），
      重启全部失效；限速按 IP（缺失 `ConnectInfo` 共用一桶）60 秒窗口，5 次失败后第 6 次起 429 且不延长
      窗口，成功清零。
    - 日志：仅 CLI 成功 bind 后按监听范围输出一次启动行（回环 / 非回环文案，码按 `xxxx xxxx` 分组保留前导零），
      验证码不进入其它日志；失败/限速日志只含对端 IP 与固定文案；启动器不写验证码日志（只显示在运行页，
      重启换码）。
    - 关闭（`AppOptions::default()` / `Config.verify == false`）：不生成验证码、无 `/__/verify` 路由与校验层、
      响应头与基线一致；`/__/verify` 走既有 `/{*path}`（普通根 404；根存在 `__/verify` 条目时按基线服务；
      POST 405）。验证只授予读取，不授予写入、native-open 或任何其它权限；已验证的非回环客户端仍无 token
      与本机打开入口，fragment/快照/存储不带 token。

## 安全不变量

- **路径穿越**：`routes::resolve_within_root` 逐分量解析 URL 路径，`..` 弹出到 root 时返回 403。
  任何重构不得退化为"字符串前缀比较"——词法比较不消除 `..` 分量，`/%2e%2e/...` 可读到根目录外文件，
  `tests/router.rs::path_traversal_is_forbidden` 锁定该行为。
  Windows 另拒绝 URL 路径中的 `\`、`:` 以及解析后的 `Component::Prefix`，包括正斜杠 UNC/设备前缀。
- 符号链接**保持跟随**语义（允许把内容软链进服务根目录）；目录项元信息读取失败时
  回退 `symlink_metadata`，再失败则跳过该项，不允许单个坏文件导致列表 500。
- href 编码使用 RFC 3986 percent-encoding（`meta::PATH_SEGMENT_ENCODE_SET`），空格为 `%20`；
  **不要**用表单语义编码（`+` 在 path segment 是字面加号，链接会坏），测试已锁定正确行为。
- **raw content origin isolation**：除下述浏览器原生内容兼容例外，`ServeFile` 响应都带
  `Content-Security-Policy: sandbox allow-scripts`，严禁加入 `allow-same-origin`；download 和
  非 200/206 响应永不例外。Chromium 会拒绝加载带 document sandbox 的媒体，且内置 PDF 查看器
  拒绝渲染 document-sandbox 的 PDF 文档，因此只有非 download 的 200/206 `audio/*`、`video/*`
  与 `application/pdf`（精确匹配）响应省略 sandbox，并强制
  `X-Content-Type-Options: nosniff`。PDF 排除在 anydoc 之外、由浏览器原生打开。
  CB 生成的完整页/fragment/静态资源不经过 raw 出口。
- **trusted UI anti-framing**：所有 CB 生成的完整页（目录/搜索/文档/代码/Office 渲染页）统一带
  `Content-Security-Policy: frame-ancestors 'none'; script-src 'self'` 和 `X-Frame-Options: DENY`
  （文档页执行 mermaid 渲染脚本，`script-src 'self'` 锁死 inline `<script>` 注入；全站无 inline
  事件 handler，测试锁定该头）；策略必须是 HTTP header，不能降级为 meta。fragment/JSON/静态资源
  不携带 token，不复用该 header。
- **Org 主动内容**：HTML ExportBlock/Snippet 必须以 `HtmlEscape` 输出；Org link 在首个冒号前
  去除 ASCII whitespace/control 并小写后，拒绝 `javascript`/`vbscript`/`data`/`file` scheme。
  Full 与 Fragment 必须复用同一 `OrgHtmlHandler`，禁止 fragment 出口另做字符串清洗。
- **native-open**：peer loopback、字面 loopback Host、精确 Origin 和随机 token 四道门缺一不可；
  Form body 只能在前三道门之后解析。Host 白名单是 DNS rebinding 防线，不能依赖 SOP/PNA；
  token 及错误 token 不得写入日志。
- **客户端验证**：门禁只放行读取（回环免验证、有效 `cb_verify` 会话，或 `/__/verify` 与 `/__/static/*` 的
  指定方法）；验证码、会话与限速只在进程内存，不写盘、除启动日志行外不进日志；验证页无 script、无 native
  token、无目录信息；`next` 只接受清洗后的本站相对路径且不二次解码；验证通过不改变 native-open 校验链，
  已通过验证的非回环客户端仍没有 token（`native_controls_allowed` 仍只认回环 peer + 字面回环 Host）与本机
  打开入口。

## 依赖与选型理由

| crate | 用途 | 备注 |
|---|---|---|
| axum 0.8 + tokio | HTTP 服务 | 路由含 `/`、`/{*path}` 两条通配（`/` 需显式注册） |
| tower-http (fs) | `ServeFile` | Range / Content-Type / Last-Modified 内置 |
| maud | HTML 模板 | 自动转义，文件名含 `<>&"` 安全；TOC/页面骨架渲染 |
| orgize 0.9 | .org 渲染 | 纯 Rust AST 渲染，无子进程；`default-features = false`（跳过 serde） |
| comrak 0.54 | .md 渲染 | `default-features = false`；HeadingAdapter/SyntaxHighlighterAdapter 插件化锚点与高亮 |
| syntect 5 | 代码高亮 | 内嵌语法集（默认 ~50 语言 + `assets/syntaxes/` 补充 14 个常见语言，二进制 +~0.5MB）；`ClassStyle::Spaced` 输出 scope atom 类名 |
| katex 0.4 | LaTeX 数学渲染 | 内嵌官方 KaTeX 0.16.7 `katex.min.js`，经 quick-js 执行（构建期编译 QuickJS C 源码，非运行时依赖）；渲染失败返回 Err，math.rs 回退原文；**升级时 `katex` crate 版本必须与 `assets/katex/` 的 CSS/字体版本一致**（见 THIRD_PARTY_NOTICES）；二进制 +~2.5MB（引擎 + 字体） |
| quick-js 0.4.1（vendor/ 本地 patch） | katex 的 JS 引擎 | 上游无栈配置 API；本地副本把 QuickJS JS 栈 256KB→8MB（`JS_SetMaxStackSize`，见 vendor/quick-js/src/bindings.rs），否则 KaTeX 解析深嵌套公式（`\cfrac` 7+ 层，pell 连分数文档真实场景）栈溢出回退原文；经 `[patch.crates-io]` 生效，升级 katex 时需同步核对 |
| anydoc 0.1.8 | Office/CSV → GFM markdown；EPUB → Document | 纯 Rust（zip/calamine/cfb/quick-xml/pdf-inspector），无子进程；**锁精确版本**（升级需核对 `Format`/`ConvertError` 与公共 model）；MSRV 1.88；经 `log` facade 报恢复事件，`tracing-log` 桥接到 RUST_LOG |
| roxmltree 0.21 + quick-xml 0.41 | FB2/SVG XML | quick-xml 借用式 prolog 预检后才建有节点上限的 DOM；拒绝内部实体展开与无界预分配 |
| encoding_rs 0.8 + base64 0.22 | FB2 声明编码、书籍图片资产 | 严格解码，单图/总资产限额先于扩容 |
| zip 8 | CBZ 索引与页读取 | 与 anydoc 共用版本，仅启用 deflate；受控目录快照初始化，保留库的 extra fields/CRC 处理 |
| clap (derive) | CLI | `disable_help_flag`，`-h` 让给 `--host` |
| chrono | 时间格式化 | `yyyy-MM-dd HH:mm:ss` 本地时区；浏览表格经 `compact_time` 紧凑显示到分钟 |
| percent-encoding | href 编码 | 见安全不变量 |
| serde | 树 JSON 端点序列化 | 本就在依赖树中（传递），显式声明为直接依赖；`derive` feature 供强类型 `Serialize` |
| serde_json | 树 JSON 端点序列化 | `axum::Json` 强类型输出成功体与错误体，不手写 JSON 编码器；release 体积实测 +~48KB |
| tracing + tracing-subscriber | 日志 | `RUST_LOG` 环境变量控制级别 |
| getrandom 0.4 | 启动令牌 | 系统安全随机源，Windows 不访问 `/dev/urandom`；失败仍拒绝启动 |
| windows-sys 0.61 + dunce 1（仅 Windows） | 系统默认应用打开 | COM 初始化后 `ShellExecuteExW`，仅在无损时简化 canonicalize 的 verbatim 前缀，无 shell |
| eframe 0.38.1（glow）+ winit 0.30（仅 `launcher` 特性） | 三平台启动器界面 | `glow` OpenGL 后端，自绘「扉页」界面；`winit` 仅启用 `wayland-dlopen`，musl 静态二进制不链接系统库 |
| rfd 0.17 + if-addrs 0.16 + fontique 0.13 + png 0.18（仅 `launcher` 特性） | 原生文件夹选择、局域网地址、系统字体、内嵌位图 | `rfd` 只用 `xdg-portal`，不引入 GTK；Linux 字体从字体目录读取，不依赖 libfontconfig；无外部 runtime |

Materialize 前端资源来自 [materializecss/materialize](https://github.com/materializecss/materialize)
社区维护分支（v2.3.3，MIT）。浏览页面自 ADR 0005 起不再加载这两个文件；资源与静态路由仅为旧 URL
兼容保留，不再依赖其样式或组件。浏览与文档主题全部在 `assets/chapbook-theme.css`、`chapbook-desk.css`、
`chapbook-doc.css` 中（GitHub 色系，亮/暗自适应，与 org 渲染页同源）。

`assets/mermaid.min.js` 是 [mermaid-js/mermaid](https://github.com/mermaid-js/mermaid) v11.17.2（MIT）
官方 dist 的 IIFE 单文件自包含构建（`mermaid.esm.min.mjs` 有 38 个懒加载 chunk，不可单文件嵌入，
不可用），升级时替换该文件并同步 THIRD_PARTY_NOTICES，在浏览器验收中确认图表实际渲染为 SVG；
`.gitattributes` 固定压缩 JavaScript 的检出字节；实际资源加载与 SVG 图表行为由浏览器验收锁定。二进制 +~3.5MB。

## 设计决策

1. 路径穿越：词法前缀比较不消除 `..` 分量 → 逐分量解析，溢出 root 返回 403；符号链接保持跟随。
2. 文件名链接使用 percent-encoding（空格 `%20`），不用表单语义（`+`）。
3. 除受控 native-open 外零运行时外部依赖：.md/comrak、.org/orgize、代码/syntect、Office/CSV/anydoc、
   EPUB/FB2/CBZ/books；LaTeX 数学/katex crate（官方 KaTeX JS 经 quick-js 执行，quick-js 是构建期编译的
   C 源码，静态链接进二进制）。本机打开例外：Linux 的 `xdg-open` / macOS 的 `open`
   仅在完整安全校验后 spawn，使用 Tokio async wait 回收，runtime shutdown 时 kill-on-drop；
   Windows 使用系统 `ShellExecuteExW` 文件关联，不启动命令解释器。
4. `.md` 不走客户端 JS 渲染（Markdeep 依赖外部 CDN，离线即无法渲染，且与 org 页视觉不一致），
   改由 comrak 服务端渲染；无 `-c/--css` 选项。
   例外：Mermaid 图表只能浏览器端渲染（无纯 Rust 实现；quick-js 无 DOM 跑不了 mermaid；
   mermaid-cli 是无头浏览器外部进程，违反决策 3）。vendored IIFE 内嵌离线可用，无 JS 时
   读者看到原始源码（渐进增强），与 Markdeep 的 CDN 依赖本质不同。
5. JS 增强的 Markdown / Org 正文默认白纸、17px、字重 400、1.9 行距。没有有效字体偏好时按浏览器平台选择：仅 Windows 默认全黑体，其他或未知平台默认全宋体。初始化不写入字体偏好。正文宽度默认自适应（上限 80em），Aa 可选铺满或原有固定宽度，字体顺序为全黑体、全宋体、黑标题 · 宋正文并沿用既有偏好值与跨格式记忆。按阅读区余宽放右侧目录，宽度在原 210px 到 330px 间随余宽伸展（另计 30px 间距），只吃正文之外的余宽且保持原 210px 出现阈值（「铺满」时目录保持 210px，正文占满其余宽度），不足时折为顶部「文档目录」；长标题与连续英文完整换行不截断。排版偏好共用，阅读位置和折叠按文档记忆。无脚本和其他文档仍沿用约 80% 字号与完整页 100rem 栏宽。
6. 代码块为方角（无圆角）；语法高亮用 GitHub prettylights（亮）/ GitHub Dark（暗）双模式色板，
   选择器基于 syntect 输出的 scope atom 类名（`pre code span.keyword` 等），代码块背景色不变。
7. 浏览壳采用统一顶栏与按需预览（[ADR 0005](docs/adr/0005-unified-browse-on-demand-preview.md)）：
   列表/网格不强占分栏，条目菜单由服务端原生 `<details>` 提供，移动端底部菜单与全屏预览是同一语义的响应式形态；
   预览沿用现有 fragment/安全边界，不为状态衔接绕开可信完整页。
8. 可选客户端验证（默认关闭）采用一次性 8 位数字码、`cb_verify` 会话 cookie 与覆盖全部路由的门禁中间件，
   会话/限速只在内存，不新增依赖或静态资源；启动器提供开关、验证码行与复制；见
   [ADR 0006](docs/adr/0006-client-verification.md)。

## Agent skills

### Issue tracker

Issues and specs are tracked as local Markdown under `.scratch/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage roles use the default canonical label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Domain documentation uses the single-context layout. See `docs/agents/domain.md`.
