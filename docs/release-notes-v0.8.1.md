# Chapbook v0.8.1 — 给正文多留一点空间

在列表或网格里选中文稿，按 `P` 打开预览。左边仍能挑文件，右边每行能多排一些字。在 macOS 上用 Chrome 对比同一篇文稿，窗口宽 1440px、阅读设置保持默认时，正文宽度从 v0.8.0 的 652px 增至 882px。

## 文件栏与章节目录

- **文件区**在列表和网格的桌面预览中按窗口宽度的 32% 分配，最窄 320px，最宽 520px。关掉预览，列表和网格恢复通栏。手机上仍是全屏预览。
- **章节目录**会利用 Markdown 和 Org 正文之外的空白，从 210px 逐步拓宽到 330px。长标题和连续的英文字符都能完整换行。右侧目录出现所需的最小余宽仍是 240px（含 30px 间距）。空间不够时，点正文上方的「文档目录」展开。选择「Aa → 正文宽度 → 铺满」时，右侧目录保持 210px，给宽表格和长代码留出空间。

## 阅读字体

启用 JavaScript 后，Markdown 和 Org 的标题、正文和章节目录默认用全黑体。正文仍是 17px、常规字重（400）、1.9 倍行距，代码仍用等宽字体。默认字体栈包含 macOS 的苹方、Windows 的微软雅黑和 Linux 的 Noto Sans CJK SC，并保留系统字体回退。

「Aa → 字体」依次提供「全黑体」「全宋体」「黑标题 · 宋正文」。原来选过的字体继续生效；没有保存过选择，或保存的值无效时，使用全黑体。

## 升级提示

| 平台 | 安装包 |
| --- | --- |
| Linux x86_64（musl 静态链接） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| macOS Apple Silicon | `chapbook-aarch64-apple-darwin.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

下载后，对照同名 `.sha256` 文件校验安装包。Windows 压缩包同时包含命令行程序 `chapbook.exe` 和图形启动器 `chapbook-launcher.exe`。

替换程序后，运行 `chapbook --version` 应显示 `chapbook 0.8.1`。重启 Chapbook 并刷新已打开的页面即可，无需清除浏览器中的阅读偏好。
