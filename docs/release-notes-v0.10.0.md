# Chapbook v0.10.0 — 可选客户端验证

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.10.0/docs/brand/Chapbook-Launcher.png)

## 客户端验证（可选，默认关闭）

- `chapbook --verify <目录>` 开启客户端验证：非回环访问先在浏览器输入启动时终端显示的一次性 8 位验证码，验证通过后可查看和下载文件；回环连接免验证。详见 [README 的「客户端验证」](../README.md#客户端验证)。
- 图形启动器「启动设置」新增「客户端验证」开关与随开关变化的局域网警告；开启后运行页显示验证码与「复制验证码」，「在浏览器中打开」走本机地址。
- 默认关闭；会话最长 24 小时，重启服务更换验证码并令旧会话失效；按 IP 限速。验证只授予读取，不授予写入或「本机打开」权限；HTTP 不加密验证码、会话或文件内容。

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | `Chapbook-0.10.0-macos-arm64.dmg`（或 `chapbook-aarch64-apple-darwin.tar.gz`） |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。替换应用或程序后运行 `chapbook --version` 可确认版本为 `chapbook 0.10.0`；重启原有服务并刷新已打开的页面即可。

本次 v0.10.0 构建仍未配置 Developer ID 凭据，DMG 为 ad-hoc 签名；首次打开若被 Gatekeeper 拦截，到「系统设置 → 隐私与安全性」点「仍要打开」，或执行：

```bash
xattr -dr com.apple.quarantine /Applications/Chapbook.app
```
