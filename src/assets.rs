//! 内嵌静态资源 (Materialize v2.3.3, materializecss/materialize 社区维护分支;
//! KaTeX v0.16.7, 与 katex crate 内嵌的 JS 版本一致, 见 THIRD_PARTY_NOTICES).

pub const MARK: &str = include_str!("../docs/brand/Chapbook-Mark.svg");
pub const MARK_DARK: &str = include_str!("../docs/brand/Chapbook-Mark-on-dark.svg");
pub const FAVICON: &str = include_str!("../docs/brand/favicon.svg");
pub const FAVICON_PNG: &[u8] = include_bytes!("../docs/brand/favicon-32.png");

pub const MATERIALIZE_CSS: &str = include_str!("../assets/materialize.min.css");
pub const MATERIALIZE_JS: &str = include_str!("../assets/materialize.min.js");
pub const THEME_CSS: &str = include_str!("../assets/chapbook-theme.css");

/// KaTeX 样式表: 自官方 dist 裁剪 (仅保留 woff2 字体引用, 见 THIRD_PARTY_NOTICES),
/// 配套 woff2 字体走二进制内嵌 (KATEX_FONTS).
pub const KATEX_CSS: &str = include_str!("../assets/katex/katex.min.css");

/// KaTeX 字体 (woff2): 每个条目是 (文件名, 内容), 由 routes 按名服务.
pub const KATEX_FONTS: &[(&str, &[u8])] = &[
    (
        "KaTeX_AMS-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_AMS-Regular.woff2"),
    ),
    (
        "KaTeX_Caligraphic-Bold.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Caligraphic-Bold.woff2"),
    ),
    (
        "KaTeX_Caligraphic-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Caligraphic-Regular.woff2"),
    ),
    (
        "KaTeX_Fraktur-Bold.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Fraktur-Bold.woff2"),
    ),
    (
        "KaTeX_Fraktur-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Fraktur-Regular.woff2"),
    ),
    (
        "KaTeX_Main-Bold.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Main-Bold.woff2"),
    ),
    (
        "KaTeX_Main-BoldItalic.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Main-BoldItalic.woff2"),
    ),
    (
        "KaTeX_Main-Italic.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Main-Italic.woff2"),
    ),
    (
        "KaTeX_Main-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Main-Regular.woff2"),
    ),
    (
        "KaTeX_Math-BoldItalic.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Math-BoldItalic.woff2"),
    ),
    (
        "KaTeX_Math-Italic.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Math-Italic.woff2"),
    ),
    (
        "KaTeX_SansSerif-Bold.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_SansSerif-Bold.woff2"),
    ),
    (
        "KaTeX_SansSerif-Italic.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_SansSerif-Italic.woff2"),
    ),
    (
        "KaTeX_SansSerif-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_SansSerif-Regular.woff2"),
    ),
    (
        "KaTeX_Script-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Script-Regular.woff2"),
    ),
    (
        "KaTeX_Size1-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Size1-Regular.woff2"),
    ),
    (
        "KaTeX_Size2-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Size2-Regular.woff2"),
    ),
    (
        "KaTeX_Size3-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Size3-Regular.woff2"),
    ),
    (
        "KaTeX_Size4-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Size4-Regular.woff2"),
    ),
    (
        "KaTeX_Typewriter-Regular.woff2",
        include_bytes!("../assets/katex/fonts/KaTeX_Typewriter-Regular.woff2"),
    ),
];

/// Mermaid 图表库 (v11.17.2, 官方 dist 的 IIFE 单文件自包含构建, MIT,
/// 见 THIRD_PARTY_NOTICES): 浏览器端把 `<pre class="mermaid">` 渲染为 SVG;
/// 由 chapbook-browser.js 按需懒加载, 仅页面含 mermaid 代码块时才请求.
pub const MERMAID_JS: &[u8] = include_bytes!("../assets/mermaid.min.js");

/// 浏览器渐进增强 JS (目录页/搜索页): 编译期内嵌, 由共享页面 head 引用.
pub const BROWSER_JS: &str = concat!(
    "(() => { 'use strict';\n",
    include_str!("../assets/chapbook-paper.js"),
    include_str!("../assets/chapbook-desk.js"),
    include_str!("../assets/chapbook-browser.js"),
    "})();"
);

#[cfg(test)]
mod tests {
    use super::*;

    /// 可执行行为矩阵: 在 QuickJS 中运行真实的 canonicalTransportKey, 覆盖
    /// 非规范 %HH / 大小写混合 / 字面 Unicode / 服务端保留 ASCII /
    /// 字面 + % 与反斜杠 / 编码斜杠拒绝 / dot segment 拒绝 / 非法 % /
    /// 多段路径与段内 %HH 保留 / 前导·尾随·空段拒绝 / 非法 %HH hex 拒绝 /
    /// 空串 root / 孤立代理项拒绝 / 合法 emoji 与 U+FFFD 的 UTF-8 大写百分号编码。
    /// 与 Node 矩阵同构 (quick-js 核心无 TextEncoder, 测试内供 WHATWG 同语义
    /// 单标量 UTF-8 polyfill; BROWSER_JS 本身仅把 encode 结果逐字节 percent 化)。
    #[test]
    fn browser_js_canonical_transport_key_matrix() {
        let ctx = quick_js::Context::new().expect("quick-js context");
        // CommonJS 钩子 shim: 与 Node 的 module.exports 语义一致 (浏览器无 module).
        ctx.eval("globalThis.module = { exports: {} };")
            .expect("CommonJS module shim");
        // QuickJS 核心无 TextEncoder (WHATWG encode 语义: 孤立代理项替换为 U+FFFD,
        // 单标量 UTF-8); BROWSER_JS 仅逐字节 percent 化 encode 结果, 由测试供 polyfill.
        ctx.eval(
            r#"
            globalThis.TextEncoder = function TextEncoder() {
              this.encode = function (str) {
                var bytes = [];
                for (var i = 0; i < str.length;) {
                  var cp = str.codePointAt(i);
                  if (cp >= 0xD800 && cp < 0xE000) cp = 0xFFFD;
                  if (cp < 0x80) {
                    bytes.push(cp);
                  } else if (cp < 0x800) {
                    bytes.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
                  } else if (cp < 0x10000) {
                    bytes.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
                  } else {
                    bytes.push(
                      0xF0 | (cp >> 18),
                      0x80 | ((cp >> 12) & 0x3F),
                      0x80 | ((cp >> 6) & 0x3F),
                      0x80 | (cp & 0x3F)
                    );
                  }
                  i += cp > 0xFFFF ? 2 : 1;
                }
                return bytes;
              };
            };
            "#,
        )
        .expect("test harness setup");
        ctx.eval(BROWSER_JS).expect("eval BROWSER_JS");
        let cases: &[(&str, Option<&str>)] = &[
            ("", Some("")),
            ("%41GENTS.md", Some("AGENTS.md")),
            ("%2b.txt", Some("%2B.txt")),
            ("中.md", Some("%E4%B8%AD.md")),
            ("%E4%b8%AD.md", Some("%E4%B8%AD.md")),
            ("!%24()*", Some("!$()*")),
            ("~!$()*", Some("~!$()*")),
            ("a+b.md", Some("a%2Bb.md")),
            ("a%25b.md", Some("a%25b.md")),
            ("a\\b.md", Some("a%5Cb.md")),
            ("a%5cb.md", Some("a%5Cb.md")),
            ("a/b%20c.md", Some("a/b%20c.md")),
            ("a%2Fb.md", None),
            ("/a", None),
            ("a/", None),
            ("a//b", None),
            (".", None),
            ("%2e", None),
            ("..", None),
            ("%2e%2e", None),
            (".%2e", None),
            ("%2e.", None),
            ("bad%", None),
            ("%GG", None),
            ("%2x", None),
            ("😀.md", Some("%F0%9F%98%80.md")),
            ("\u{FFFD}.md", Some("%EF%BF%BD.md")),
        ];
        for (input, expected) in cases {
            let literal = serde_json::to_string(input).expect("json string literal");
            let got = ctx
                .eval(&format!("module.exports.canonicalTransportKey({literal})"))
                .expect("canonicalTransportKey");
            match expected {
                Some(exp) => assert_eq!(
                    got.as_str(),
                    Some(*exp),
                    "input {input:?}: expected {exp:?}, got {got:?}"
                ),
                None => assert!(
                    matches!(got, quick_js::JsValue::Null),
                    "input {input:?}: expected null, got {got:?}"
                ),
            }
        }
        // 孤立代理项无法在 Rust str 中表示 (非合法标量); 以 JS 转义字面量构造输入,
        // 必须不抛异常并返回 null.
        for literal in ["'\\uD800'", "'\\uDC00'"] {
            let js = format!("module.exports.canonicalTransportKey({literal})");
            let got = ctx.eval(&js).expect("canonicalTransportKey must not throw");
            assert!(
                matches!(got, quick_js::JsValue::Null),
                "lone surrogate {literal}: expected null, got {got:?}"
            );
        }
    }

    /// 任务 3 质量收尾: 拖拽手势所有权纯函数在 QuickJS 中真实执行. 行为矩阵:
    /// 无在途手势时主指针左键可开始 (isPrimary 省略视同主指针); 右键/中键/
    /// 副指针 (isPrimary=false)/已有 owner 一律拒绝; move/end 只认持有手势的
    /// pointerId (owner 匹配 true, 其他 pointerId 或无 owner false).
    #[test]
    fn browser_js_desk_resize_pointer_ownership_matrix() {
        let ctx = quick_js::Context::new().expect("quick-js context");
        // CommonJS 钩子 shim: 与 Node 的 module.exports 语义一致 (浏览器无 module).
        ctx.eval("globalThis.module = { exports: {} };")
            .expect("CommonJS module shim");
        ctx.eval(BROWSER_JS).expect("eval BROWSER_JS");
        // 期望 true: 主指针左键且无 owner 可开始; owner 的 move/end 通行.
        for expr in [
            "canStartDeskResize({button:0,isPrimary:true}, null)",
            "canStartDeskResize({button:0}, null)",
            "ownsDeskResize({pointerId:7}, 7)",
        ] {
            let js = format!("module.exports.{expr}");
            let got = ctx.eval(&js).expect("ownership helper must not throw");
            assert!(
                matches!(got, quick_js::JsValue::Bool(true)),
                "{expr}: expected true, got {got:?}"
            );
        }
        // 期望 false: 右键/中键/副指针/已有 owner 不可开始; 非 owner 指针或
        // 无 owner 的 move/end 不可通行.
        for expr in [
            "canStartDeskResize({button:2,isPrimary:true}, null)",
            "canStartDeskResize({button:1,isPrimary:true}, null)",
            "canStartDeskResize({button:0,isPrimary:false}, null)",
            "canStartDeskResize({button:0,isPrimary:true}, 7)",
            "canStartDeskResize({button:2,isPrimary:true}, 7)",
            "ownsDeskResize({pointerId:7}, null)",
            "ownsDeskResize({pointerId:8}, 7)",
            "ownsDeskResize({pointerId:7}, 8)",
        ] {
            let js = format!("module.exports.{expr}");
            let got = ctx.eval(&js).expect("ownership helper must not throw");
            assert!(
                matches!(got, quick_js::JsValue::Bool(false)),
                "{expr}: expected false, got {got:?}"
            );
        }
    }

    /// 可执行行为矩阵: PDF 只在「条目 kind=file + 编码路径后缀 .pdf」时走原生
    /// 新 tab 语义 (folder.pdf 目录与后缀不匹配不误判); decode 仍恰一次, 钩子经
    /// CommonJS 暴露 (原生打开与面板流程的浏览器证据见 pdf 验收脚本).
    #[test]
    fn browser_js_is_pdf_file_matrix() {
        let ctx = quick_js::Context::new().expect("quick-js context");
        ctx.eval("globalThis.module = { exports: {} };")
            .expect("CommonJS module shim");
        ctx.eval(BROWSER_JS).expect("eval BROWSER_JS");
        for (path, kind, expected) in [
            ("doc.pdf", "file", true),
            ("a/b/doc.pdf", "file", true),
            ("DOC.PDF", "file", true),
            ("folder.pdf", "dir", false),
            ("doc.pdf", "dir", false),
            ("doc.md", "file", false),
            ("doc.pdfx", "file", false),
            ("", "file", false),
        ] {
            let expr = format!(
                "module.exports.isPdfFile({}, {})",
                serde_json::to_string(path).unwrap(),
                serde_json::to_string(kind).unwrap()
            );
            let got = ctx.eval(&expr).expect("isPdfFile must not throw");
            assert!(
                matches!(got, quick_js::JsValue::Bool(b) if b == expected),
                "{expr}: expected {expected}"
            );
        }
        // 无新增 decode 出口 (native-open 独占唯一一次)
        assert_eq!(BROWSER_JS.matches("decodeURIComponent(").count(), 1);
        assert!(BROWSER_JS.contains("isPdfFile: isPdfFile"));
    }

    /// 可执行行为矩阵: HTML 源码切换只在 kind=file 且后缀 .html/.htm
    /// (大小写不敏感) 时启用; 目录名 folder.html、.xhtml、.htmlx 都不命中.
    #[test]
    fn browser_js_is_html_file_matrix() {
        let ctx = quick_js::Context::new().expect("quick-js context");
        ctx.eval("globalThis.module = { exports: {} };")
            .expect("CommonJS module shim");
        ctx.eval(BROWSER_JS).expect("eval BROWSER_JS");
        for (path, kind, expected) in [
            ("doc.html", "file", true),
            ("a/b/DOC.HTML", "file", true),
            ("doc.htm", "file", true),
            ("DOC.HTM", "file", true),
            ("folder.html", "dir", false),
            ("doc.html", "dir", false),
            ("doc.xhtml", "file", false),
            ("doc.htmlx", "file", false),
            ("doc.md", "file", false),
            ("", "file", false),
        ] {
            let expr = format!(
                "module.exports.isHtmlFile({}, {})",
                serde_json::to_string(path).unwrap(),
                serde_json::to_string(kind).unwrap()
            );
            let got = ctx.eval(&expr).expect("isHtmlFile must not throw");
            assert!(
                matches!(got, quick_js::JsValue::Bool(b) if b == expected),
                "{expr}: expected {expected}"
            );
        }
    }

    /// 可执行行为矩阵: 新版浏览状态纯 seam (QuickJS 真实执行真实导出) —
    /// 视图循环 (nextBrowseView)、
    /// 隐藏焦点回退 (nearestVisibleIndex)、父编码路径 (parentEncodedPath)、
    /// query 精确语法 (isValidSort/isValidHidden) 与 managed 快照 (isValidSnapshot).
    #[test]
    fn browser_js_browse_state_pure_seams_matrix() {
        fn eval_str(ctx: &quick_js::Context, expr: &str) -> Option<String> {
            let got = ctx.eval(expr).expect("pure seam must not throw");
            got.as_str().map(str::to_string)
        }
        fn eval_int(ctx: &quick_js::Context, expr: &str) -> Option<i32> {
            match ctx.eval(expr).expect("pure seam must not throw") {
                quick_js::JsValue::Int(n) => Some(n),
                _ => None,
            }
        }
        fn eval_bool(ctx: &quick_js::Context, expr: &str) -> bool {
            matches!(
                ctx.eval(expr).expect("pure seam must not throw"),
                quick_js::JsValue::Bool(true)
            )
        }

        let ctx = quick_js::Context::new().expect("quick-js context");
        ctx.eval("globalThis.module = { exports: {} };")
            .expect("CommonJS module shim");
        ctx.eval(BROWSER_JS).expect("eval BROWSER_JS");

        for (from, to) in [("list", "grid"), ("grid", "list")] {
            let expr = format!("module.exports.nextBrowseView('{from}')");
            assert_eq!(eval_str(&ctx, &expr), Some(to.to_string()), "{expr}");
        }

        // nearestVisibleIndex: 含起点向前扫描, 再向后; 空/全不可见 -> -1; 越界钳制 (Q17)
        for (visible, from_index, expected) in [
            ("[true,false,true]", 1, 2),
            ("[true,false,false]", 1, 0),
            ("[false,false,true]", 0, 2),
            ("[true,false]", 1, 0),
            ("[false]", 0, -1),
            ("[]", 0, -1),
            ("[true]", 5, 0),
            ("[true,false,true]", -5, 0),
        ] {
            let expr = format!("module.exports.nearestVisibleIndex({visible}, {from_index})");
            assert_eq!(eval_int(&ctx, &expr), Some(expected), "{expr}");
        }

        // parentEncodedPath: 单段 -> 根 '', 根/非法 -> null (校验与 transport 相同)
        for (input, expected) in [
            ("a/b/c", Some("a/b")),
            ("a", Some("")),
            ("", None),
            ("/a", None),
            ("a/", None),
            ("a//b", None),
            ("a/%2e", None),
            ("bad%", None),
        ] {
            let expr = format!(
                "module.exports.parentEncodedPath({})",
                serde_json::to_string(input).unwrap()
            );
            assert_eq!(
                eval_str(&ctx, &expr),
                expected.map(str::to_string),
                "{expr}"
            );
        }

        // isValidSort: 六键 x 两方向精确语法; 大小写/结构/normalize 不合法
        for column in [
            "Name",
            "Type",
            "Size",
            "LastModified",
            "LastAccess",
            "Creation",
        ] {
            for order in ["Asc", "Desc"] {
                let value = format!("{column}:{order}");
                let expr = format!(
                    "module.exports.isValidSort({})",
                    serde_json::to_string(&value).unwrap()
                );
                assert!(eval_bool(&ctx, &expr), "must accept {value}");
            }
        }
        for invalid in [
            "name:Asc",
            "Name:asc",
            "NAME:ASC",
            "Name",
            "Name:",
            "Name:Asc:Desc",
            "Name:Invalid",
            "",
            " Size:Asc",
            "Name:Asc ",
            "Name:Asc\n",
        ] {
            let expr = format!(
                "module.exports.isValidSort({})",
                serde_json::to_string(invalid).unwrap()
            );
            assert!(!eval_bool(&ctx, &expr), "must reject {invalid:?}");
        }

        // isValidHidden: 仅 '0' | '1'
        for valid in ["0", "1"] {
            let expr = format!("module.exports.isValidHidden('{valid}')");
            assert!(eval_bool(&ctx, &expr), "must accept {valid:?}");
        }
        for invalid in ["", "2", "01", "00", "true", "false", "0 ", " 1", "0\0"] {
            let expr = format!(
                "module.exports.isValidHidden({})",
                serde_json::to_string(invalid).unwrap()
            );
            assert!(!eval_bool(&ctx, &expr), "must reject {invalid:?}");
        }

        // isValidSnapshot: managed 历史快照形状 (版本/表面/视图/规则/身份/可空性)
        for snap in [
            "{v:1,surface:'directory',view:'desk',path:'a',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'a/f.md',openedKind:'reading',selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'tree',path:'a/b',q:null,hash:'#x',sort:'Size:Desc',hidden:1,opened:'a/b/f.txt',openedKind:'reading',selected:'a/b'}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'.hidden.pdf',openedKind:'directory',selected:null}",
            "{v:1,surface:'search',view:'grid',path:'',q:'hi',hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'#h',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:'a.md'}",
            "{v:1,surface:'reading',view:'tree',path:'a.md',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',scroll:120,anchor:{p:[2,0],d:12.5},sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',scroll:null,anchor:null,sort:'Name:Asc',hidden:0,opened:'a.md',openedKind:'reading',selected:null}",
        ] {
            let expr = format!("module.exports.isValidSnapshot({snap})");
            assert!(eval_bool(&ctx, &expr), "must accept {snap}");
        }
        for snap in [
            "null",
            "42",
            "'x'",
            "{}",
            "{v:1,surface:'directory',view:'desk',path:'a',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'a/f.md',openedKind:'directory',selected:null}",
            "{v:1,surface:'directory',view:'desk',path:'a',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'a',openedKind:'reading',selected:null}",
            "{v:1,surface:'directory',view:'desk',path:'a',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'a%2Ff.md',openedKind:'reading',selected:null}",
            "{v:1,surface:'directory',view:'desk',path:'a',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'a/f.md',openedKind:'reading',selected:'a%2Ff.md'}",
            "{v:1,surface:'directory',view:'desk',path:'a',q:null,hash:'',sort:'Name:Asc',hidden:'1',opened:'a/f.md',openedKind:'reading',selected:null}",
            "{v:2,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:'1',surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'browse',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:'list',path:'a.md',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:null,path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:'x',hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'search',view:'grid',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'search',view:'grid',path:'a',q:'hi',hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:'true',opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:2,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'/a',openedKind:'reading',selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,openedKind:null,selected:null}",
            "{v:1,surface:'search',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:null,openedKind:'reading',selected:null}",
            "{v:1,surface:'directory',view:'list',path:'',q:null,hash:'',sort:'Name:Asc',hidden:0,opened:'a.md',openedKind:'file',selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:'x',sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:[],sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:{p:[],d:1},sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:{p:[1.5],d:1},sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:{p:[0],d:-1},sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:{p:[0],d:1,x:1},sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
            "{v:1,surface:'reading',view:null,path:'a.md',q:null,hash:'',anchor:{p:'x',d:1},sort:'Name:Asc',hidden:0,opened:null,openedKind:null,selected:null}",
        ] {
            let expr = format!("module.exports.isValidSnapshot({snap})");
            assert!(!eval_bool(&ctx, &expr), "must reject {snap}");
        }
    }
}
