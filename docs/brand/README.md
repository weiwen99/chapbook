# Chapbook 标志

`chapbook .` 把当前目录摊成一本小册子。左页留出的 `>` 是终端提示符，右页正要翻起。书脊上方的朱红圆点来自命令里的 `.`，也呼应短片《从一行命令到一本小册子》里湖面上的太阳。

![Chapbook 横版标志、深底配色、应用图标和单色图形](Chapbook-Preview.png)

[查看矢量效果图](Chapbook-Preview.svg)

## 选用文件

横版带有 Chapbook 字标，独立图形适合旁边已有项目名的地方。SVG 中的字形都是路径，无需安装字体。明暗两套文件按背景选用。

| 用途 | 浅色背景 | 深色背景 |
| --- | --- | --- |
| 横版 | [SVG](Chapbook-Logo.svg) · [PNG](Chapbook-Logo.png) | [SVG](Chapbook-Logo-on-dark.svg) · [PNG](Chapbook-Logo-on-dark.png) |
| 独立图形 | [SVG](Chapbook-Mark.svg) · [PNG](Chapbook-Mark.png) | [SVG](Chapbook-Mark-on-dark.svg) · [PNG](Chapbook-Mark-on-dark.png) |
| 单色横版 | [黑](Chapbook-Logo-black.svg) | [白](Chapbook-Logo-white.svg) |
| 单色图形 | [墨绿](Chapbook-Mark-ink.svg) · [黑](Chapbook-Mark-black.svg) | [白](Chapbook-Mark-white.svg) |

- 应用图标：[SVG](Chapbook-App.svg) · [1024 × 1024 PNG](Chapbook-App.png) · [Icon Composer 源](AppIcon.icon)（打包时 `actool` 编译出 macOS 26 及以后使用的 `Assets.car`；旧版 macOS 的 `AppIcon.icns` 仍由 PNG 生成）。
- 标签页图标：[SVG](favicon.svg) · [多尺寸 ICO](favicon.ico) · PNG（[16](favicon-16.png)、[32](favicon-32.png)、[48](favicon-48.png) 像素）。

## 界面用法

- 书桌、列表视图、网格视图和搜索页的统一顶栏使用独立图形，旁边的 Chapbook 文字保留首页链接。[主题样式](../../assets/chapbook-theme.css)按系统明暗切换图形，屏宽不超过 370 px 时仅保留品牌文字。
- [浏览页与独立阅读页](../../src/render.rs)通过 `/__/static/brand/` 引用标签页图标。独立阅读页的正文不放标志。网页图形由[程序内嵌](../../src/assets.rs)，[静态路由](../../src/routes.rs)只提供选定的四个文件。
- [仓库首页](../../README.md)使用横版标志。[发行包](../../.github/workflows/release.yml)里的 README 使用文字标题，离线查看时无需配图。
- 图形启动器在 Linux / Windows 使用应用图标 PNG 作为窗口图标；macOS 不设置运行时图标，直接使用应用包的 Icon Composer 图标。Windows EXE 使用[应用图标 ICO](Chapbook-App.ico)，由应用图标 SVG 输出 16、24、32、48、64、128 和 256 像素七档。[构建脚本](../../build.rs)只为启动器链接图标资源。启动器「扉页」界面的横版标志与山水由 SVG 栅格化为位图并内嵌，见 [`src/launcher/assets/README.md`](../../src/launcher/assets/README.md)。
- 图形启动器「扉页」首页的浅色界面截图见 [Chapbook-Launcher.png](Chapbook-Launcher.png)。
