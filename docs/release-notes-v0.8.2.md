# Chapbook v0.8.2 — 仅 Windows 默认使用全黑体

v0.8.1 把所有平台的阅读字体都改成了全黑体。本版修正了这个范围：在浏览器中阅读 Markdown 和 Org 时，只有 Windows 默认使用全黑体，macOS、Linux、iOS 和 Android 等其他平台恢复全宋体。

默认字体取决于打开网页的设备，与运行 Chapbook 服务的系统无关。标题、正文和章节目录一起切换，代码仍用等宽字体。

已在「Aa → 字体」里选过全黑体、全宋体或「黑标题 · 宋正文」的，继续使用原来的选择。没有保存过选择时，升级并刷新页面就会使用对应平台的默认字体。

v0.8.1 对预览文件区和右侧章节目录宽度的调整保持不变。

## 升级提示

| 平台 | 安装包 |
| --- | --- |
| Linux x86_64（musl 静态链接） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| macOS Apple Silicon | `chapbook-aarch64-apple-darwin.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

下载后，对照同名 `.sha256` 文件校验安装包。Windows 压缩包同时包含命令行程序 `chapbook.exe` 和图形启动器 `chapbook-launcher.exe`。

替换程序后，运行 `chapbook --version` 应显示 `chapbook 0.8.2`。重启 Chapbook 并刷新已打开的页面即可，无需清除浏览器中的阅读偏好。
