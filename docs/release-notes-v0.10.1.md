# Chapbook v0.10.1 — Linux 启动器跟随符号链接字体

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.10.1/docs/brand/Chapbook-Launcher.png)

## 修复

- Linux 图形启动器发现系统字体时跟随字体目录里的符号链接：NixOS `fonts.fontDir.enable` 生成的 `/run/current-system/sw/share/X11/fonts` 等字体目录由指向 `/nix/store` 的符号链接组成，此前启动器按不跟随链接的目录项元数据判断文件，跳过全部符号链接字体，中文显示为方块。现在改为跟随符号链接读取元数据；仍按 canonical 路径去重，并保留目录深度、候选数量与总字节上限。

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | `Chapbook-0.10.1-macos-arm64.dmg`（或 `chapbook-aarch64-apple-darwin.tar.gz`） |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。替换应用或程序后运行 `chapbook --version` 可确认版本为 `chapbook 0.10.1`；重启原有服务并刷新已打开的页面即可。

本次 v0.10.1 构建仍未配置 Developer ID 凭据，DMG 为 ad-hoc 签名；首次打开若被 Gatekeeper 拦截，到「系统设置 → 隐私与安全性」点「仍要打开」，或执行：

```bash
xattr -dr com.apple.quarantine /Applications/Chapbook.app
```
