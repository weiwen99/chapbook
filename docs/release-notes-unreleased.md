# 未发布

当前已发布版本说明见 [chapbook v0.8.3](release-notes-v0.8.3.md)。

构建与浏览器行为验收入口见 [README](../README.md#development)。

上一版发布说明见 [chapbook v0.8.2](release-notes-v0.8.2.md)。

## 下一版：图形启动器（macOS、Linux、Windows）

- 新增统一的可选图形启动器 `chapbook-launcher`（`--features launcher`）：
  以「扉页」界面选择或拖入文件夹，查看最近打开、运行中的地址与访问范围，并管理启动设置。
- 支持仅限本机与局域网访问（局域网启动前确认无密码访问警告）、自动或固定端口、
  启动后自动打开浏览器、复制地址与在浏览器中重新打开；设置保存在平台标准配置目录。
- Windows 上的旧 `windows-launcher` 特性名保留为 `launcher` 的别名；默认构建仍只有 CLI。
- 关闭窗口或停止服务时优雅关闭内嵌 HTTP 服务，最多等待 2 秒。
