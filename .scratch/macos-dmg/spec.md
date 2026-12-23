# macOS 应用包与 DMG

## 目标

- 为 macOS Apple Silicon 发布 `Chapbook-<版本>-macos-arm64.dmg`，内含 `Chapbook.app` 和指向
  `/Applications` 的快捷方式，用户拖入后能从「应用程序」和启动台打开。
- `Chapbook.app` 的入口为 `chapbook-launcher`，同时在 `Contents/MacOS` 保留命令行 `chapbook`。
- 设置 `MACOS_SIGN_IDENTITY` 与 `APPLE_ID`/`APPLE_TEAM_ID`/`APPLE_APP_PASSWORD` 时，对应用和 DMG
  使用 Developer ID 签名、公证（notarytool）并装订（stapler），首次打开走正常系统授权提示。
- 没有 Developer ID 时仍可生成 ad-hoc 签名的 DMG 供本地验收；文档说明它会触发 Gatekeeper 拦截。
- `scripts/build-macos-dmg.sh --sign|--ad-hoc` 一步完成 cargo 构建与打包，默认版本取 `Cargo.toml`，
  输出 `dist/Chapbook-<版本>-macos-arm64.dmg`（`dist/` 不入库）。
- 应用图标由 `docs/brand/AppIcon.icon`（Icon Composer 源）经 `actool` 编译为 `Assets.car`，供 macOS 26 及以后
  的方形遮罩使用；`Info.plist` 同时写 `CFBundleIconName` 与 `CFBundleIconFile`。旧版 macOS 仍用由
  `docs/brand/Chapbook-App.png` 生成的 `AppIcon.icns`。
- 打包需要完整 Xcode（`actool`）。

## 验收

- `scripts/package-macos-dmg.sh --sign|--ad-hoc --bin-dir DIR --output FILE.dmg --version VERSION`
- 生成的 `Contents/Info.plist` 通过 `plutil -lint`，应用通过 `codesign --verify --deep --strict`，
  DMG 通过 `hdiutil verify`，并输出 `<dmg>.sha256`；`Contents/Resources/Assets.car` 与 `AppIcon.icns` 存在。
- 发布工作流在 tag 与 `Cargo.toml` 版本不一致时失败；签名凭据只暴露给证书导入与打包步骤，cargo 构建步骤无凭据。
