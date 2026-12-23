# Chapbook v0.9.4 — 修正 macOS Dock 图标显示为 egui 默认图标

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.9.4/docs/brand/Chapbook-Launcher.png)

v0.9.3 去掉了 macOS 上的 `with_icon`，但 viewport 图标留空时 eframe 会回退到自带的 egui 默认图标，并照常调用 `NSApplication.setApplicationIconImage`。应用包里的书页图标因此被一个黑底白色六边形覆盖。

## 修正

- macOS 启动器向 eframe 传入空的 `IconData`，触发 eframe 自带的跳过逻辑，不再调用 `setApplicationIconImage`。Dock、Finder 和 Cmd-Tab 直接使用应用包里的 Icon Composer 图标（`Assets.car`），旧版 macOS 继续使用 `AppIcon.icns`。
- 图标图形、`AppIcon.icon`、`AppIcon.icns`、`Assets.car` 与 DMG 打包流程不变。

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | `Chapbook-0.9.4-macos-arm64.dmg`（或 `chapbook-aarch64-apple-darwin.tar.gz`） |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。替换应用或程序后运行 `chapbook --version` 可确认版本为 `chapbook 0.9.4`；重启原有服务并刷新已打开的页面即可。

本次 v0.9.4 构建仍未配置 Developer ID 凭据，DMG 为 ad-hoc 签名；首次打开若被 Gatekeeper 拦截，到「系统设置 → 隐私与安全性」点「仍要打开」，或执行：

```bash
xattr -dr com.apple.quarantine /Applications/Chapbook.app
```
