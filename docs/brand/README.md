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

- 应用图标：[SVG](Chapbook-App.svg) · [1024 × 1024 PNG](Chapbook-App.png)。
- 标签页图标：[SVG](favicon.svg) · [多尺寸 ICO](favicon.ico) · PNG（[16](favicon-16.png)、[32](favicon-32.png)、[48](favicon-48.png) 像素）。

## 应用建议

1. **浏览器标签页**。先用小尺寸图标，便于在多个标签页里找回书桌或文章。在 [页面模板](../../src/render.rs) 的 `page_shell` 和 `doc_page` 中共用图标声明。沿用[内嵌资源](../../src/assets.rs)和[静态路由](../../src/routes.rs)，显式指向 `/__/static/` 下的图标，给用户目录里的 `/favicon.ico` 留出原路径。
2. **统一顶栏**。在 `topbar` 中用独立图形替换 `.cb-brand-mark` 的两条斜线，保留 `.cb-brand-name` 文字和首页链接。书桌、列表视图、网格视图与搜索页共用这一处。按[现有样式](../../assets/chapbook-theme.css)，屏宽不超过 370 px 时仍只显示品牌文字。独立阅读页保留文件名和阅读操作，正文不放标志。
3. **项目介绍**。仓库首页和发布说明适合用横版。若在根 README 中嵌图，需同时考虑[发行包](../../.github/workflows/release.yml)里的离线副本：目前发布流程带上 README，但不带本目录。
4. **Windows 图形启动器**。以应用图标为母稿制作多尺寸 ICO，分别检查资源管理器中的程序图标和[状态窗口](../../src/launcher/gui.rs)的图标。后者目前使用系统默认的 `IDI_APPLICATION`。
