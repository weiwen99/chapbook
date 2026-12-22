# Chapbook v0.9.0 — 翻开之前，先看一眼扉页

![Chapbook 启动器「扉页」首页](https://raw.githubusercontent.com/weiwen99/chapbook/v0.9.0/docs/brand/Chapbook-Launcher.png)

`chapbook .` 照旧在终端里把当前目录摊成一本小册子。现在 macOS、Linux 和 Windows 都多了一个可选的图形启动器：先选好一个文件夹，再让浏览器翻开它。

## 一个窗口，三页来回

图形启动器 `chapbook-launcher` 共用一套自绘界面，窗口宽 672 pt，明暗随系统切换：

- **首页**用横版标志和湖面山水作「扉页」。点「选择文件夹…」或把文件夹拖进窗口就开始服务；最近打开留在这里，超过三条可滚动。
- **运行页**显示正在提供的文件夹、访问范围、地址与「复制地址」，可以重新在浏览器中打开或停止服务。
- **设置**只有访问范围、端口和启动后是否打开浏览器。端口默认自动；固定端口被占用时，可以这一次临时改用自动端口，原设置不变。
- **提示页**负责局域网确认、端口占用、启动失败和已移动/无权限的目录；每页只留一个主操作。

## 访问范围与生命周期

- 默认只监听 `127.0.0.1`。切到「局域网」后，每次启动前都会先确认无密码访问警告；地址栏显示这台电脑在局域网中的 IPv4 地址，找不到时回退本机地址。
- 启动器内嵌与服务端相同的 Router，和 CLI 各自独立；不需要另一个二进制、源码或外部运行工具。
- 关闭启动器窗口或点「停止服务」会优雅关闭内嵌 HTTP 服务，最多等待 2 秒。仅关闭浏览器不会停止服务。
- 设置保存在平台标准配置目录的 `Chapbook/config.json`，包含访问范围、固定端口、自动打开浏览器和最多 8 条最近目录；文件缺失或损坏时回退默认值。
- macOS 保留系统红黄绿按钮并让内容铺到透明标题栏下；Linux 和 Windows 使用原生窗口装饰。Linux 的文件夹选择框经 xdg-desktop-portal，界面在启动时按需加载 X11/Wayland 与 OpenGL，不需要 GTK 或 libfontconfig。

## 构建与安装

默认 `cargo build` 仍只构建命令行程序 `chapbook`。需要图形界面时加 `--features launcher`；v0.8.x 的 `windows-launcher` 特性名保留为别名：

```bash
cargo build --release --locked --features launcher --bin chapbook-launcher
```

## 下载与升级

| 平台 | 安装包 |
| --- | --- |
| Linux x86_64（musl） | `chapbook-x86_64-unknown-linux-musl.tar.gz` |
| macOS Apple Silicon | `chapbook-aarch64-apple-darwin.tar.gz` |
| Windows x86_64（GNU） | `chapbook-x86_64-pc-windows-gnu.zip` |

用对应的 `.sha256` 文件校验下载包。三个平台的压缩包现在同时包含 `chapbook` 和 `chapbook-launcher`。替换程序后运行 `chapbook --version` 可确认版本为 `chapbook 0.9.0`；重启原有服务并刷新已打开的页面即可。Windows 上的旧版状态窗口由新的「扉页」启动器取代。
