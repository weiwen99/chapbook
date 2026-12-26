<h1><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/Chapbook-Logo-on-dark.svg">
  <img alt="Chapbook" src="docs/brand/Chapbook-Logo.svg" width="315">
</picture></h1>

chapbook（/ˈtʃæpbʊk/，小册子）—— 轻量高性能静态文件服务器：把一个目录变成一本可读的小册子。
默认构建命令行程序 `chapbook`；另提供可选图形启动器 `chapbook-launcher`（macOS、Linux、Windows）。每个程序均可独立单文件运行，
前端资源全部内嵌，无外部资源文件依赖。

## Features

- **Browser Views** — 启用 JS 时目录默认书桌，另有通栏列表和自适应网格；三视图与搜索页共用统一顶栏（品牌、路径、视图组、跨目录搜索、刷新、更多）。列表常显名称/类型/大小/修改时间，访问与创建时间按容器宽度开启；网格分文件夹货架与文件卡片（纸张图标或真实缩略图）。隐藏项与六键双向排序适用于目录与搜索结果；当前目录筛选适用于目录列表与网格
- **Recursive Search** — `/__/search?q=` 服务端递归文件名搜索（过滤后确定性 BFS 取前 500 个候选，再按当前规则排序，不建索引）
- **Keyboard Navigation**（列表和网格）— `j/k/↑/↓` 移动选中项，`Enter` 当前页打开完整页、`o` 新标签打开，`p` 预览选中项，`v` 按列表→网格→列表循环，`/` 聚焦当前目录筛选（搜索页为搜索框），`Backspace` 上级目录，`Escape` 逐层关闭菜单/筛选/预览；输入框和修饰键不触发视图切换
- **Preview Panel** — 列表/网格中按需打开右侧预览分栏（手机为全屏并可返回原处），以 fragment 渲染 .md/.org/Office/EPUB/FB2/CBZ/代码/图片/音视频，以及内容为严格 UTF-8 的未知扩展名纯文本，并以 sandboxed iframe 显示 .html/.htm 浏览器原生页面；HTML 预览可在页面与高亮源码（带行号）之间切换。独立图片在预览分栏、书桌阅读区和手机全屏中按可用区域等比完整显示（横图、竖图、小图均保留四边，不裁切或拉伸），网格缩略图仍裁切填充。选中与已打开相互独立：空白/箭头只移动选择，眼睛、`P` 或预览按钮打开选中项，面板打开时工具条预览按钮收起面板。书桌阅读栏打开 HTML 时提供同一 页面/源码 工具栏
- **Markdown Rendering** — `.md` 文件经 comrak 纯 Rust 渲染为 HTML：自建 TOC 侧栏、标题锚点、syntect 语法高亮、YAML front matter 标题、KaTeX 数学公式；无外部 CDN 依赖
- **Org-mode Rendering** — `.org` 文件经 orgize 纯 Rust 渲染为 HTML：自建 TOC 侧栏、标题锚点、4 级标题完整保留、代码块语法高亮、KaTeX 数学公式；无子进程、无外部依赖
- **Office / CSV Rendering** — `.doc/.docx/.ppt/.pptx/.xls/.xlsx/.odt/.ods/.odp/.rtf/.csv` 经 anydoc 纯 Rust 转为 GFM Markdown 后复用 comrak 渲染文档页（TOC/锚点/高亮与 `.md` 一致）；转换失败时完整页回退原始文件，fragment 显示安全占位；PDF 除外——浏览器原生打开
- **Book Previews** — EPUB、FB2、CBZ 服务端可读预览，独立阅读页无 JS 也可读；能力与限制见下文
- **Code Highlighting** — 源代码文件（含 `.txt`/`.log`/`.env`）按 Accept 协商返回 syntect 高亮 HTML 或原文；普通代码带行号，JSON 使用下述[专用预览](#json-预览)。`?raw=1` / `?view=1` 显式覆盖。覆盖 60+ 语言（内置 + 内嵌补充 TypeScript/TOML/Kotlin/Swift/Dockerfile/GraphQL 等）
- **Range Requests & Media** — 支持断点续传（tower-http `ServeFile` 内置）；音视频浏览器内播放与 seek
- **Open Locally & Download** — `?download=1` 显式下载（RFC 8187 编码文件名）；本机访问时可用系统默认应用打开文件（Linux xdg-open / macOS open / Windows ShellExecuteExW，仅 loopback + token 校验通过时）
- **Security** — 逐分量路径解析，路径穿越返回 403；原始内容用 `sandbox allow-scripts` CSP 隔离（非下载的成功 PDF/音视频响应例外，强制 nosniff）；HTML 预览的 iframe 同样只允许 scripts，不含 `allow-same-origin`；所有 CB 完整页带 `frame-ancestors 'none'; script-src 'self'` 与 `X-Frame-Options: DENY`；Org 危险链接拒绝；悬空符号链接不会拖垮目录列表
- **单文件分发** — 前端资源与 syntect 语法集全部内嵌进二进制，无外部文件依赖

## JSON 预览

- `.json`（扩展名大小写不敏感）默认显示高亮的格式化视图，对象与数组可逐项折叠／展开，
  也可使用“全部展开／全部折叠”；空对象、空数组和标量直接显示。
- “格式化／原文”就地切换。原文保留文件的原始空白、换行和制表符，不附加行号；
  切换保留当前折叠状态，不重新请求文件、不改变 URL 或浏览历史，不修改磁盘文件。
- 格式化只调整展示布局，字段顺序、重复键、大整数、指数与字符串转义保持原始写法。
  独立阅读页、列表／网格预览面板和书桌阅读栏共用同一实现；亮暗主题自动跟随系统。
- 格式化限 64 层、20,000 个值（根值也计入层数与数量）。非法 JSON 或结构超限时提示并显示高亮原文；
  无 JavaScript 时仍有服务端高亮原文，不显示不可用的控件。
- 沿用代码预览的 1 MiB／严格 UTF-8 限制：文件超限或非 UTF-8 时，完整页回退原文件，
  fragment 显示安全占位。`?raw=1`、`?download=1` 与 Range 始终保留原始字节语义。

## 书籍预览

| 格式 | 可读内容 | 源文件上限 |
|---|---|---|
| EPUB | 正文、基本结构、内嵌图片、跨章节/段落锚点；不保留原 CSS 与分页版式 | 32 MiB |
| FB2 | 正文、封面/内嵌图片、源顺序 notes 与链接；严格按 BOM/声明编码解码，含 UTF-8、UTF-16、Windows-1251 | 32 MiB |
| CBZ | ZIP 中图片按完整成员名自然排序，提供页目录与前后页链接 | 512 MiB；最多 4,096 个归档成员 |

- CBZ 只接受单卷 ZIP32、Stored/Deflated；不支持 ZIP64、加密归档、CBR/CBT。
  忽略隐藏成员、`__MACOSX`、目录、符号链接和非图片。单页解压后最多 32 MiB、压缩数据最多 64 MiB。
- 图片支持 PNG/APNG、JPEG、GIF、BMP、WebP、AVIF、ICO、SVG，实际解码能力取决于浏览器。
  EPUB/FB2 内嵌图片单张最多 16 MiB、去重后合计最多 24 MiB；SVG 只作为隔离的图片显示，不注入文档 DOM。
- 完整页、列表/网格预览面板、书桌阅读栏共用服务端正文；网格中可用 `j/k` 选中后按 `p` 预览。
  无 JS 时 CBZ 仍可阅读，但浏览器可能请求全部图片；服务端最多同时处理两个页任务。
- `?raw=1`、`?download=1` 始终保留原始字节和 Range 能力。格式损坏、不支持或超限时，
  完整页回退原文件、fragment 显示占位；转换忙时完整页返回 503，fragment 显示安全占位。
  CBZ 图片子资源独立报错，不提前解压整本；归档修改后请重新加载。
- 不包含 DRM、MOBI、XPS/OXPS、ODG、`.fb2.zip`，也不新增书签、标注或阅读进度同步。
  实现限额、安全约束与验收见[定稿设计](.scratch/book-previews/spec.md)及[评审记录](.scratch/book-previews/review.md)。

## 可选图形启动器

默认构建仅包含 CLI，不引入图形界面和文件夹选择库。需要图形界面时显式构建：

```bash
cargo build --release --locked --features launcher --bin chapbook-launcher
```

`windows-launcher` 是 v0.8.x 的旧特性名，保留为 `launcher` 的别名。三个平台共用同一套界面与状态机：
窗口宽 672 pt，浅色/深色随系统切换；点击「选择文件夹…」或把文件夹拖进窗口后开始启动。
启动器用「扉页」界面呈现首页（最近打开的文件夹）、运行页（地址与访问范围）、启动设置和提示页：

在「启动设置」中选择「局域网」，需要限制访问时打开「客户端验证」并保存。每次启动文件夹前仍要确认局域网访问。关闭验证时，能连接到这台电脑的人无需密码即可查看和下载文件；开启时，请在运行页分别复制地址和验证码。点「在浏览器中打开」会从本机直接进入。开启验证后，手动打开局域网地址时，即使在同一台电脑上也可能需要验证。

访问范围默认「仅限本机」，客户端验证默认关闭。启动器会记住开关，不保存验证码。运行中修改设置，下次启动服务时才生效；要立即按新设置分享，先停止服务，再重新打开文件夹。

- 端口默认自动；选择固定端口时遇到占用会给出「这次用自动端口」或去设置修改的提示。
- 关闭窗口或点「停止服务」会优雅停止内嵌服务，等待上限 2 秒；仅关闭浏览器不会停止服务。
- 自动打开浏览器失败不会阻塞停止，运行页会内联显示错误；「复制地址」与「复制验证码」分别把地址与 8 位验证码写入剪贴板。

启动器内嵌与服务端同一个 Router，和 CLI 各自独立，不需要另一个二进制或源码，可单独复制运行。
它不依赖 Rust、GCC、PowerShell、WSL 或任何外部运行工具；Linux 上需要桌面环境提供 OpenGL 与
X11/Wayland 运行库（启动时按需加载），文件夹选择框经 xdg-desktop-portal。配置保存在平台标准配置目录的
`Chapbook/config.json`（Linux 为 `$XDG_CONFIG_HOME/chapbook/config.json`），包含访问范围、客户端验证、固定端口、
自动打开浏览器和最多 8 条最近目录；缺失或损坏时回退默认值（旧配置缺 `verify` 字段按关闭处理）。路径显示沿用网页的转义规则（非法字节显示为
`\xNN`，不把控制字符直接写入界面）。非 UTF-8 路径本次仍可正常服务，但不写入最近记录，因为 JSON 配置无法
无损保存它。

## Build

### Prerequisites

- Rust 1.88 或更新版本（edition 2024，建议通过 [rustup](https://rustup.rs) 安装）
- 构建期需要 C 编译器（QuickJS 和 onig）；Windows 使用下述 GNU/MinGW-w64 工具链，不使用 MSVC
- 无任何运行时外部依赖（pandoc/emacs 已随 Phase 2 完全退出）

### 构建可执行文件

```bash
# 发布构建（LTO + strip）
cargo build --release

# 产物路径
./target/release/chapbook
```

开发期可用 `cargo build`（快，未优化），产物在 `target/debug/chapbook`。

### Windows x64（原生运行，无需 WSL）

Windows 使用系统安全随机源和默认应用接口，
中文与空格路径保持 UTF-16，不经 `cmd /c start` 或 PowerShell 拼接命令。
Windows URL 路径拒绝盘符、反斜杠、UNC/设备路径（包括正斜杠编码形式）及 NTFS ADS。
Windows 发行包 `chapbook-x86_64-pc-windows-gnu.zip` 内含 `chapbook.exe` 与
`chapbook-launcher.exe`；也可按下文自行构建。

发布 zip 内的 exe 只依赖 Windows 10+ x64 的系统 DLL（KERNEL32、msvcrt、ole32、shell32、
ws2_32 等），不需要 MinGW/GCC/MSYS2 或额外运行库；下列 GNU 工具链与 `patch` 仅用于构建。

构建需要 Rust GNU 工具链、MinGW-w64 GCC（x86_64、SEH、MSVCRT；例如
[mingw-builds](https://github.com/niXman/mingw-builds-binaries/releases) 的 `x86_64-…-posix-seh-msvcrt-…` 包）
与 GNU `patch`（可使用 Git for Windows 附带的 `usr\bin\patch.exe`，本机验证版本为 2.7.6）。
QuickJS 在构建期调用 `patch` 应用补丁，并使用 GNU C 扩展；不能仅安装 Visual Studio/MSVC 后直接构建。
Windows 构建图形启动器还需要 MinGW-w64 的 `windres`，用于把图标嵌入 EXE。
CI 显式安装 MSYS2 的 `patch`，避免误用 runner 中会崩溃的 Strawberry Perl 版本；这些工具都不是运行时依赖。

先安装 Rust GNU 工具链，并将上述 MinGW-w64 包解压到自选位置。
下面以 `%LOCALAPPDATA%\chapbook-tools\mingw64` 为示例安装目录；请按实际位置调整路径。
在项目目录打开 PowerShell：

```powershell
# 仅设置当前 PowerShell 会话；其他安装位置请相应调整 MinGW/Git 路径
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:LOCALAPPDATA\chapbook-tools\mingw64\bin;$env:ProgramFiles\Git\usr\bin;$env:Path"
# 首次安装 GNU 工具链
rustup toolchain install stable-x86_64-pc-windows-gnu --profile minimal
cargo +stable-x86_64-pc-windows-gnu build --release --locked

# 可选：构建图形启动器（默认构建不包含）
cargo +stable-x86_64-pc-windows-gnu build --release --locked --features launcher --bin chapbook-launcher

# 服务当前目录；浏览器访问 http://127.0.0.1:8888/
.\target\release\chapbook.exe .
# 或指定需要浏览的目录
.\target\release\chapbook.exe --port 9000 "D:\文档"
```

默认产物 `chapbook.exe` 保留原有命令行用法；显式启用 `launcher`（或旧别名 `windows-launcher`）后可另构建图形启动器。
每个二进制均可单独运行。CLI 按 `Ctrl+C` 停止，图形启动器关闭窗口或点「停止服务」停止。
默认只允许本机访问；除非确实需要局域网共享，不要改为 `--host 0.0.0.0`。

### macOS 应用包（DMG）

macOS 应用包把 `chapbook` 与 `chapbook-launcher` 放进 `Chapbook.app`，再和「应用程序」快捷方式一起打成 DMG：

一键构建并打包（版本号默认取 `Cargo.toml`，输出到 `dist/`）：

```bash
scripts/build-macos-dmg.sh --ad-hoc
scripts/build-macos-dmg.sh --sign
```

也可以分开执行 `cargo build --release --locked --bins --features launcher --target aarch64-apple-darwin` 与
`scripts/package-macos-dmg.sh (--sign|--ad-hoc) --bin-dir target/aarch64-apple-darwin/release --output FILE.dmg --version VERSION`。
`--sign` 使用 `MACOS_SIGN_IDENTITY`（或钥匙串中已有的 Developer ID Application 身份），并需要
`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_PASSWORD`：脚本会签名、公证并装订应用与 DMG。
没有这些凭据时改用 `--ad-hoc` 生成仅 ad-hoc 签名的本地验收包；下载后的 ad-hoc 包仍会被 Gatekeeper 拦截。
CI 的 `macos-dmg` 任务在有证书时自动走 `--sign`，从 Repository secrets 读取 `MACOS_CERTIFICATE`（base64 的 `.p12`）、
`MACOS_CERTIFICATE_PASSWORD`、`MACOS_SIGN_IDENTITY`（可选）、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_PASSWORD`。
打包需要完整 Xcode（`actool`；只装 Command Line Tools 不够）：`docs/brand/AppIcon.icon` 是 Icon Composer 源，
`actool` 据此生成 macOS 26 及以后使用的 `Assets.car`；旧版 macOS 的 `AppIcon.icns` 仍由
`docs/brand/Chapbook-App.png` 生成。`Info.plist` 同时写 `CFBundleIconName` 与 `CFBundleIconFile`。

### Install

```bash
cp target/release/chapbook /usr/local/bin/
```

预编译二进制与中文发布说明见 [GitHub Releases](https://github.com/weiwen99/chapbook/releases)。
macOS Apple Silicon 提供 `Chapbook-<版本>-macos-arm64.dmg`：打开后把 `Chapbook.app` 拖入「应用程序」，
`chapbook-launcher` 与命令行程序 `chapbook` 都在应用包内。其余平台与命令行单独使用仍可下载压缩包。
v0.10.0 支持 Linux x86_64（musl）、macOS Apple Silicon 和 Windows x86_64（GNU），版本说明见
[v0.10.0 发布概要](docs/release-notes-v0.10.0.md)。更新后需重启原有 chapbook 进程。

macOS 发布包在配置 Apple Developer ID 证书与公证凭据的 CI 中自动签名并公证；没有凭据时 CI 仍会
生成仅 ad-hoc 签名的 DMG 用于验收，首次打开可能被 Gatekeeper 拦截。验收时可先把 `Chapbook.app` 拖入
「应用程序」，再到「系统设置 → 隐私与安全性」点「仍要打开」，或对本地验收包执行
`xattr -dr com.apple.quarantine /Applications/Chapbook.app`。

## Run

```bash
chapbook /path/to/serve
# 指定监听地址与端口
chapbook --host 127.0.0.1 --port 9000 /path/to/serve
```

```
Usage: chapbook [OPTIONS] <root-directory>

Arguments:
  <root-directory>  Directory to serve (must exist)

Options:
  -h, --host <HOST>  Bind address [default: 127.0.0.1]
  -p, --port <PORT>  Listen port [default: 8888]
      --verify       启用客户端验证（回环连接免验证）
      --help         Print help
  -V, --version      Print version
```

默认仅监听本机回环；局域网分享需显式 `--host 0.0.0.0`。

注意：`-h` 是 `--host` 的短选项，查看帮助请用 `--help`。

日志级别通过 `RUST_LOG` 控制，如 `RUST_LOG=debug chapbook .`。

### 客户端验证

客户端验证默认关闭。`chapbook --verify .` 仍只监听本机回环地址，回环连接免验证。要在可信的局域网中分享当前目录并要求验证，运行：

```sh
chapbook --host 0.0.0.0 --verify .
```

服务启动时，终端会在默认的 info 日志里显示一次 8 位验证码。把地址和验证码告诉需要访问的人。非回环访问时，浏览器先显示验证页。输入或粘贴验证码，空格和连字符可以保留。验证通过后，浏览器会继续打开原地址。下载链接会继续下载。连续输错时，请按页面提示稍后重试。

同一浏览器使用 Cookie 记住这次验证，最长 24 小时。更换浏览器、清除 Cookie 或会话失效后需要重新验证。重启服务会更换验证码，旧会话随之失效。通过验证可以查看和下载文件，不会获得写入或「本机打开」权限。HTTP 不加密验证码、会话或文件内容，请只在可信网络中分享。

## Browsing

### 书桌

首次进入目录，左边是这一层的文件，右边是空白阅读区。点击目录只换文件栏，点击文件只换正文。窄屏点「‹ 文件」返回。用「定位当前」找回阅读中的文件，桌面点「专注」收起文件栏。拖动分隔线或聚焦后按左右键调宽，双击或回车恢复 360px。

书桌与列表、网格、跨目录搜索共用同一条顶栏：品牌、路径、书桌/列表/网格视图组、搜索、刷新与「⋯」。三条视图入口在顶栏直接切换，书桌不再把视图切换藏在「⋯」里。

文件栏和阅读区各自滚动。桌面上滚动或用键盘聚焦时会显示当前位置；把鼠标移到栏的右缘，拖动加宽的滑块可快速定位。触屏、高对比度模式或浏览器不支持时沿用系统滚动条。

- 在文件栏输入名称片段即时筛选。默认名称自然升序（`v2` 在 `v12` 前），文件夹优先。点击文件夹数或文件数跳到该组；关闭文件夹优先后混排，数字只作统计。排序、分组、栏宽与下述查看方式随操作保存；筛选和各层浏览位置只在本页保留。
- 切回页面、点击「↻」或持续可见时每隔约 10 秒刷新当前目录。点击「新增 N」逐个定位，点击文件才打开；用上下箭头翻看，点「返回原处」恢复筛选与位置。「⋯ → 新增文件的查看方式」还可选「只看新增」和「浮层速览」。清除标记不删除文件。切换目录后从新目录的首次成功读取开始计数。
- 当前目录里打开的文件被覆盖时，点「重新加载」才换版；移除后保留已有预览。判断依据是名称、文件系统修改时间和大小，不读取内容做比对。同大小且修改时间不变、两次刷新之间短暂出现的文件可能检测不到。
- HTML 用沙箱显示，可切换源码。PDF 使用浏览器内置查看器；两个格式都可点右上「新标签」直接打开原文件。若浏览器不显示 PDF，可用新标签或下载。
- 「⋯」中提供显示隐藏项、文件夹优先、新增文件查看方式与清除新增标记；放大镜打开跨目录搜索。从列表或网格切回书桌时走可信完整页，保留当前目录、选择与已打开文件为阅读状态；从搜索页则进入根目录。
- 原来使用树视图的标签页加载新版后会在原目录使用书桌，无需清除站点数据。原先选中的文件只定位，已经打开的文件可继续阅读。旧搜索页保留查询，按列表或已选的网格显示结果。

### 列表与网格

目录与搜索（以及书桌）共用同一顶栏骨架；列表和网格默认只显示单栏条目，右侧预览按需打开，打开后桌面文件区按 `clamp(320px, 32%, 520px)` 收为约三分之一并重排（1440px 网格由 6 列收为 2 列）。

- 顶栏左侧是品牌与路径面包屑（目录页带上级箭头），中间是「书桌 / 列表 / 网格」视图组，右侧依次是跨目录搜索、刷新和「⋯」菜单。搜索页没有书桌布局：视图组保留列表/网格，另追加一个回根目录书桌的入口。视图组与菜单在键盘焦点/悬停时显示提示。
- 列表上方是当前视图工具条：当前目录筛选、文件夹数/文件数（点击跳到对应分组）、排序菜单与「预览」按钮。搜索页同一位置是跨目录搜索框。目录筛选只作用于当前列表/网格，不改 URL 与偏好；跨目录搜索走 `/__/search?q=` 并保留当前排序/隐藏规则。
- 列表行常显名称、类型、大小、修改时间；访问时间与创建时间放在「⋯ → 访问与创建时间」中，仅在主区容器宽于 1170px 时显示，空间不足自动收起（窄宽下切换会提示）。名称与类型图标分列，名称按后缀拆开显示，表格时间显示到分钟；悬停、键盘焦点或选中时出现眼睛按钮，行尾「⋯」打开条目菜单（预览、在书桌中打开/进入文件夹、所在目录、新标签、下载、本机打开）。
- 行高桌面标准约 45px、紧凑约 35px；手机标准约 60px、紧凑约 49px。紧凑、额外时间列、文件夹优先等偏好只在主动切换时保存；禁用存储时当前页仍生效。
- 网格按主区宽度自适应列数：1440px 约 6 列（桌面打开预览分栏后约 2 列），4K（DPR 1.5，正文 17px）约 9 列（分栏后约 2 列），手机 2 列。文件夹是文件夹货架（桌面多列、手机单列），文件是带类型色洗的卡片：图片显示真实缩略图，其余显示折角纸张图标与后缀标牌。点缩略图/纸张预览，点文件名或双击打开完整页；卡片悬停显示眼睛与「⋯」。
- 预览按需打开：桌面在右侧形成分栏（文件区 `clamp(320px, 32%, 520px)`：1440px 约 461px、正文约 882px，1920px 及更宽封顶 520px，1024px 约 328px，800px 保底 320px；未预览时仍通栏），预览内容使用与独立阅读页相同的纸面、大纲、宽度/字号/纸色和阅读锚点；再点工具条预览按钮收起。列表、网格与书桌按已打开文件、正文段落与块内相对位置续读，正文宽度变化后仍回到同一阅读线与段落内偏移；旧版纯像素偏移、无效锚点与文件内容变化安全回退（旧偏移按像素、内容变化后夹紧或回顶）。独立图片在预览与书桌阅读区按可用区域等比完整显示。手机与窄屏（≤760px）全屏覆盖，通过顶部「文件」/关闭或底部「⋯」动作返回，关闭后恢复原列表滚动位置与选中项。800px 左右窄分栏时读取操作收进预览工具条的「⋯」弹出菜单。
- 选中用暖色底纹，已打开用墨绿底纹并带「预览中/阅读中」pin；两者独立，重合时优先已打开。眼睛按钮或 `P` 预览当前选中项，`Enter` 当前页打开完整页、`o` 新标签打开；切换列表/网格保留选中与已打开文档，切到书桌则进入阅读状态，切回列表/网格时恢复同一条目预览。排序/隐藏、刷新与历史恢复均按路径身份保持已打开文档与阅读位置；阅读位置在历史快照与同源偏好中只以结构路径和偏移数字保存，不含正文或本机打开 token。
- 所有排序、隐藏、筛选、导航规则与 URL 约定沿用既有契约：排序键为名称、类型、大小、修改时间、访问时间、创建时间，每键双向；目录始终在文件前。列表名称按原始字节、区分大小写、不做自然排序（`file10` 在 `file2` 前）；书桌 JSON 默认数字感知自然序（`v2` 在 `v12` 前），两者差异保留。
- 隐藏项按条目自身的 basename 是否以 `.` 开头判断（符号链接按链接名）；过滤不限制文件访问，直链仍可打开。`?sort=Size:Desc&hidden=1` 可分享显示规则，`hidden` 仅接受 `0|1`；非法排序或隐藏值返回 404。后续目录/搜索导航延续规则，离开搜索时移除 `q`。URL 不携带浏览布局，`view=1` 仍表示文件强制渲染。
- 有 JS 时，各浏览视图共享同源保存的排序键、方向和隐藏偏好；冷访问显式 URL 优先，历史项、reload 和 BFCache 按自己的快照恢复，不覆盖其他 tab 的默认偏好。同位置控件变化不增加历史，实际目录/文件/搜索导航才新增。排序/隐藏只更新受影响的条目区，不重新转换已打开的文档。
- 本机打开仅在有合法 token 的完整目录/搜索列表、网格可用，书桌与独立阅读页不携带该能力；token 不进入历史快照、存储或 fragment。
- 无 JS 时保留服务器列表、文件链接、表头排序与搜索表单；顶栏的列表链接、搜索、刷新与「⋯」（含隐藏项开关）以及工具条的排序菜单使用原生链接/表单与 `<details>` 弹出层（书桌/网格视图切换需 JS），不读浏览器偏好、不使用 cookie。网格布局、按需预览、当前目录即时筛选与移动底部菜单依赖 JS。
- 手机触屏不依赖悬停：行尾眼睛与「⋯」始终可见，条目菜单和预览/书桌阅读操作以底部弹出菜单呈现；输入与菜单项保持 43–46px 命中区。`prefers-reduced-motion` 下关闭过渡动画。

### Reading

启用 JS 时，Markdown 和 Org 的标题、正文和章节目录按浏览器所在平台选择默认字体：Windows 默认全黑体，其他平台默认全宋体，与运行 Chapbook 服务的系统无关。已在「Aa → 字体」中保存的选择优先。正文默认 17px、字重 400、行距 1.9，代码块保持等宽。纸面默认白色，不随系统暗色切换。点标题旁的三角折叠整节，再次展开保留下级开合；用「大纲」选择显示层级。

「Aa → 正文宽度」默认自适应阅读区，最多 80 个全角字宽（17px 字号时为 1360px）。读宽表或长代码可选「铺满」，也可选 540、600、680、760 或 880px。右侧目录按阅读区余宽从 210px 伸展到 330px（另计 30px 间距），只使用正文之外的余宽，不缩正文与字号（「铺满」时目录保持 210px，正文占满其余宽度），长标题与连续英文完整换行；空间临界时沿用原 210px 出现阈值，余宽不足则点正文上方的「文档目录」展开。「铺满」有目录时也先给正文留足 80 个字宽，放下右侧目录后再扩展正文。字体可选全黑体、全宋体、黑标题 · 宋正文。超宽表格、代码块和公式可在块内横向滚动。

两种格式共用 Aa 的宽度、字体、字号、行距与纸色偏好。以前选过的固定宽度继续生效。阅读位置和折叠按同源文件路径记忆；首次全展开，Org 的 `#+STARTUP: overview`、`content`（所有标题）、`showall` 等显式指令优先。禁用浏览器存储时设置只在本页生效。

Markdown、Org、代码、Office／CSV、EPUB／FB2／CBZ 的独立阅读页使用紧凑的吸顶导航，不再显示浏览视图切换组和禁用的隐藏／排序控件。
顶栏显示路径面包屑与实际文件名，正文标题留在正文；PDF 仍交给浏览器原生查看器。

- **所在目录**：进入文件的父目录，沿用保存的浏览视图（无偏好时为书桌）与当前排序／隐藏规则。
  只选中并滚动到可见文件，不自动打开预览，不改变偏好，也不为定位强行显示隐藏项。
- **书桌**：点「在书桌中打开」，在父目录的书桌继续阅读这个文件，并记住书桌作为默认浏览视图。后退回到原来的独立阅读位置。
- **搜索**：点击或按 `/` 展开文件名搜索，Escape 收起并返回搜索入口；提交进入既有搜索结果页。
  本文查找仍使用浏览器的 `⌘F / Ctrl+F`。
- **下载／复制链接**：下载原始文件，复制当前 URL（保留已有章节锚点）；剪贴板不可用时提供完整链接供手动复制。
- 宽屏以单行呈现，长路径可展开；窄屏保留“所在目录＋文件名＋更多”，完整路径和所有次级操作收在“更多”中，
  无需悬停。无 JS 时，所在目录、路径链接、搜索表单与下载仍可用，书桌与复制按钮不显示。

## Development

```bash
cargo run -- /tmp              # 直接运行
cargo test                     # 全部测试（无外部依赖，恒跑）
cargo fmt --check              # 格式检查
cargo clippy --all-targets -- -D warnings  # 静态检查（零警告）
```

浏览器行为验收使用现有 Chromium 与 Node，自建隔离服务、临时目录和 profile：

```bash
cargo build --release
CHROME_BIN=/path/to/chrome node tests/browser_mode_toggle_toolbar_acceptance.mjs
CHROME_BIN=/path/to/chrome node tests/browser_tree_async_acceptance.mjs
CHROME_BIN=/path/to/chrome node tests/browser_pdf_native_open_acceptance.mjs
CHROME_BIN=/path/to/chrome node tests/browser_client_verify_acceptance.mjs
```

客户端验证验收从 Node `os.networkInterfaces()` 选择本机非回环 IPv4 地址访问服务；找不到非回环 IPv4 时脚本输出 skipped 并退出 0（记为未覆盖，不当作通过）。

默认使用 `target/release/chapbook`；可用 `CB_BIN` 指定其他构建产物。浏览器验收需使用完整 Google Chrome（`chrome-headless-shell` 不支持 BFCache，PDF/历史用例会失败）：`CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`。

行为契约、安全不变量与模块说明见 [AGENTS.md](AGENTS.md)；
设计提案见 [docs/](docs)，标志原稿与使用说明见 [品牌资产](docs/brand/README.md)。

## License

[Apache License 2.0](LICENSE)。内嵌第三方资源（Materialize 等）的许可证与归因见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
