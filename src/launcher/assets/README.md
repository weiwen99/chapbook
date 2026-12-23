# 启动器内嵌位图

这些 PNG 在构建前由仓库的矢量源栅格化，编译时通过 `include_bytes!` 嵌入
`chapbook-launcher`，运行时不再读取外部文件。

| 文件 | 尺寸 | 来源 |
| --- | --- | --- |
| `logo-light.png` / `logo-dark.png` | 720 × 128（显示 216 × 38.4 pt） | `docs/brand/Chapbook-Logo.svg` / `Chapbook-Logo-on-dark.svg` |
| `lake-light.png` / `lake-dark.png` | 1110 × 660（显示 356 × 211.7 pt） | 交互稿「扉页」的山水书页路径，明暗各一套配色 |
| `icon.png` | 256 × 256 | `docs/brand/Chapbook-App.png` 缩小副本；Linux / Windows 窗口图标 |
| `icons/*.png` | 96 × 96 | 交互稿中的线性图标路径，白色描边蒙版，绘制时用 `tint` 着色 |

重新生成时保持文件名与尺寸不变；交互稿和设计记录见仓库外的工作区材料，
颜色与布局常量在 `src/launcher/ui.rs` 的 `Theme` 与各页函数中。
