# Chapbook v0.9.1 — macOS 安装包

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.9.1/docs/brand/Chapbook-Launcher.png)

macOS Apple Silicon 现在多了一个安装包：`Chapbook-0.9.1-macos-arm64.dmg`。打开后把 `Chapbook.app` 拖进「应用程序」，就可以从启动台或「应用程序」文件夹打开「扉页」启动器。

## 安装包里有什么

- `Chapbook.app` 内含图形启动器 `chapbook-launcher` 和命令行程序 `chapbook`，以及应用图标、版本信息和第三方声明。
- 应用包和 DMG 使用 `Chapbook` 应用图标；Finder 中显示为 `Chapbook.app`。
- 原有 `chapbook-aarch64-apple-darwin.tar.gz` 继续提供，方便只取两个可执行文件。
- Linux 与 Windows 的发布包不变，仍同时包含 `chapbook` 和 `chapbook-launcher`。

## 签名与首次打开

发布流程已接入 Developer ID 签名与 Apple 公证：配置 `MACOS_CERTIFICATE`、`MACOS_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_PASSWORD` 等 Repository secrets 后，构建出的应用和 DMG 会自动签名、公证并装订，首次打开走正常的系统确认。

本次 v0.9.1 构建未配置 Developer ID 凭据，DMG 使用 ad-hoc 签名。把应用拖入「应用程序」后，首次打开如果被 Gatekeeper 拦截，请到「系统设置 → 隐私与安全性」点「仍要打开」，或执行：

```bash
xattr -dr com.apple.quarantine /Applications/Chapbook.app
```

配置凭据后重新发布的 DMG 不需要这一步。

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | `Chapbook-0.9.1-macos-arm64.dmg`（或 `chapbook-aarch64-apple-darwin.tar.gz`） |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。替换程序或应用后运行 `chapbook --version` 可确认版本为 `chapbook 0.9.1`；重启原有服务并刷新已打开的页面即可。
