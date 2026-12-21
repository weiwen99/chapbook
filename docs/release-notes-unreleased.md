# 未发布

- 列表与网格打开预览时，桌面文件区改为约三分之一并设宽屏上限（`clamp(320px, 32%, 520px)`），正文阅读区更宽；未预览与手机全屏不变。
- Markdown 与 Org 右侧章节目录随阅读区余宽从 210px 拓宽到 330px（铺满时保持 210px），保留原临界阈值，长标题与连续英文完整换行。
- 新用户与无效字体值默认全黑体（正文 400，字体栈显式包含 macOS PingFang SC、Windows Microsoft YaHei、Linux Noto Sans CJK SC 并保留系统回退）；Aa 字体顺序为全黑体、全宋体、黑标题 · 宋正文，保留既有偏好。

本次发布说明见 [chapbook v0.8.0](release-notes-v0.8.0.md)。

构建与浏览器行为验收入口见 [README](../README.md#development)。

上一版发布说明见 [chapbook v0.7.0](release-notes-v0.7.0.md)。
