# Chapbook v0.9.3 — macOS Dock 图标恢复标准尺寸

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.9.3/docs/brand/Chapbook-Launcher.png)

v0.9.2 启动后，macOS Dock 里的 Chapbook 图标比旁边应用大一圈。原因是图形启动器也在 macOS 上传入了内嵌的 256×256 PNG 窗口图标：eframe 会把这张满画布 PNG 设为 `NSApplication.applicationIconImage`，覆盖应用包里的 AppIcon 并绕过 macOS 26 的图标网格，导致图标铺满 54 pt 槽位，而常规应用是 44 pt。

## 修正

- `chapbook-launcher` 只在 Windows / Linux 设置窗口图标；macOS 不再调用 `with_icon`，Dock、Finder 和 Cmd-Tab 直接使用应用包里的 Icon Composer 图标（`Assets.car`），旧版 macOS 继续使用 `AppIcon.icns`。
- 图标图形、`AppIcon.icon`、`AppIcon.icns`、`Assets.car` 与 DMG 打包流程不变。

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | `Chapbook-0.9.3-macos-arm64.dmg`（或 `chapbook-aarch64-apple-darwin.tar.gz`） |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。替换应用或程序后运行 `chapbook --version` 可确认版本为 `chapbook 0.9.3`；重启原有服务并刷新已打开的页面即可。

本次 v0.9.3 构建仍未配置 Developer ID 凭据，DMG 为 ad-hoc 签名；首次打开若被 Gatekeeper 拦截，到「系统设置 → 隐私与安全性」点「仍要打开」，或执行：

```bash
xattr -dr com.apple.quarantine /Applications/Chapbook.app
```
