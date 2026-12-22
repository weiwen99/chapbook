# Third-Party Notices

本文件列出 chapbook 分发物（二进制 / 源码）中包含或静态链接的第三方组件及其许可证。
chapbook 本身采用 Apache License 2.0（见 [LICENSE](./LICENSE)）。

## 内嵌前端资源（随二进制分发，必须保留 MIT 版权声明）

### Materialize v2.3.3（社区维护分支）

`assets/materialize.min.css` 与 `assets/materialize.min.js` 来自
[materializecss/materialize](https://github.com/materializecss/materialize)（v2.3.3，MIT）。

> The MIT License (MIT)
>
> Copyright (c) 2014-2026 Materialize
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

### KaTeX v0.16.7（数学排版）

`assets/katex/katex.min.css` 与 `assets/katex/fonts/*.woff2` 来自
[KaTeX/KaTeX](https://github.com/KaTeX/KaTeX)（v0.16.7，MIT），与 `katex` crate
内嵌的 `katex.min.js` 版本一致（该 JS 由 crate 自带，不直接分发）。

`katex.min.css` 是官方 dist 的**裁剪版**：仅保留 woff2 字体的 `@font-face` 引用
（woff/ttf 引用已移除，现代浏览器均支持 woff2），升级 KaTeX 时需同步替换
`assets/katex/katex.min.css`、`assets/katex/fonts/` 与 Cargo.toml 中 `katex` crate
版本，并保持三者版本一致（见 AGENTS.md 依赖表）。

> The MIT License (MIT)
>
> Copyright (c) 2013-2023 Khan Academy
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### Mermaid v11.17.2（图表渲染）

`assets/mermaid.min.js` 来自 [mermaid-js/mermaid](https://github.com/mermaid-js/mermaid)
（v11.17.2，MIT）官方 dist 的 IIFE 单文件自包含构建（零动态 import、零运行时网络请求）。
md fence ```` ```mermaid ```` 与 org `#+begin_src mermaid` 代码块由服务端输出为
`<pre class="mermaid">` 容器，`chapbook-browser.js` 在页面含 mermaid 块时懒加载本文件，
在浏览器端渲染为 SVG（`securityLevel: 'strict'`）。升级时替换
`assets/mermaid.min.js`，并在浏览器验收中确认实际生成 SVG。`.gitattributes` 固定压缩 JavaScript
的检出字节，不进行 LF/CRLF 转换；资产完整性由版本控制的原始文件维护，不以运行时字节长度判定版本。

> The MIT License (MIT)
>
> Copyright (c) 2014 - 2022 Knut Sveidqvist
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## 内嵌语法定义（随二进制分发）

`assets/syntaxes/` 下的 14 个 TextMate 语法文件用于补充 syntect 默认集缺失的常见语言
（TypeScript、TOML、Kotlin、Swift、Dockerfile、GraphQL、Dart、Elixir、CMake、Protobuf、
Zig、INI、Nix、Svelte）：

- `TOML.sublime-syntax` 来自 [sublimehq/Packages](https://github.com/sublimehq/Packages)（MIT）。
- 其余 13 个来自 [sharkdp/bat](https://github.com/sharkdp/bat) 的 `assets/syntaxes/02_Extra/`
  （bat 项目为 MIT；各语法文件源自其各自上游仓库，许可证以各上游为准，多为 MIT 或
  BSD-3-Clause —— 主要上游包括 Microsoft/TypeScript-Sublime-Plugin（TypeScript，MIT）、
  dart-lang（Dart）等）。

## 静态链接的渲染相关依赖

以下 crate 以静态链接方式编译进二进制（许可证以 crates.io 发布元数据为准）：

| crate | 许可证 | 用途 |
|---|---|---|
| [orgize](https://github.com/PoiScript/orgize) | MIT | .org 文档渲染 |
| [comrak](https://github.com/kivikakk/comrak) | BSD-2-Clause | .md 文档渲染 |
| [syntect](https://github.com/trishume/syntect) | MIT | 代码语法高亮（内嵌语法集） |
| [anydoc 0.1.8](https://github.com/firecrawl/anydoc) | MIT | Office/CSV 转换、EPUB 解析与公共文档模型 |
| [roxmltree 0.21.2](https://github.com/RazrFalcon/roxmltree) | MIT OR Apache-2.0 | 有界 FB2/SVG XML DOM |
| [quick-xml 0.41.0](https://github.com/tafia/quick-xml) | MIT | XML prolog 安全预检 |
| [encoding_rs 0.8.35](https://github.com/hsivonen/encoding_rs) | (Apache-2.0 OR MIT) AND BSD-3-Clause | FB2 声明编码解码 |
| [base64 0.22.1](https://github.com/marshallpierce/rust-base64) | MIT OR Apache-2.0 | 书籍内嵌图片编解码 |
| [zip 8.6.0](https://github.com/zip-rs/zip2) | MIT | CBZ 索引、Stored/Deflated 页读取与 CRC 校验 |
| [katex](https://github.com/xu-cheng/katex-rs) | MIT OR Apache-2.0 | LaTeX 数学渲染（内嵌官方 KaTeX 0.16.7 JS，经 QuickJS 执行） |
| [quick-js](https://github.com/theduke/quickjs-rs)（**vendor/ 本地副本**，含 QuickJS C 源码） | MIT | katex crate 的 JS 引擎（构建期经 cc 编译，静态链接）。本地仅一处改动：`src/bindings.rs` 中 `JS_SetMaxStackSize` 由 256KB 提到 8MB，见 AGENTS.md |
| [maud](https://github.com/lambda-fairy/maud) | MIT OR Apache-2.0 | HTML 模板 |
| [axum](https://github.com/tokio-rs/axum) / [tokio](https://github.com/tokio-rs/tokio) | MIT | HTTP 服务运行时 |

可选图形启动器通过 `launcher` 特性额外静态链接以下 crate（默认 CLI 构建不包含）：

| crate | 许可证 | 用途 |
|---|---|---|
| [eframe / egui 0.38.1](https://github.com/emilk/egui)（含 egui_glow、egui-winit） | MIT OR Apache-2.0 | 跨平台窗口与自绘界面 |
| [glow 0.17](https://github.com/grovesNL/glow) / [glutin 0.32](https://github.com/rust-windowing/glutin) | MIT OR Apache-2.0 OR Zlib / Apache-2.0 | OpenGL 加载 |
| [winit 0.30](https://github.com/rust-windowing/winit) | Apache-2.0 | 窗口、输入与剪贴板 |
| [rfd 0.17](https://github.com/PolyMeilex/rfd) | MIT | 原生文件夹选择框（Linux 使用 xdg-desktop-portal） |
| [fontique 0.13](https://github.com/linebender/parley) | Apache-2.0 OR MIT | 按字重读取系统字体 |
| [if-addrs 0.16](https://github.com/ExodusMovement/if-addrs) | MIT OR BSD-3-Clause | 局域网 IPv4 地址枚举 |
| [png 0.18](https://github.com/image-rs/image-png) | MIT OR Apache-2.0 | 内嵌位图解码 |
| [windows-sys 0.61](https://github.com/microsoft/windows-rs) / [dunce 1](https://github.com/kornelski/dunce)（仅 Windows） | MIT OR Apache-2.0 | 系统默认应用打开与 COM 接口 |

其余传递依赖（clap、chrono、tower-http、percent-encoding 等）的完整清单与许可证见
[crates.io](https://crates.io) 各 crate 页面；`Cargo.lock` 记录了精确版本。

## 说明

- `assets/chapbook-theme.css` 与 `assets/chapbook-doc.css` 为 chapbook 自有作品（Apache-2.0）；
  其中的颜色取值参照 GitHub 主题（颜色本身不受版权保护）。
- 若以源码形式再分发，请保留本文件与 [LICENSE](./LICENSE)。
