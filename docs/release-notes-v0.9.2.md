# Chapbook v0.9.2 — 修正 macOS 应用图标

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.9.2/docs/brand/Chapbook-Launcher.png)

v0.9.1 的 macOS 安装包在 Dock 和 Finder 里使用旧式 `.icns`，macOS 26 及以后会把不铺满方形画布的图标缩小并放进灰色底托，看起来比旁边的应用小一圈。v0.9.2 改为同时提供系统需要的 `Assets.car` 和 `CFBundleIconName`，图标由系统按方形画布自动裁成圆角，不再被缩小。

## 应用图标

- `docs/brand/AppIcon.icon` 是 Icon Composer 源；打包时由 `actool` 编译成 `Contents/Resources/Assets.car`，并在 `Info.plist` 写入 `CFBundleIconName=AppIcon`（同时保留旧版 macOS 使用的 `AppIcon.icns`）。
- 已修复 `chapbook-launcher` 内嵌窗口图标：原先 128×128 的图案被放在 256×256 透明画布的左上角，现在为完整的 256×256 应用图标（Linux/Windows 窗口图标随之完整显示）。
- 图标仍来自同一套 Chapbook 品牌图形，不改变图形本身。

## 打包脚本

macOS 本地构建与打包合并为一步，版本号默认读取 `Cargo.toml`，输出到 `dist/`：

```bash
scripts/build-macos-dmg.sh --ad-hoc    # 本地验收包（ad-hoc 签名）
scripts/build-macos-dmg.sh --sign      # Developer ID 签名并公证（需要 Apple 凭据）
```

需要完整 Xcode（`actool`）；设置 `MACOS_SIGN_IDENTITY`、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_PASSWORD` 时自动签名、公证并装订。本次 v0.9.2 构建仍未配置 Developer ID 凭据，DMG 为 ad-hoc 签名；首次打开若被 Gatekeeper 拦截，到「系统设置 → 隐私与安全性」点「仍要打开」，或执行：

```bash
xattr -dr com.apple.quarantine /Applications/Chapbook.app
```

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | `Chapbook-0.9.2-macos-arm64.dmg`（或 `chapbook-aarch64-apple-darwin.tar.gz`） |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。替换程序或应用后运行 `chapbook --version` 可确认版本为 `chapbook 0.9.2`；重启原有服务并刷新已打开的页面即可。
