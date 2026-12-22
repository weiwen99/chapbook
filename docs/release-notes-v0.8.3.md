# Chapbook v0.8.3 — 从一行命令到一本小册子

![Chapbook 标志](https://raw.githubusercontent.com/weiwen99/chapbook/v0.8.3/docs/brand/Chapbook-Preview.png)

`chapbook .` 把当前目录摊成一本小册子。新标志左页的 `>` 是终端提示符，右页正在翻起。书脊上方那颗朱红的点，就是命令末尾代表当前目录的 `.`。

- 书桌、列表、网格和搜索页的顶栏换上新标志，随系统明暗切换。屏宽不超过 370 像素时仍只显示品牌文字。
- 打开目录、搜索结果或独立阅读页，浏览器标签上都会出现小册子图标。阅读正文保持原样。
- Windows 图形启动器 `chapbook-launcher.exe` 和状态窗口使用新的应用图标。

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| macOS Apple Silicon | `chapbook-aarch64-apple-darwin.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。Windows 包同时包含命令行程序和图形启动器。替换程序后重启服务，刷新已打开的页面。运行 `chapbook --version` 可确认版本为 `chapbook 0.8.3`。
