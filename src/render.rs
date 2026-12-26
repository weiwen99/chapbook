//! HTML 生成 (maud).
//!
//! - 目录/搜索完整页共用 [`page_shell`]: 同一套顶部工具区 ([`topbar`])、面包屑、
//!   预览面板与 native token meta; 独立阅读页由 [`doc_page`] 输出自己的
//!   [`reading_nav`] (位置/返回浏览/文件动作)，不含浏览工具区。
//! - 列表/网格/fragment 的全部导航链接与搜索表单统一保留有效显示规则
//!   (`sort=Column:Order&hidden=0|1`; 搜索页带 q), 实际离开搜索才移除 q.
//! - 非 UTF-8 名称一律 display-only (无 anchor / 无 action identity), 仅显示
//!   codec 转义文本; 规范 filesystem identity 只用 `data-native-path-encoded`.
//! - 阅读导航的 href/identity 一律取自 canonical encoded path (显示文本只经其
//!   逐段解码 + 显示 codec), 两者绝不互推; identity 缺失时 fail-closed.
//! - 工具区不含 inline handler: 视图图标组/隐藏项开关/排序入口在无 JS 时以
//!   真实链接或原生 details/summary 工作 (网格按真实能力渐进增强);
//!   阅读导航的书桌/复制入口在客户端就绪前保持 `hidden`, 不伪装可执行.

use std::borrow::Cow;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

use maud::{DOCTYPE, Markup, html};
use percent_encoding::percent_decode_str;

use crate::listing::{ListingOptions, SearchResult};
use crate::meta::{
    FileMeta, display_path_markup, display_path_text, display_segment, encode_relative_path,
    escape_os_name, format_time, percent_encode_segment,
};
use crate::sort::{SortBy, SortColumn, SortOrder};

/// 有效显示规则的 query 片段: `sort=Column:Order&hidden=0|1` (sort 在前, 精确大小写).
fn listing_query(options: ListingOptions) -> String {
    format!(
        "sort={}:{}&hidden={}",
        options.sort_by.column,
        options.sort_by.order,
        hidden_value(options)
    )
}

/// 排序 query 值 (`Column:Order`): 隐藏字段与 `data-cb-sort` 同一格式.
fn sort_value(options: ListingOptions) -> String {
    format!("{}:{}", options.sort_by.column, options.sort_by.order)
}

/// 布尔 → `1`/`0` (hidden query 与 `data-cb-hidden` 同一编码).
fn hidden_value(options: ListingOptions) -> &'static str {
    if options.show_hidden { "1" } else { "0" }
}

/// canonical 绝对路径链接 + 有效显示规则: root 为 `/`, 其余 `/{encoded}`.
fn path_href(encoded: &str, options: ListingOptions) -> String {
    if encoded.is_empty() {
        format!("/?{}", listing_query(options))
    } else {
        format!("/{encoded}?{}", listing_query(options))
    }
}

/// 当前路径不变的相对 query 链接: `?sort=…&hidden=…`, 搜索页带 q (`?q=…&…`).
/// 覆盖视图/隐藏项开关与完整页的列表入口 (离开搜索的条目链接不调用本函数).
fn browse_href(q: Option<&str>, options: ListingOptions) -> String {
    match q {
        Some(q) => format!(
            "?q={}&{}",
            percent_encode_segment(q),
            listing_query(options)
        ),
        None => format!("?{}", listing_query(options)),
    }
}

/// 排序入口/表头快捷入口的目标链接: 目标排序 + 保留有效 hidden (与 q).
fn sort_href(q: Option<&str>, options: ListingOptions, target: SortBy) -> String {
    let next = ListingOptions {
        sort_by: target,
        show_hidden: options.show_hidden,
    };
    match q {
        Some(q) => format!("?q={}&{}", percent_encode_segment(q), listing_query(next)),
        None => format!("?{}", listing_query(next)),
    }
}

/// 排序菜单的十二个 (列, 方向) 选项: 每个选项都是带 href 的真实链接
/// (无 JS 可导航, 保留 q/hidden), 不出现禁用分支.
struct SortChoice {
    /// `Column:Order` (data-cb-sort 与 query 值).
    value: String,
    href: String,
    label: String,
    active: bool,
}

fn sort_choices(q: Option<&str>, options: ListingOptions) -> Vec<SortChoice> {
    let mut choices = Vec::with_capacity(12);
    for column in SortColumn::ALL {
        for order in [SortOrder::Asc, SortOrder::Desc] {
            let target = SortBy { column, order };
            choices.push(SortChoice {
                value: format!("{column}:{order}"),
                href: sort_href(q, options, target),
                label: sort_option_label(column, order),
                active: target == options.sort_by,
            });
        }
    }
    choices
}

/// 排序菜单/摘要的列名 (query key 之外的显示文本).
fn sort_column_label(column: SortColumn) -> &'static str {
    match column {
        SortColumn::Name => "名称",
        SortColumn::Type => "类型",
        SortColumn::Size => "大小",
        SortColumn::LastModified => "修改时间",
        SortColumn::LastAccess => "访问时间",
        SortColumn::Creation => "创建时间",
    }
}

fn sort_order_arrow(order: SortOrder) -> &'static str {
    match order {
        SortOrder::Asc => "▲",
        SortOrder::Desc => "▼",
    }
}

fn sort_option_label(column: SortColumn, order: SortOrder) -> String {
    format!("{} {}", sort_column_label(column), sort_order_arrow(order))
}

fn sort_state_label(sort_by: SortBy) -> String {
    sort_option_label(sort_by.column, sort_by.order)
}

/// 新浏览壳使用的自包含 UI 图标 (24px 视框, 无外部资源).
fn ui_icon(glyph: &str, class: &str) -> Markup {
    html! {
        svg class=(class) viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
            focusable="false" fill="none" stroke="currentColor" stroke-width="1.7"
            stroke-linecap="round" stroke-linejoin="round" {
            path d=(glyph) {}
        }
    }
}

fn icon_dots(class: &str) -> Markup {
    html! {
        svg class=(class) viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
            focusable="false" fill="currentColor" stroke="none" {
            circle cx="5" cy="12" r="1.4" {}
            circle cx="12" cy="12" r="1.4" {}
            circle cx="19" cy="12" r="1.4" {}
        }
    }
}

const G_DESK: &str = "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M10 4v16M6 8h1m-1 4h1";
const G_LIST: &str = "M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11";
const G_GRID: &str = "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z";
const G_EYE: &str = "M2 12C6 2 18 2 22 12 18 22 6 22 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0";
const G_SEARCH: &str = "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM16 16l5 5";
const G_FILTER: &str = "M3 6h18M6 12h12m-9 6h6";
const G_REFRESH: &str = "M20 10a8 8 0 1 0-1 7m-4-7h5V5";
const G_UP: &str = "M12 20V4m-7 7 7-7 7 7";
const G_LEFT: &str = "M15 5l-7 7 7 7";
const G_CHEV: &str = "M6 9l6 6 6-6";
const G_FILE_FRAME: &str = "M4 2h10l6 6v14H4zM14 2v6h6";
const G_FOLDER: &str = "M2 7q0-1 1-1h6l2.5 3H21q1 0 1 1v9q0 1-1 1H3q-1 0-1-1zM2 11h20";
const G_TXT: &str = "M8 10h6m-6 4h8m-8 4h5";
const G_IMG: &str = "M5 18l5-5 3 3 2-2 4 4 M8 9h1";
const G_PDF: &str = "M7 17Q15 3 12 11T17 16Q11 14 7 17";
const G_CODE: &str = "M10 10l-3 3 3 3m4-6 3 3-3 3";
const G_TABLE: &str = "M4 11h16M4 16h16M10 11v10";
const G_OPEN: &str = "M13 4h7v7m0-7L10 14m0-9H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-5";
const G_DOWNLOAD: &str = "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5";
const G_PANEL: &str = "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M14 4v16M6 8h5M6 12h4";
const G_CLOCK: &str = "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2";
const G_CROSS: &str = "M12 2v5m0 10v5M2 12h5m10 0h5M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0";

fn u_icon_desk() -> Markup {
    ui_icon(G_DESK, "cb-ui-icon")
}
fn u_icon_list() -> Markup {
    ui_icon(G_LIST, "cb-ui-icon")
}
fn u_icon_grid() -> Markup {
    ui_icon(G_GRID, "cb-ui-icon")
}
fn u_icon_eye() -> Markup {
    ui_icon(G_EYE, "cb-ui-icon")
}
fn u_icon_search() -> Markup {
    ui_icon(G_SEARCH, "cb-ui-icon")
}
fn u_icon_filter() -> Markup {
    ui_icon(G_FILTER, "cb-ui-icon")
}
fn u_icon_refresh() -> Markup {
    ui_icon(G_REFRESH, "cb-ui-icon")
}
fn u_icon_up() -> Markup {
    ui_icon(G_UP, "cb-ui-icon")
}
fn u_icon_left() -> Markup {
    ui_icon(G_LEFT, "cb-ui-icon")
}
fn u_icon_chev() -> Markup {
    ui_icon(G_CHEV, "cb-ui-icon")
}
fn u_icon_open() -> Markup {
    ui_icon(G_OPEN, "cb-ui-icon")
}
fn u_icon_download() -> Markup {
    ui_icon(G_DOWNLOAD, "cb-ui-icon")
}
fn u_icon_panel() -> Markup {
    ui_icon(G_PANEL, "cb-ui-icon")
}
fn u_icon_clock() -> Markup {
    ui_icon(G_CLOCK, "cb-ui-icon")
}
fn u_icon_cross() -> Markup {
    ui_icon(G_CROSS, "cb-ui-icon")
}

/// 条目视觉类别 (类型色/图标/纸张标注共用): 目录与文件按扩展名分类,
/// 无扩展名归 text; 仅用于显示, 不改变服务端条目类型排序.
fn entry_tone(f: &FileMeta) -> &'static str {
    if f.is_directory {
        return "folder";
    }
    let ext = f
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "pdf" => "pdf",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "ico" | "bmp" => "image",
        "md" => "md",
        "org" => "org",
        "csv" | "tsv" | "xls" | "xlsx" | "xlsm" | "xlsb" | "ods" | "numbers" => "data",
        "html" | "htm" | "xml" | "css" | "js" | "mjs" | "cjs" | "ts" | "json" | "rs" | "py"
        | "go" | "java" | "c" | "h" | "cpp" | "hpp" | "sh" | "yaml" | "yml" | "toml" | "nix"
        | "svelte" | "vue" | "rb" | "php" | "kt" | "swift" | "dart" | "zig" => "code",
        "mp3" | "wav" | "flac" | "m4a" | "ogg" | "mp4" | "mov" | "mkv" | "webm" => "media",
        _ => "text",
    }
}

/// 时间显示压缩: 完整时间戳省略秒 (列表/网格视觉列宽); 其他文本原样返回.
fn compact_time(value: String) -> String {
    let bytes = value.as_bytes();
    if value.len() == 19
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b' '
        && bytes[13] == b':'
        && bytes[16] == b':'
    {
        value[..16].to_string()
    } else {
        value
    }
}

/// 列表“类型”列显示文本: 设计稿中的可读类型名, 未知扩展名仍用显示 codec 转义.
fn entry_type_label(f: &FileMeta) -> String {
    if f.is_directory {
        return "文件夹".to_string();
    }
    let ext = f
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("md") => "Markdown".to_string(),
        Some("org") => "Org 文档".to_string(),
        Some("html") | Some("htm") => "HTML 网页".to_string(),
        Some("css") => "CSS 样式".to_string(),
        Some("js") | Some("mjs") | Some("cjs") => "JavaScript".to_string(),
        Some("ts") => "TypeScript".to_string(),
        Some("json") => "JSON 数据".to_string(),
        Some("csv") | Some("tsv") => "CSV 表格".to_string(),
        Some("xls") | Some("xlsx") | Some("xlsm") | Some("xlsb") | Some("ods")
        | Some("numbers") => "电子表格".to_string(),
        Some("pdf") => "PDF 文档".to_string(),
        Some("png") => "PNG 图像".to_string(),
        Some("jpg") | Some("jpeg") => "JPEG 图像".to_string(),
        Some("gif") => "GIF 图像".to_string(),
        Some("svg") => "SVG 图像".to_string(),
        Some("webp") => "WebP 图像".to_string(),
        Some("txt") => "纯文本".to_string(),
        Some("rs") => "Rust".to_string(),
        Some("py") => "Python".to_string(),
        Some("mp4") | Some("mov") | Some("mkv") | Some("webm") => "视频".to_string(),
        Some("mp3") | Some("wav") | Some("flac") | Some("m4a") | Some("ogg") => "音频".to_string(),
        _ => f
            .extension()
            .map(escape_os_name)
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| "文件".to_string()),
    }
}

/// 文件名显示拆分: (stem, 含点后缀). 后缀为扩展名经显示 codec 转义, 长名
/// 省略 stem 时保住后缀; 拆分仅在显示字符串尾部确为后缀时发生 (安全回退).
fn display_name_parts(f: &FileMeta) -> (String, String) {
    let full = escape_os_name(
        f.relative_to_root
            .file_name()
            .unwrap_or_else(|| OsStr::new("")),
    );
    let Some(ext) = f.extension() else {
        return (full, String::new());
    };
    let suffix = format!(".{}", escape_os_name(ext));
    if full.len() > suffix.len() && full.ends_with(&suffix) {
        let stem = full[..full.len() - suffix.len()].to_string();
        (stem, suffix)
    } else {
        (full, String::new())
    }
}

/// 行内/标题文件名: stem 与后缀各用 bdi 隔离; CSS 截断 stem 保留后缀.
fn entry_name_markup(f: &FileMeta) -> Markup {
    let (stem, suffix) = display_name_parts(f);
    if suffix.is_empty() {
        html! { bdi class="cb-name-stem" dir="auto" { (stem) } }
    } else {
        html! {
            bdi class="cb-name-stem" dir="auto" { (stem) }
            bdi class="cb-name-suffix" dir="auto" { (suffix) }
        }
    }
}

/// 行/网格条目类型图标.
fn entry_symbol(f: &FileMeta) -> Markup {
    let tone = entry_tone(f);
    if f.is_directory {
        html! {
            span class=(format!("cb-symbol cb-tone-{tone}")) aria-hidden="true" {
                (ui_icon(G_FOLDER, "cb-symbol-svg"))
            }
        }
    } else {
        let mark = match tone {
            "pdf" => G_PDF,
            "image" => G_IMG,
            "code" => G_CODE,
            "data" => G_TABLE,
            "md" | "org" | "text" | "media" => G_TXT,
            _ => "",
        };
        html! {
            span class=(format!("cb-symbol cb-tone-{tone}")) aria-hidden="true" {
                svg class="cb-symbol-svg" viewBox="0 0 24 24" width="19" height="19"
                    aria-hidden="true" focusable="false" fill="none" stroke="currentColor"
                    stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" {
                    path d=(G_FILE_FRAME) {}
                    @if !mark.is_empty() {
                        path d=(mark) {}
                    }
                }
            }
        }
    }
}

/// 网格非图片文件的纸张图标: 折角纸张 + 类型色 + 后缀标牌 (无内容转换).
fn entry_paper_icon(f: &FileMeta) -> Markup {
    let mark = match f.extension() {
        Some(ext) => {
            let e = escape_os_name(ext);
            if e.is_ascii() {
                e.to_ascii_uppercase()
            } else {
                e
            }
        }
        None => "FILE".to_string(),
    };
    html! {
        svg class="cb-papericon" viewBox="0 0 80 86" aria-hidden="true" focusable="false" {
            path d="M20 5h30l15 15v55q0 6-6 6H20q-6 0-6-6V11q0-6 6-6" fill="#fff" {}
            path d="M49 5v12q0 4 4 4h12Z" fill="currentColor" opacity="0.36" {}
            path d="M24 31h29M24 37h24M24 43h17" stroke="currentColor" stroke-width="2.8"
                stroke-linecap="round" opacity="0.34" {}
            rect x="12" y="51" rx="4" width="56" height="22" fill="currentColor" {}
            text x="40" y="66" text-anchor="middle" fill="#fff" font-size="12"
                font-weight="650" font-family="-apple-system,Arial,sans-serif" { (mark) }
        }
    }
}

/// 条目所在目录显示 (搜索页网格副标题/细行): 父路径逐段显示 codec, 分隔符外置.
fn search_parent_markup(f: &FileMeta) -> Markup {
    match f.relative_to_root.parent() {
        None => html! { "/" },
        Some(parent) if parent.as_os_str().is_empty() => html! { "/" },
        Some(parent) => html! { (path_label_markup(parent)) },
    }
}

/// 目录/搜索工具条 (视图内顶部): 当前目录筛选或跨目录搜索、计数、排序、预览开关.
fn browse_tools(q: Option<&str>, options: ListingOptions, files: &[FileMeta]) -> Markup {
    let dirs = files.iter().filter(|f| f.is_directory).count();
    let docs = files.len() - dirs;
    let choices = sort_choices(q, options);
    html! {
        div.cb-tools {
            div.cb-tools-inner.inside {
                @if let Some(query) = q {
                    form class="cb-search cb-tools-search" action="/__/search" method="get" role="search" {
                        label.cb-filter {
                            span.cb-scope { "全部目录" }
                            (u_icon_search())
                            input type="search" name="q" id="cb-tools-q" placeholder="搜索所有目录"
                                aria-label="搜索所有目录" autocomplete="off" value=(query);
                        }
                        input type="hidden" name="sort" value=(sort_value(options));
                        input type="hidden" name="hidden" value=(hidden_value(options));
                        button type="submit" class="cb-btn cb-search-submit" { "搜索" }
                    }
                } @else {
                    label.cb-filter data-cb-js-only hidden {
                        (u_icon_filter())
                        input type="search" id="cb-filter-input" data-cb-filter
                            placeholder="筛选当前目录" aria-label="筛选当前目录" autocomplete="off" {}
                        kbd { "/" }
                    }
                }
                div.cb-counts {
                    button type="button" class="cb-count-btn" data-cb-jump="dirs" {
                        b { (dirs) } " 文件夹"
                    }
                    span.cb-dot { "·" }
                    button type="button" class="cb-count-btn" data-cb-jump="files" {
                        b { (docs) } " 文件"
                    }
                }
                span.cb-gap {}
                details.cb-sort {
                    summary data-cb-sort-summary aria-label="排序" data-cb-tip="排序" {
                        span.cb-sort-state data-cb-sort-state { (sort_state_label(options.sort_by)) }
                        span.cb-chev { (u_icon_chev()) }
                    }
                    div.cb-sort-menu role="group" aria-label="排序方式" {
                        @for choice in choices {
                            a href=(choice.href) data-cb-sort=(choice.value)
                                aria-current=[choice.active.then_some("true")] {
                                (choice.label)
                            }
                        }
                    }
                }
                button type="button" class="cb-btn cb-preview-toggle" data-cb-preview-toggle
                    data-cb-js-only hidden aria-pressed="false" aria-label="预览选中文件"
                    data-cb-tip="预览选中文件" {
                    (u_icon_panel())
                    span.cb-btn-label { "预览" }
                }
            }
        }
    }
}

/// 浏览区页脚: 条目数、当前选中/打开提示与快捷键提示 (桌面显示).
fn browse_foot(total: usize) -> Markup {
    html! {
        footer.cb-foot {
            span.cb-foot-count data-cb-foot-count { (total) " 项" }
            span.cb-foot-chosen data-cb-foot-chosen role="status" {}
            span.cb-foot-hints {
                kbd { "J" } kbd { "K" } " 选择"
                kbd { "P" } " 预览"
                kbd { "V" } " 切换视图"
            }
        }
    }
}

fn tab_icons() -> Markup {
    html! {
        link rel="icon" type="image/png" sizes="32x32" href="/__/static/brand/favicon-32.png";
        link rel="icon" type="image/svg+xml" sizes="any" href="/__/static/brand/favicon.svg";
    }
}

/// 客户端验证页的三态视图。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifyView {
    Initial,
    Failed,
    Limited { retry_after: u64 },
}

/// 客户端验证页（独立最小 HTML）：不套浏览外壳、不加载脚本、无 token/目录信息。
/// `next` 由 maud 自动做 HTML 属性转义，只进入隐藏字段。
pub fn verify_page(view: VerifyView, next: &str) -> String {
    let (title, describedby, notice, invalid) = match view {
        VerifyView::Initial => ("客户端验证 · Chapbook", "intro format source", None, false),
        VerifyView::Failed => (
            "验证未通过 · Chapbook",
            "notice intro format source",
            Some(("alert", "验证未通过，请核对验证码后重试。".to_owned())),
            true,
        ),
        VerifyView::Limited { retry_after } => (
            "请稍后重试 · Chapbook",
            "notice intro format source",
            Some((
                "status",
                format!("尝试次数过多，请等 {retry_after} 秒再试。"),
            )),
            false,
        ),
    };
    html! {
        (DOCTYPE)
        html lang="zh-CN" {
            head {
                meta charset="utf-8";
                (tab_icons())
                meta name="viewport" content="width=device-width, initial-scale=1.0";
                title { (title) }
                link rel="stylesheet" href="/__/static/css/chapbook-theme.css";
            }
            body class="cb-verify" {
                main {
                    div class="cb-brand" {
                        span class="cb-brand-mark" aria-hidden="true" {}
                        "Chapbook"
                    }
                    h1 { "客户端验证" }
                    p id="intro" { "请向分享者索取 8 位验证码。" }
                    form method="post" action="/__/verify" enctype="application/x-www-form-urlencoded" autocomplete="off" {
                        input type="hidden" name="next" value=(next);
                        div class="legend" {
                            label for="code" { "验证码" }
                            p id="format" { "可含空格或连字符" }
                        }
                        input id="code" name="code" type="text" inputmode="numeric" enterkeyhint="go"
                            autocomplete="off" autocapitalize="none" spellcheck="false" required
                            placeholder="8 位数字" aria-describedby=(describedby)
                            aria-invalid=[invalid.then_some("true")];
                        @if let Some((role, text)) = &notice {
                            p id="notice" role=(role) { (text) }
                        }
                        button type="submit" { "验证并继续" }
                    }
                    p id="source" { "验证码可在主机的启动器或终端中查看。" }
                }
            }
        }
    }
    .into_string()
}

/// 目录/搜索完整页顶栏: 品牌、路径、视图切换、全局搜索、刷新与浏览选项.
fn topbar(
    q: Option<&str>,
    options: ListingOptions,
    list_href: &str,
    breadcrumb: Markup,
    parent_href: Option<&str>,
    surface: &'static str,
    identity: Option<&str>,
) -> Markup {
    let hidden_pressed = if options.show_hidden { "true" } else { "false" };
    let toggled = ListingOptions {
        sort_by: options.sort_by,
        show_hidden: !options.show_hidden,
    };
    let hidden_toggle_href = browse_href(q, toggled);
    let root_href = path_href("", options);
    let refresh_href = if surface == "search" {
        browse_href(q, options)
    } else {
        path_href(identity.unwrap_or(""), options)
    };
    html! {
        header.cb-topbar {
            a class="cb-brand" href=(root_href) aria-label="Chapbook 首页" {
                span.cb-brand-mark aria-hidden="true" {}
                span.cb-brand-name { "Chapbook" }
            }
            div.cb-path {
                @if let Some(parent) = parent_href {
                    a class="cb-icon-btn cb-path-up" data-cb-parent href=(parent)
                        aria-label="上级目录" title="上级目录" data-cb-tip="上级目录" {
                        (u_icon_up())
                    }
                }
                (breadcrumb)
            }
            div.cb-view-group role="group" aria-label="浏览视图" {
                @if surface == "directory" {
                    button type="button" class="cb-view-btn cb-desk-link" data-cb-view="desk"
                        aria-pressed="false" aria-disabled="true" aria-label="书桌视图"
                        data-cb-tip="书桌视图" {
                        (u_icon_desk())
                        span.cb-view-label { "书桌" }
                    }
                }
                a class="cb-view-btn" data-cb-view="list" href=(list_href)
                    aria-pressed="true" aria-label="列表视图" data-cb-tip="列表视图" {
                    (u_icon_list())
                    span.cb-view-label { "列表" }
                }
                button type="button" class="cb-view-btn" data-cb-view="grid"
                    aria-pressed="false" aria-disabled="true" aria-label="网格视图"
                    data-cb-tip="网格视图（需启用 JavaScript）" {
                    (u_icon_grid())
                    span.cb-view-label { "网格" }
                }
            }
            details.cb-finder {
                summary class="cb-icon-btn cb-finder-summary" aria-label="搜索所有目录"
                    title="搜索所有目录" data-cb-tip="搜索所有目录" {
                    (u_icon_search())
                }
                div.cb-finder-pop {
                    form class="cb-search" action="/__/search" method="get" role="search" {
                        label.cb-filter {
                            span.cb-scope { "全部目录" }
                            (u_icon_search())
                            input type="search" name="q" id="cb-search-q" placeholder="搜索所有目录"
                                aria-label="搜索所有目录" autocomplete="off" value=(q.unwrap_or(""));
                        }
                        input type="hidden" name="sort" value=(sort_value(options));
                        input type="hidden" name="hidden" value=(hidden_value(options));
                        button type="submit" class="cb-btn cb-search-submit" { "搜索" }
                    }
                }
            }
            a class="cb-icon-btn cb-refresh" href=(refresh_href) aria-label="刷新"
                title="刷新" data-cb-tip="刷新" {
                (u_icon_refresh())
            }
            details.cb-more {
                summary class="cb-icon-btn cb-more-btn" aria-label="浏览选项"
                    title="浏览选项" data-cb-tip="浏览选项" {
                    (icon_dots("cb-ui-icon"))
                }
                div class="cb-menu-panel cb-more-menu" role="group" aria-label="浏览选项" {
                    h4 { "浏览选项" }
                    a class="cb-menu-item cb-menu-check" data-cb-hidden-toggle href=(hidden_toggle_href)
                        aria-pressed=(hidden_pressed) {
                        (u_icon_eye())
                        span { "显示隐藏项" }
                    }
                    button type="button" class="cb-menu-item cb-menu-check" data-cb-compact-toggle
                        data-cb-js-only hidden aria-pressed="false" {
                        (u_icon_list())
                        span { "紧凑排列" }
                    }
                    button type="button" class="cb-menu-item cb-menu-check" data-cb-extra-cols-toggle
                        data-cb-js-only hidden aria-pressed="false" {
                        (u_icon_clock())
                        span { "访问与创建时间" }
                    }
                }
            }
        }
    }
}

/// 目录完整页 (可信 UI): 共享页面骨架 + 隐藏 h1 + 工具条 + 列表/网格 + 预览面板.
pub fn dir_page(
    root: &Path,
    path: &Path,
    files: &[FileMeta],
    options: ListingOptions,
    native_token: Option<&str>,
) -> Markup {
    let title = dir_title(root, path);
    let identity = encode_relative_path(path.strip_prefix(root).unwrap_or(Path::new("")));
    let parent_href = path
        .parent()
        .and_then(|parent| parent.strip_prefix(root).ok())
        .and_then(encode_relative_path)
        .map(|encoded| path_href(&encoded, options));
    let content = html! {
        h1 class="cb-visually-hidden" { "目录 " (title) " 中的文件" }
        (browse_tools(None, options, files))
        div.cb-scroll-wrap {
            div class="cb-scroll" data-cb-scroll tabindex="-1" {
                div.inside.cb-stack {
                    (dir_table(files, options, native_token))
                    (entry_grid(files, options, true, native_token, false))
                }
            }
        }
        (browse_foot(files.len()))
    };
    page_shell(PageShell {
        title,
        surface: "directory",
        q: None,
        options,
        identity,
        kind: Some("dir"),
        native_token: native_token.map(str::to_string),
        breadcrumb: breadcrumb_markup(root, path, options),
        content,
        list_href: browse_href(None, options),
        parent_href,
    })
}

/// 目录完整页 <title> / heading: root-relative 路径逐段经显示 codec 转义 join.
fn dir_title(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(Path::new(""));
    format!("/{}", display_path_text(rel))
}

/// 搜索完整页 (可信 UI): 同一共享骨架 + 面包屑 (root 链接 + 纯文本 搜索) +
/// 工具条 + 结果列表/网格 + 截断/空结果提示; 行序即 SearchResult 的确定性顺序.
pub fn search_page(
    root: &Path,
    query: &str,
    result: &SearchResult,
    options: ListingOptions,
    native_token: Option<&str>,
) -> Markup {
    let content = html! {
        h6 class="cb-visually-hidden" { "搜索：" (query) }
        (browse_tools(Some(query), options, &result.entries))
        div.cb-scroll-wrap {
            div class="cb-scroll" data-cb-scroll tabindex="-1" {
                div.inside.cb-stack {
                    (search_results(result, options, true, native_token))
                }
            }
        }
        (browse_foot(result.entries.len()))
    };
    let breadcrumb = html! {
        nav.cb-breadcrumb aria-label="面包屑" {
            a href=(path_href("", options)) {
                (display_segment(root.file_name().unwrap_or_else(|| OsStr::new("/"))))
            }
            span.cb-crumb-sep { "/" }
            span.cb-current { "搜索" }
        }
    };
    page_shell(PageShell {
        title: format!("搜索：{query}"),
        surface: "search",
        q: Some(query.to_string()),
        options,
        identity: Some(String::new()),
        kind: None,
        native_token: native_token.map(str::to_string),
        breadcrumb,
        content,
        list_href: browse_href(Some(query), options),
        parent_href: Some(path_href("", options)),
    })
}

/// 目录 fragment: 恰好一个外层 wrapper (`<div class="cb-doc cb-dir-fragment">`)
/// 携带当前目录的 ASCII encoded path (root 为合法空串) 与 page_shell 相同的
/// surface/选项 metadata; 无 doctype/head/style/工具栏. 迷你列表含名称+大小;
/// 可操作条目渲染 anchor + 自身 encoded identity (供面板下钻) 与有效显示规则,
/// 非 UTF-8 条目 display-only.
pub fn dir_fragment(
    root: &Path,
    path: &Path,
    files: &[FileMeta],
    options: ListingOptions,
) -> String {
    let rel = path.strip_prefix(root).unwrap_or(Path::new(""));
    let encoded = encode_relative_path(rel);
    let title = display_path_text(rel);
    let title_markup = display_path_markup(rel);
    let body = html! {
        ul.cb-dir-mini {
            @for f in files {
                li data-kind=(if f.is_directory { "dir" } else { "file" }) {
                    (entry_symbol(f))
                    @if let Some(enc) = f.browser_path_encoded() {
                        a href=(format!("/{enc}?{}", listing_query(options)))
                            data-native-path-encoded=(enc) {
                            (entry_label(f))
                        }
                    } @else {
                        span.cb-mini-label {
                            (entry_label(f))
                            span.cb-non-utf8 { "非 UTF-8 名称（仅显示）" }
                        }
                    }
                    span.cb-dir-size { (f.human_size()) }
                }
            }
        }
    };
    html! {
        div class="cb-doc cb-dir-fragment"
            data-cb-surface="directory"
            data-cb-sort=(sort_value(options))
            data-cb-hidden=(hidden_value(options))
            data-native-path-encoded=[encoded.as_deref()]
            title=(title) {
            span.cb-frag-title hidden { (title_markup) }
            (body)
        }
    }
    .into_string()
}

/// 搜索 fragment: 与完整搜索页同一 `SearchResult`、同一过滤/排序规则与同一
/// 截断/空结果提示; wrapper 携带 search 语义 + q + root 空 identity.
/// 无 doctype/head/token/工具栏/重复 id (id 只属于完整页).
pub fn search_fragment(query: &str, result: &SearchResult, options: ListingOptions) -> String {
    html! {
        div class="cb-doc cb-search-fragment"
            data-cb-surface="search"
            data-cb-sort=(sort_value(options))
            data-cb-hidden=(hidden_value(options))
            data-cb-query=(query)
            data-native-path-encoded="" {
            (search_results(result, options, false, None))
        }
    }
    .into_string()
}

/// 搜索/目录完整页共用的结果区: 截断与空结果提示 + 列表/网格 sections.
/// 完整页带稳定 id (客户端切换视图), fragment 不带 id (可能嵌入已有页面);
/// native_token 只在完整搜索页 (受门禁) 传入, fragment 恒为 None.
fn search_results(
    result: &SearchResult,
    options: ListingOptions,
    with_ids: bool,
    native_token: Option<&str>,
) -> Markup {
    html! {
        @if result.truncated {
            p.cb-notice { "结果超过 500 条，已截断显示前 500 条。" }
        }
        @if result.entries.is_empty() {
            p.cb-empty { "没有找到匹配的文件。" }
        } @else {
            (search_table(result, options, with_ids, native_token))
            (entry_grid(&result.entries, options, with_ids, native_token, true))
        }
    }
}

/// 共享页面骨架 (目录页/搜索页共用): head (样式 / JS defer / 可选 token meta),
/// 顶部浏览壳, 主浏览区与按需预览面板.
struct PageShell {
    title: String,
    surface: &'static str,
    q: Option<String>,
    options: ListingOptions,
    identity: Option<String>,
    kind: Option<&'static str>,
    native_token: Option<String>,
    breadcrumb: Markup,
    content: Markup,
    /// 浏览位置的列表入口 (当前目录/搜索 + 有效显示规则).
    list_href: String,
    parent_href: Option<String>,
}

fn page_shell(shell: PageShell) -> Markup {
    html! {
        (DOCTYPE)
        html lang="zh-CN" {
            head {
                meta charset="utf-8";
                (tab_icons())
                meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no, maximum-scale=1, minimum-scale=1";
                title { (shell.title) }
                link rel="stylesheet" href="/__/static/css/chapbook-doc.css";
                link rel="stylesheet" href="/__/static/katex/katex.min.css";
                link rel="stylesheet" href="/__/static/css/chapbook-theme.css";
                script src="/__/static/js/chapbook-browser.js" defer {}
                @if let Some(token) = &shell.native_token {
                    meta name="cb-native-open-token" content=(token);
                }
            }
            body class="cb-browser-page"
                data-cb-surface=(shell.surface)
                data-cb-sort=(sort_value(shell.options))
                data-cb-hidden=(hidden_value(shell.options))
                data-native-path-encoded=[shell.identity.as_deref()]
                data-cb-query=[shell.q.as_deref()]
                data-kind=[shell.kind] {
                (topbar(
                    shell.q.as_deref(),
                    shell.options,
                    &shell.list_href,
                    shell.breadcrumb,
                    shell.parent_href.as_deref(),
                    shell.surface,
                    shell.identity.as_deref(),
                ))
                div.cb-workspace {
                    @if let Some(parent) = &shell.parent_href {
                        main.cb-main data-cb-parent=(parent) {
                            (shell.content)
                        }
                    } @else {
                        main.cb-main {
                            (shell.content)
                        }
                    }
                    aside.cb-preview id="cb-preview" hidden aria-label="预览" {
                        div.cb-preview-toolbar {
                            button type="button" class="cb-icon-btn cb-preview-back" data-cb-preview-back
                                aria-label="返回文件" title="返回文件" {
                                (u_icon_left())
                                span { "文件" }
                            }
                            span.cb-preview-title id="cb-preview-title" { bdi dir="auto" {} }
                            span.cb-paper-tools data-cb-paper-tools {}
                            span.cb-preview-actions {
                                // HTML 文件专用: JS 在 target 确认为 .html/.htm 时显示,
                                // 文案在 页面/源码 之间切换; 无 JS 时保持 hidden.
                                button type="button" data-cb-action="source" class="cb-text-btn"
                                    title="查看源码" aria-pressed="false" hidden { "源码" }
                                button type="button" data-cb-action="full" class="cb-text-btn"
                                    title="当前 tab 打开" { "打开" }
                                button type="button" data-cb-action="new" class="cb-text-btn"
                                    title="新 tab 打开" { "新标签" }
                                button type="button" data-cb-action="download" class="cb-text-btn"
                                    title="下载" { "下载" }
                                @if shell.native_token.is_some() {
                                    button type="button" data-cb-action="native" class="cb-text-btn"
                                        title="本机默认应用打开" { "本机打开" }
                                }
                                button type="button" data-cb-action="close" class="cb-text-btn"
                                    title="关闭" aria-label="关闭预览" { "✕" }
                                span.cb-native-feedback aria-live="polite" {}
                            }
                            button type="button" class="cb-icon-btn cb-preview-more-btn"
                                data-cb-preview-more aria-label="阅读操作" aria-expanded="false"
                                title="阅读操作" {
                                (icon_dots("cb-ui-icon"))
                            }
                        }
                        div.cb-preview-content id="cb-preview-content" {}
                    }
                }
            }
        }
    }
}

/// 面包屑: 根节点 (root basename label, href "/" + 有效显示规则), 中间节点为
/// 逐级累计的 exact UTF-8 路径 (共享编码器 + 有效显示规则); 当前节点纯文本.
/// 祖先路径非 UTF-8 时该段及其后 remainder display-only (不生成链接).
/// 每 segment 经显示 codec + bdi 隔离.
fn breadcrumb_markup(root: &Path, path: &Path, options: ListingOptions) -> Markup {
    let crumbs = breadcrumb_crumbs(root, path);
    let last = crumbs.len().saturating_sub(1);
    html! {
        nav.cb-breadcrumb aria-label="面包屑" {
            a href=(path_href("", options)) {
                (display_segment(root.file_name().unwrap_or_else(|| OsStr::new("/"))))
            }
            @for (i, (seg, href)) in crumbs.iter().enumerate() {
                span.cb-crumb-sep { "/" }
                @if i == last {
                    span.cb-current { (display_segment(seg)) }
                } @else if let Some(h) = href {
                    a href=(path_href(h, options)) { (display_segment(seg)) }
                } @else {
                    span.cb-current { (display_segment(seg)) }
                }
            }
        }
    }
}

/// 面包屑数据: (segment, 累计路径的 encoded href 片段); 累计路径非 UTF-8 时
/// href 为 None.
fn breadcrumb_crumbs(root: &Path, path: &Path) -> Vec<(OsString, Option<String>)> {
    let mut crumbs = Vec::new();
    if let Ok(rel) = path.strip_prefix(root) {
        let mut acc = PathBuf::new();
        for seg in rel.iter() {
            acc.push(seg);
            let href = encode_relative_path(&acc);
            crumbs.push((seg.to_os_string(), href));
        }
    }
    crumbs
}

/// 列表单元格内容: 名称/类型/大小/修改时间常显, 访问/创建时间作为额外列.
fn dir_table(files: &[FileMeta], options: ListingOptions, native_token: Option<&str>) -> Markup {
    html! {
        section class="cb-view cb-view-list" id="cb-view-list" {
            table class="cb-table cb-table-dir" {
                thead { (table_header(options.sort_by, options, None)) }
                tbody {
                    @for f in files {
                        (entry_row(
                            f,
                            vec![
                                html! { (entry_type_label(f)) },
                                html! { (f.human_size()) },
                                html! { (compact_time(format_time(f.last_modified_time))) },
                            ],
                            html! { (compact_time(format_time(f.last_access_time))) },
                            html! { (compact_time(format_time(f.creation_time))) },
                            options,
                            native_token,
                            false,
                        ))
                    }
                }
            }
            @if files.is_empty() {
                p.cb-empty { "这个目录是空的" }
            }
        }
    }
}

/// 搜索结果表: 名称/位置/大小/修改时间 (+ 操作列). 位置列: 父目录整条 UTF-8
/// 时链接 (保留有效规则, 不带 q), 否则逐段显示 codec; native-open 只在完整
/// 搜索页有 token 时出现.
fn search_table(
    result: &SearchResult,
    options: ListingOptions,
    with_ids: bool,
    native_token: Option<&str>,
) -> Markup {
    html! {
        section class="cb-view cb-view-list" id=[with_ids.then_some("cb-view-list")] {
            table class="cb-table cb-table-search" {
                thead {
                    tr {
                        th { "名称" }
                        th { "位置" }
                        th { "大小" }
                        th { "修改时间" }
                        th class="cb-col-actions" { span.cb-visually-hidden { "操作" } }
                    }
                }
                tbody {
                    @for f in &result.entries {
                        (entry_row(
                            f,
                            vec![
                                html! { (search_location_cell(f, options)) },
                                html! { (f.human_size()) },
                                html! { (compact_time(format_time(f.last_modified_time))) },
                            ],
                            html! { (compact_time(format_time(f.last_access_time))) },
                            html! { (compact_time(format_time(f.creation_time))) },
                            options,
                            native_token,
                            true,
                        ))
                    }
                }
            }
        }
    }
}

/// 数据行 (目录表/搜索表共用): 行级 identity (data-browser-entry /
/// ASCII-only encoded path / 安全 label attributes), 名称单元格 (可操作 anchor
/// 或 display-only + 提示), 中间单元格, 额外两列 (访问/创建), 以及操作单元格.
/// 名称 anchor 的 href 保留有效显示规则 (进入子目录/打开文件不丢规则);
/// href() 为 None 的路径 (非 UTF-8) 是 display-only 行: 只渲染名称, 不产生锚点,
/// 更不能 emit href="" (空 href 点击会导航回当前目录).
fn entry_row(
    f: &FileMeta,
    middle: Vec<Markup>,
    access: Markup,
    creation: Markup,
    options: ListingOptions,
    native_token: Option<&str>,
    is_search: bool,
) -> Markup {
    let label = entry_label_text(f);
    let encoded = f.browser_path_encoded();
    let kind = if f.is_directory { "dir" } else { "file" };
    let name_href = f
        .href()
        .map(|href| format!("{href}?{}", listing_query(options)));
    let fine = if is_search {
        html! {
            (search_parent_markup(f)) " · " (f.human_size()) " · "
            (compact_time(format_time(f.last_modified_time)))
        }
    } else {
        html! { (f.human_size()) " · " (compact_time(format_time(f.last_modified_time))) }
    };
    let body = html! {
        td.cb-col-name {
            div.cb-name {
                (entry_symbol(f))
                div.cb-name-wrap {
                    @if let Some(href) = name_href {
                        a class="cb-title" href=(href) { (entry_name_markup(f)) }
                    } @else {
                        span.cb-title {
                            (entry_name_markup(f))
                            span.cb-non-utf8 { "非 UTF-8 名称（仅显示）" }
                        }
                    }
                    span.cb-fine { (fine) }
                }
            }
        }
        @for cell in middle {
            td { (cell) }
        }
        @if !is_search {
            td.cb-extra { (access) }
            td.cb-extra { (creation) }
        }
        td.cb-col-actions { (entry_actions(f, options, native_token)) }
    };
    // data-native-path-encoded 只在可操作路径出现 (None 时属性整个省略);
    // data-kind (dir|file) 恒携带 — JS 的 PDF 判定是 kind + 后缀双条件
    html! {
        tr class="cb-row" data-browser-entry data-kind=(kind)
            data-native-path-encoded=[encoded.as_deref()] title=(label) aria-label=(label) {
            (body)
        }
    }
}

/// PDF 条目的统一判定: 文件 (非目录) 且编码后缀为 ASCII 大小写不敏感 `.pdf`.
/// 目录名 `folder.pdf` 不算；identity 与可操作路径由调用方另行校验.
fn entry_is_pdf(f: &FileMeta) -> bool {
    !f.is_directory
        && f.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
}

/// 行/网格条目菜单 (真实链接与动作按钮; JS 增强弹层定位、底部交互与动作执行):
/// 预览 / 在书桌中打开 / 所在目录 / 新 tab / 下载 / 本机打开.
/// display-only 行 (无 encoded) 不渲染任何 action 控件.
fn entry_actions(f: &FileMeta, options: ListingOptions, native_token: Option<&str>) -> Markup {
    let Some(encoded) = f.browser_path_encoded() else {
        return html! {};
    };
    let label = entry_label_text(f);
    let href_full = format!("/{encoded}?{}", listing_query(options));
    let is_pdf = entry_is_pdf(f);
    let eye_title = if is_pdf {
        format!("在新标签打开 {label}")
    } else {
        format!("预览 {label}")
    };
    let eye_icon = if is_pdf {
        html! { (u_icon_open()) }
    } else {
        html! { (u_icon_eye()) }
    };
    html! {
        span.cb-row-actions {
            button type="button" class="cb-icon-btn cb-row-eye" data-cb-action="preview"
                title=(eye_title) aria-label=(eye_title) data-cb-tip=(eye_title) {
                (eye_icon)
            }
            details.cb-item-menu {
                summary class="cb-icon-btn cb-row-more" aria-label=(format!("{label} 的操作"))
                    title="更多操作" {
                    (icon_dots("cb-ui-icon"))
                }
                div class="cb-menu-panel cb-item-menu-panel" role="group"
                    aria-label=(format!("{label} 的操作")) {
                    div.cb-menu-head {
                        bdi dir="auto" { (label) }
                        small { (entry_type_label(f)) " · " (f.human_size()) }
                    }
                    hr {}
                    button type="button" class="cb-menu-item" data-cb-action="preview" {
                        (u_icon_eye())
                        span { "预览" }
                        kbd { "P" }
                    }
                    @if f.is_directory {
                        @if let Some(href) = f.href().map(|href| format!("{href}?{}", listing_query(options))) {
                            a class="cb-menu-item" href=(href) {
                                (ui_icon(G_FOLDER, "cb-ui-icon"))
                                span { "进入文件夹" }
                            }
                        }
                    } @else {
                        button type="button" class="cb-menu-item" data-cb-action="desk" {
                            (u_icon_desk())
                            span { "在书桌中打开" }
                        }
                    }
                    button type="button" class="cb-menu-item" data-cb-action="locate" {
                        (u_icon_cross())
                        span { "所在目录" }
                    }
                    hr {}
                    a class="cb-menu-item" href=(href_full) target="_blank" rel="noopener" {
                        (u_icon_open())
                        span { "新标签打开" }
                    }
                    @if !f.is_directory {
                        a class="cb-menu-item" href=(format!("/{encoded}?download=1")) {
                            (u_icon_download())
                            span { "下载原文件" }
                        }
                    }
                    @if native_token.is_some() {
                        button type="button" class="cb-menu-item" data-cb-action="native" {
                            (ui_icon(G_FILE_FRAME, "cb-ui-icon"))
                            span { "本机打开" }
                        }
                    }
                }
            }
        }
    }
}

/// 网格视图: 文件夹入口与文件卡片分开两组; 与表格同一 entry 数据
/// (data-browser-entry / kind / encoded / label); 图片用 lazy img + 精确 raw
/// URL (无模式 query), 其他文件用同系纸张图标+后缀, 目录用文件夹图标;
/// 可操作 label 是原生 anchor (href 保留有效显示规则). 默认 hidden, 由 JS
/// 切换 (列表/网格都渲染). id 只出现在完整页 (fragment 可嵌入已有页面).
fn entry_grid(
    files: &[FileMeta],
    options: ListingOptions,
    with_ids: bool,
    native_token: Option<&str>,
    is_search: bool,
) -> Markup {
    let folders: Vec<&FileMeta> = files.iter().filter(|f| f.is_directory).collect();
    let docs: Vec<&FileMeta> = files.iter().filter(|f| !f.is_directory).collect();
    html! {
        section class="cb-view cb-view-grid" id=[with_ids.then_some("cb-view-grid")] hidden {
            @if !folders.is_empty() {
                div.cb-group-label { "文件夹" span.cb-group-count { (folders.len()) } }
                div class="cb-shelf cb-shelf-folders" {
                    @for f in &folders {
                        (grid_item(f, options, native_token, is_search))
                    }
                }
            }
            @if !docs.is_empty() {
                div.cb-group-label { "文件" span.cb-group-count { (docs.len()) } }
                div class="cb-shelf cb-shelf-files" {
                    @for f in &docs {
                        (grid_item(f, options, native_token, is_search))
                    }
                }
            }
            @if files.is_empty() {
                p.cb-empty { "这个目录是空的" }
            }
        }
    }
}

/// 网格卡片: 文件夹入口 (横排条目) 或文件卡片 (图片缩略图/纸张图标 + 名称 + 元信息 + 操作).
fn grid_item(
    f: &FileMeta,
    options: ListingOptions,
    native_token: Option<&str>,
    is_search: bool,
) -> Markup {
    let label = entry_label_text(f);
    let encoded = f.browser_path_encoded();
    let kind = if f.is_directory { "dir" } else { "file" };
    let tone = entry_tone(f);
    let name_href = f
        .href()
        .map(|href| format!("{href}?{}", listing_query(options)));
    let img_src = is_image_entry(f).then(|| f.href()).flatten();
    let is_pdf = entry_is_pdf(f);
    let body = if f.is_directory {
        html! {
            div.cb-folder-tile {
                (entry_symbol(f))
                div.cb-caption {
                    @if let Some(href) = name_href {
                        a class="cb-title" href=(href) { (entry_name_markup(f)) }
                    } @else {
                        span.cb-title {
                            (entry_name_markup(f))
                            span.cb-non-utf8 { "非 UTF-8 名称（仅显示）" }
                        }
                    }
                    @if is_search {
                        span.cb-result-path { (search_parent_markup(f)) }
                    }
                    div.cb-meta {
                        span { (entry_type_label(f)) }
                        span.cb-tiledate { "· " (compact_time(format_time(f.last_modified_time))) }
                    }
                }
                div.cb-tile-actions { (entry_actions(f, options, native_token)) }
            }
        }
    } else {
        let picture = if let Some(src) = &img_src {
            html! { img class="cb-photo" loading="lazy" decoding="async" src=(src) alt="" {} }
        } else {
            entry_paper_icon(f)
        };
        let aria_pic = if !f.is_directory && is_pdf {
            format!("在新标签打开 {label}")
        } else {
            format!("预览 {label}")
        };
        html! {
            @if encoded.is_some() {
                button type="button" class="cb-picture" data-cb-action="preview"
                    aria-label=(aria_pic) title=(aria_pic) {
                    (picture)
                }
            } @else {
                div.cb-picture { (picture) }
            }
            div.cb-tile-bottom {
                div.cb-caption {
                    @if let Some(href) = name_href {
                        a class="cb-title" href=(href) { (entry_name_markup(f)) }
                    } @else {
                        span.cb-title {
                            (entry_name_markup(f))
                            span.cb-non-utf8 { "非 UTF-8 名称（仅显示）" }
                        }
                    }
                    @if is_search {
                        span.cb-result-path { (search_parent_markup(f)) }
                    }
                    div.cb-meta {
                        span { (f.human_size()) }
                        span.cb-tiledate { "· " (compact_time(format_time(f.last_modified_time))) }
                    }
                }
                div.cb-tile-actions { (entry_actions(f, options, native_token)) }
            }
        }
    };
    html! {
        div class=(format!("cb-grid-item cb-tone-{tone}{}", if f.is_directory { " cb-grid-folder" } else { "" }))
            data-browser-entry data-kind=(kind)
            data-native-path-encoded=[encoded.as_deref()] title=(label) aria-label=(label) {
            (body)
        }
    }
}

/// 位置单元格 (搜索表): 父目录整条路径 UTF-8 时渲染链接 (顶层条目 -> "/"),
/// 否则逐段显示 codec. 位置导航延续有效显示规则但移除 q (实际离开搜索).
fn search_location_cell(f: &FileMeta, options: ListingOptions) -> Markup {
    match f.relative_to_root.parent() {
        None => html! { "/" },
        Some(parent) if parent.as_os_str().is_empty() => {
            html! { a href=(path_href("", options)) { "/" } }
        }
        Some(parent) => match encode_relative_path(parent) {
            Some(encoded) => html! {
                a href=(path_href(&encoded, options)) { (path_label_markup(parent)) }
            },
            None => html! { (path_label_markup(parent)) },
        },
    }
}

/// 多 segment 路径的显示 markup: 逐段 display_segment (bdi 隔离), 分隔符在 bdi 外.
fn path_label_markup(path: &Path) -> Markup {
    html! {
        @for (i, seg) in path.iter().enumerate() {
            @if i > 0 { "/" }
            (display_segment(seg))
        }
    }
}

/// 行内文件名的 bdi 标记 (目录 fragment/迷你列表沿用完整 label): 从 identity
/// (relative_to_root) 取原始 basename, 经显示 codec 转义并隔离方向性.
fn entry_label(f: &FileMeta) -> Markup {
    display_segment(
        f.relative_to_root
            .file_name()
            .unwrap_or_else(|| OsStr::new("")),
    )
}

/// 纯文本 label (title/aria-label 等 attribute): basename 经显示 codec,
/// 绝不出现 raw OsStr / Path::display / to_string_lossy.
fn entry_label_text(f: &FileMeta) -> String {
    escape_os_name(
        f.relative_to_root
            .file_name()
            .unwrap_or_else(|| OsStr::new("")),
    )
}

/// 网格缩略图判定: 仅图片扩展名 (png jpg jpeg gif webp svg avif ico,
/// 大小写不敏感, 集合与 routes::media_kind_for_path 的 image 分支一致).
/// 目录与非图片一律走纸张图标/文件夹入口.
fn is_image_entry(f: &FileMeta) -> bool {
    if f.is_directory {
        return false;
    }
    matches!(
        f.relative_to_root
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "ico")
    )
}

/// 表头: 每列一个排序链接 (完整 `?sort=…&hidden=…` query), 当前列带箭头
/// 与 aria-sort, 再次点击切换方向; 链接与工具区排序入口共用同一状态流程.
fn table_header(sort_by: SortBy, options: ListingOptions, q: Option<&str>) -> Markup {
    html! {
        tr {
            @for column in SortColumn::ALL {
                @let next_order = if column == sort_by.column && sort_by.order == SortOrder::Asc {
                    SortOrder::Desc
                } else {
                    SortOrder::Asc
                };
                @let active = column == sort_by.column;
                @let extra = matches!(column, SortColumn::LastAccess | SortColumn::Creation);
                th class=[extra.then_some("cb-extra")]
                    aria-sort=[active.then_some(match sort_by.order {
                        SortOrder::Asc => "ascending",
                        SortOrder::Desc => "descending",
                    })] {
                    a href=(sort_href(q, options, SortBy { column, order: next_order }))
                        data-cb-sort=(format!("{column}:{next_order}")) {
                        (format!("{}{}", sort_column_label(column), if active { format!(" {}", sort_order_arrow(sort_by.order)) } else { String::new() }))
                    }
                }
            }
            th class="cb-col-actions" { span.cb-visually-hidden { "操作" } }
        }
    }
}

fn icon(glyph: Markup) -> Markup {
    html! {
        svg class="cb-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"
            focusable="false" fill="none" stroke="currentColor" stroke-width="1.5"
            stroke-linecap="round" stroke-linejoin="round" {
            (glyph)
        }
    }
}

fn icon_desk() -> Markup {
    icon(html! {
        rect x="1.5" y="2.5" width="13" height="11" {}
        path d="M6 2.5v11" {}
    })
}

fn icon_parent() -> Markup {
    icon(html! {
        path d="M8 13.5V3" {}
        path d="M4 7l4-4 4 4" {}
    })
}

/// 文件搜索 (阅读导航次级入口): 放大镜.
fn icon_search() -> Markup {
    icon(html! {
        circle cx="7" cy="7" r="4.5" {}
        path d="M10.5 10.5 14 14" {}
    })
}

/// 下载原文件: 下箭头 + 落点基线.
fn icon_download() -> Markup {
    icon(html! {
        path d="M8 2.5v7" {}
        path d="M5 6.5 8 9.5l3-3" {}
        path d="M3 13.5h10" {}
    })
}

/// 复制链接: 两个叠放方框.
fn icon_copy() -> Markup {
    icon(html! {
        rect x="5.5" y="2.5" width="8" height="8" {}
        path d="M10.5 10.5v3h-8v-8h3" {}
    })
}

/// 窄屏"更多": 三点.
fn icon_more() -> Markup {
    icon(html! {
        circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none" {}
        circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" {}
        circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none" {}
    })
}

/// 文档内容片段: 恰好一个外层 `<div class="cb-doc">…</div>`, 无 doctype/head/style.
/// 内容样式全部作用域在 `.cb-doc` 下 (chapbook-doc.css), 可嵌入宿主页面;
/// 完整页与 Fragment 路由共用此包装.
pub fn doc_fragment(body: &str) -> String {
    html! {
        div class="cb-doc" {
            (maud::PreEscaped(body))
        }
    }
    .into_string()
}

/* ---------- 独立阅读页导航 (Q1–Q13) ---------- */

/// 阅读导航动作槽位: 桌面栏与窄屏"更多"菜单用同一 helper 重复渲染动作组,
/// 因此每个动作元素的 id 必须带槽位后缀 — 全页 id 唯一.
const READING_DESKTOP: &str = "desktop";
const READING_MOBILE: &str = "mobile";

/// 槽位 → 断点类 (CSS: ≥60rem 显示 .cb-reading-desktop, 否则 .cb-reading-mobile).
fn reading_slot_class(slot: &str) -> &'static str {
    if slot == READING_MOBILE {
        "cb-reading-mobile"
    } else {
        "cb-reading-desktop"
    }
}

/// 槽位唯一的元素 id (`cb-reading-{kind}-{slot}`): 桌面/窄屏各一份的动作靠它
/// 保持 id 唯一.
fn reading_id(kind: &str, slot: &str) -> String {
    format!("cb-reading-{kind}-{slot}")
}

/// canonical encoded segment 的显示 label: 共享 percent-encoding 解码
/// (`decode_utf8` 严格解析, 无 `%` 转义时借用原片段, 不分配) + 显示 codec 由
/// 调用方施加. 只服务 display: href/identity 恒用原始 encoded 字符串/切片 —
/// 显示结果绝不回流成路径. 异常输入 (非法 UTF-8) 不猜编码, 原样借用 encoded
/// 文本 (ASCII, 安全).
fn decode_segment_display(segment: &str) -> Cow<'_, str> {
    percent_decode_str(segment)
        .decode_utf8()
        .unwrap_or(Cow::Borrowed(segment))
}

/// 阅读页 identity 的显示视图: 全部内容借用调用方的 canonical encoded path
/// (零复制前缀切片 + Cow 显示 label), 是 display 与 href 的唯一分界点 —
/// href 只用 `prefix` 切片, 显示只用 `label`.
struct ReadingPath<'a> {
    /// 逐级祖先目录: (累计 encoded 前缀切片, 解码显示 label).
    dirs: Vec<(&'a str, Cow<'a, str>)>,
    /// 当前文件名的解码显示 label (纯显示, 不参与任何 href/identity).
    file: Cow<'a, str>,
}

/// 阅读页 identity 分解: 逐段返回 (累计 encoded 前缀 = `encoded` 的切片, 解码
/// 显示 label), 末段是当前文件名 (只作显示, 不产生链接).
/// 非法 identity (空串/空段: 不是 canonical 文件路径) → None, 调用方 fail-closed.
fn reading_path_view(encoded: &str) -> Option<ReadingPath<'_>> {
    let (dirs_part, file) = encoded.rsplit_once('/').unwrap_or(("", encoded));
    if file.is_empty() {
        return None;
    }
    // 祖先级数 = 分隔符数 + 1 (root 下的文件是 0 级祖先): 一次算准, 不重分配
    let depth = if dirs_part.is_empty() {
        0
    } else {
        dirs_part.matches('/').count() + 1
    };
    let mut dirs = Vec::with_capacity(depth);
    if !dirs_part.is_empty() {
        let mut end = 0;
        for segment in dirs_part.split('/') {
            if segment.is_empty() {
                return None; // 空段不是 canonical identity (绝不当成目录显示)
            }
            end += segment.len();
            dirs.push((&dirs_part[..end], decode_segment_display(segment)));
            end += 1; // 跳过 '/' (ASCII, 因此 end 恒在 char 边界上)
        }
    }
    Some(ReadingPath {
        dirs,
        file: decode_segment_display(file),
    })
}

/// 阅读页"所在目录" (Q4/Q11/Q12): 固定进入当前文件的父目录 (顶层文件即服务根),
/// 真实 anchor — 无 JS 可用; href 用 canonical encoded identity + 有效显示规则.
fn reading_parent_link(encoded: &str, options: ListingOptions) -> Markup {
    html! {
        a class="cb-reading-action cb-reading-parent" data-cb-reading-parent
            href=(parent_dir_href(encoded, options))
            aria-label="所在目录" data-cb-tip="所在目录" {
            (icon_parent())
            span.cb-reading-label { "所在目录" }
        }
    }
}

/// 阅读页 root 入口: 显示名是明确的 "根目录" (不是无名可猜的 "/"), href 仍是
/// root-relative canonical encoded 入口 (`/` + 有效显示规则).
fn reading_root_link(options: ListingOptions) -> Markup {
    html! {
        a class="cb-reading-root" href=(path_href("", options)) { "根目录" }
    }
}

/// 逐段路径行 (根目录 + 祖先目录 + 当前文件名): 弹层与窄屏"更多"共用.
/// 每段的 href 只由自身 encoded 前缀切片构造, 显示只经 display codec (bdi 隔离);
/// 当前文件名是纯文本 (不是链接, 也不是 action identity 的来源).
/// 分隔符: 根目录之后每段之前恰好一个 "/".
fn reading_path_line(view: &ReadingPath<'_>, options: ListingOptions) -> Markup {
    html! {
        div class="cb-reading-path-line" {
            (reading_root_link(options))
            @for (prefix, label) in &view.dirs {
                span.cb-crumb-sep { "/" }
                a href=(path_href(prefix, options)) { (display_segment(OsStr::new(&**label))) }
            }
            span.cb-crumb-sep { "/" }
            span class="cb-current cb-reading-current" {
                (display_segment(OsStr::new(&*view.file)))
            }
        }
    }
}

/// 完整路径弹层 (原生 details: 键盘/触控可达, 不依赖 hover): summary "…" +
/// aria-label, 内容 = 完整可点击路径 (全部祖先 + 完整文件名).
fn reading_path_more(label: &str, view: &ReadingPath<'_>, options: ListingOptions) -> Markup {
    html! {
        details class="cb-reading-path-more" {
            summary aria-label=(label) { "…" }
            div class="cb-reading-popover cb-reading-path-panel" {
                (reading_path_line(view, options))
            }
        }
    }
}

/// 阅读页面包屑 (Q5/Q10): "根目录" 链接 + 逐级祖先目录链接 + 实际文件名
/// (纯文本, 与正文标题无关). 长路径 (≥4 级祖先) 折叠中间祖先段: 折叠入口与
/// 完整路径入口是同一个原生 details "…" (键盘/触控可达, 不依赖 hover) —
/// 折叠时位于行内中间段处, 否则紧跟当前文件名; 弹层内容都是完整可点击路径.
/// 根目录之后每段之前恰好一个 "/" 分隔符 (`根目录 / a / b / file.md`);
/// href 只用 encoded 前缀切片, 显示只用解码 label.
fn reading_crumbs(view: &ReadingPath<'_>, options: ListingOptions) -> Markup {
    let dirs = &view.dirs;
    let collapse = dirs.len() > 3;
    let last = dirs.len().saturating_sub(1); // 仅折叠分支使用 (那时 len > 3)
    html! {
        nav class="cb-breadcrumb cb-reading-crumbs" aria-label="面包屑" {
            (reading_root_link(options))
            @if let Some((prefix, label)) = dirs.first() {
                span.cb-crumb-sep { "/" }
                a href=(path_href(prefix, options)) { (display_segment(OsStr::new(&**label))) }
                @if collapse {
                    span.cb-crumb-sep { "/" }
                    (reading_path_more("展开中间目录", view, options))
                    span.cb-crumb-sep { "/" }
                    a href=(path_href(dirs[last].0, options)) {
                        (display_segment(OsStr::new(&*dirs[last].1)))
                    }
                } @else {
                    @for (prefix, label) in &dirs[1..] {
                        span.cb-crumb-sep { "/" }
                        a href=(path_href(prefix, options)) { (display_segment(OsStr::new(&**label))) }
                    }
                }
            }
            span.cb-crumb-sep { "/" }
            span class="cb-current cb-reading-current" {
                (display_segment(OsStr::new(&*view.file)))
            }
            @if !collapse {
                (reading_path_more("显示完整路径", view, options))
            }
        }
    }
}

/// 阅读页文件搜索入口 (Q8, 次级): 原生 details/summary + 原生 form 提交到既有
/// `/__/search` (无 JS 可展开/提交, 不边输入边替换正文); 桌面与窄屏各一份,
/// input id 唯一 (绝不复用 `#cb-search-q`, 与浏览工具区表单互不干扰).
fn reading_search(slot: &str, options: ListingOptions) -> Markup {
    html! {
        details class=(format!("cb-reading-search {}", reading_slot_class(slot))) {
            summary class="cb-reading-action" aria-label="搜索文件" data-cb-tip="搜索文件" {
                (icon_search())
                span.cb-reading-label { "搜索" }
            }
            div class="cb-reading-popover cb-reading-search-panel" {
                form class="cb-search" action="/__/search" method="get" role="search" {
                    input type="search" name="q" id=(reading_id("search", slot))
                        placeholder="搜索文件" aria-label="搜索文件" autocomplete="off";
                    input type="hidden" name="sort" value=(sort_value(options));
                    input type="hidden" name="hidden" value=(hidden_value(options));
                }
            }
        }
    }
}

/// 阅读页"在书桌中打开" (Q6/Q13): 服务端 `hidden` — 无 JS 不出现无效入口,
/// 客户端就绪后解除. 不是浏览视图控件 (无 `data-cb-view`): 点击是真实导航.
fn reading_desk_button(slot: &str) -> Markup {
    html! {
        button type="button" class=(format!("cb-reading-action {}", reading_slot_class(slot)))
            data-cb-reading-desk id=(reading_id("desk", slot)) hidden
            aria-label="在书桌中打开" data-cb-tip="在书桌中打开" {
            (icon_desk())
            span.cb-reading-label { "在书桌中打开" }
        }
    }
}

/// 阅读页"下载原文件" (Q7): 真实链接, 原始字节 (`?download=1`) + 当前有效显示
/// 规则 (与其它导航链接同一延续语义), 无 JS 可用.
fn reading_download_link(slot: &str, encoded: &str, options: ListingOptions) -> Markup {
    let href = format!("/{encoded}?download=1&{}", listing_query(options));
    html! {
        a class=(format!("cb-reading-action {}", reading_slot_class(slot)))
            data-cb-reading-download href=(href)
            aria-label="下载原文件" data-cb-tip="下载原文件" {
            (icon_download())
            span.cb-reading-label { "下载" }
        }
    }
}

/// 阅读页"复制链接" (Q7): 服务端 `hidden` — 剪贴板就绪前不出现假操作; 失败反馈
/// 走 `[data-cb-reading-copy-fallback]` 的手动选择, 绝不显示虚假成功.
fn reading_copy_button(slot: &str) -> Markup {
    html! {
        button type="button" class=(format!("cb-reading-action {}", reading_slot_class(slot)))
            data-cb-reading-copy id=(reading_id("copy", slot)) hidden
            aria-label="复制链接" data-cb-tip="复制链接" {
            (icon_copy())
            span.cb-reading-label { "复制链接" }
        }
    }
}

/// 阅读页次级动作组 (桌面栏与窄屏"更多"菜单同一顺序): 书桌 / 搜索 / 下载 /
/// 复制链接. 下载与搜索无 JS 可用; 书桌与复制保持 hidden 直到客户端就绪.
fn reading_actions(slot: &str, encoded: &str, options: ListingOptions) -> Markup {
    html! {
        (reading_desk_button(slot))
        (reading_search(slot, options))
        (reading_download_link(slot, encoded, options))
        (reading_copy_button(slot))
    }
}

/// 窄屏"更多" (Q10): 完整可点击路径 + 完整文件名 + 全部次级动作 — 打开即看全,
/// 不依赖 hover; 原生 details 键盘/触控可达. identity 缺失时只留搜索入口.
fn reading_more(
    view: Option<&ReadingPath<'_>>,
    encoded: Option<&str>,
    options: ListingOptions,
) -> Markup {
    html! {
        details class="cb-reading-more cb-reading-mobile" {
            summary class="cb-reading-action" aria-label="更多操作" data-cb-tip="更多" {
                (icon_more())
                span.cb-reading-label { "更多" }
            }
            div class="cb-reading-popover cb-reading-more-panel" {
                @if let Some(view) = view {
                    nav class="cb-reading-more-path" aria-label="当前文件路径" {
                        (reading_path_line(view, options))
                    }
                }
                div class="cb-reading-more-actions" role="group" aria-label="文件操作" {
                    @if let Some(encoded) = encoded {
                        (reading_actions(READING_MOBILE, encoded, options))
                    } @else {
                        (reading_search(READING_MOBILE, options))
                    }
                }
            }
        }
    }
}

/// 复制反馈区 (Q7): role=status 文案 + 剪贴板失败后可手动选择的完整链接
/// (客户端填真实 location.href, 只在失败时显示; 无 JS 恒 `hidden`).
fn reading_feedback() -> Markup {
    html! {
        div class="cb-reading-feedback" {
            span class="cb-reading-status" data-cb-reading-status role="status" aria-live="polite" {}
            div class="cb-reading-copy-fallback" data-cb-reading-copy-fallback hidden {
                input class="cb-reading-copy-input" id="cb-reading-copy-fallback-input"
                    data-cb-reading-copy-fallback-input type="text" readonly value=""
                    aria-label="文件链接" autocomplete="off" spellcheck="false";
            }
        }
    }
}

/// 独立阅读页导航 (Q1–Q13): 一条 sticky 紧凑栏 — 左"所在目录", 中部面包屑 +
/// 实际文件名, 右次级动作 (书桌/搜索/下载/复制链接); 窄屏只留 所在目录 +
/// 文件名 + 更多. 所有 href 只用 canonical encoded identity, 显示只用其逐段
/// 解码 + 显示 codec; identity 缺失或非法时 fail-closed — 只留身份无关的搜索
/// 入口, 不生成任何路径/下载/书桌/复制控件 (绝不从标题重建路径).
fn reading_nav(encoded_path: Option<&str>, options: ListingOptions) -> Markup {
    let view = encoded_path.and_then(reading_path_view);
    let bar = match encoded_path.zip(view.as_ref()) {
        Some((encoded, view)) => html! {
            (reading_parent_link(encoded, options))
            (reading_crumbs(view, options))
            div class="cb-reading-actions cb-reading-desktop" role="group" aria-label="文件操作" {
                (reading_actions(READING_DESKTOP, encoded, options))
            }
            (reading_more(Some(view), Some(encoded), options))
        },
        None => html! {
            div class="cb-reading-actions cb-reading-desktop" role="group" aria-label="文件操作" {
                (reading_search(READING_DESKTOP, options))
            }
            (reading_more(None, None, options))
        },
    };
    html! {
        header class="cb-reading-nav" data-cb-reading-nav {
            div class="cb-reading-bar" { (bar) }
            (reading_feedback())
        }
    }
}

/// 文档/代码页面骨架 (独立阅读表面): 自组 `<!DOCTYPE>` / head / title / body.
/// body 已由调用方转义, 以 PreEscaped 原样嵌入, 并经 `doc_fragment` 包装
/// (恰好一次). 阅读表面不复用浏览工具区: [`reading_nav`] 只输出定位与文件动作,
/// identity 由 routes 提供 (绝不从显示标题重建), 为 None 时
/// fail-closed. no native token.
pub fn doc_page(
    title: &str,
    body: &str,
    encoded_path: Option<&str>,
    options: ListingOptions,
) -> String {
    html! {
        (DOCTYPE)
        html lang="zh-CN" {
            head {
                meta charset="utf-8";
                (tab_icons())
                meta name="viewport" content="width=device-width, initial-scale=1.0";
                title { (title) }
                // KaTeX 数学排版 (服务端渲染输出的 .katex 结构依赖此样式表与字体)
                link rel="stylesheet" href="/__/static/katex/katex.min.css";
                // 文档/代码/Office 页是独立阅读页 (渐进增强; defer)
                script src="/__/static/js/chapbook-browser.js" defer {}
            }
            body class="cb-doc-page"
                data-cb-surface="reading"
                data-cb-sort=(sort_value(options))
                data-cb-hidden=(hidden_value(options))
                data-native-path-encoded=[encoded_path]
                data-kind="file" {
                (reading_nav(encoded_path, options))
                (maud::PreEscaped(doc_fragment(body)))
            }
        }
    }
    .into_string()
}

/// 阅读页"所在目录"目标: encoded 文件 identity 去掉最后一段的父目录 + 有效显示
/// 规则; 顶层文件指向 root (`/`). 只取 encoded 切片, 不涉及显示文本.
fn parent_dir_href(encoded: &str, options: ListingOptions) -> String {
    let parent = encoded
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .unwrap_or("");
    path_href(parent, options)
}

/// pandoc 行为对齐: 文档标题块 `<header id="title-block-header"><h1 class="title">…</h1></header>`.
/// org 由渲染 handler 内联输出 (含 author/date), markdown 走此 helper.
pub fn title_header(title: &str) -> String {
    html! {
        header id="title-block-header" {
            h1 class="title" { (title) }
        }
    }
    .into_string()
}

/// TOC 条目: 标题级别 + 纯文本 + 锚点 slug.
pub struct TocEntry {
    pub level: usize,
    pub text: String,
    pub slug: String,
}

/// slug 规则: 小写; 非字母数字 -> '-'; 重复 slug 追加 -1/-2 后缀保证唯一.
/// 字母数字包含 CJK, 中文标题锚点原样保留.
/// org 与 markdown 共用此函数 — TOC 链接与正文锚点必须一一对应 (测试锁定).
pub fn slugify(raw: &str, used: &mut HashSet<String>) -> String {
    let base: String = raw
        .chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    if used.insert(base.clone()) {
        return base;
    }
    let mut n = 1;
    loop {
        let candidate = format!("{base}-{n}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

/// TOC 树的节点 (arena 式索引), 避免手工嵌套栈的边界错误.
struct TocNode<'a> {
    entry: &'a TocEntry,
    children: Vec<usize>,
}

/// 由标题列表生成嵌套 `<nav id="TOC"><ul>…</ul></nav>`, 按标题级别嵌套.
/// level > 6 按 h6 处理 (与正文标题渲染一致); max_depth 限制 TOC 深度.
/// 无条目时返回空串 (页面无 TOC, 浏览器侧不产生任何目录侧栏).
pub fn toc_html(entries: &[TocEntry], max_depth: Option<usize>) -> String {
    // 先建树 (arena 式), 再递归渲染, 避免手工嵌套栈的边界错误
    let mut nodes: Vec<TocNode> = Vec::new();
    let mut roots: Vec<usize> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for entry in entries {
        if let Some(depth) = max_depth
            && entry.level > depth
        {
            continue;
        }
        let level = entry.level.min(6);
        while let Some(&top) = stack.last() {
            if nodes[top].entry.level.min(6) < level {
                break;
            }
            stack.pop();
        }
        let idx = nodes.len();
        nodes.push(TocNode {
            entry,
            children: Vec::new(),
        });
        match stack.last() {
            Some(&parent) => nodes[parent].children.push(idx),
            None => roots.push(idx),
        }
        stack.push(idx);
    }

    if roots.is_empty() {
        return String::new();
    }
    html! {
        nav id="TOC" {
            ul {
                @for &root in &roots {
                    (toc_node(&nodes, root))
                }
            }
        }
    }
    .into_string()
}

fn toc_node(nodes: &[TocNode], idx: usize) -> Markup {
    let node = &nodes[idx];
    html! {
        li {
            a href=(format!("#{}", node.entry.slug)) { (node.entry.text) }
            @if !node.children.is_empty() {
                ul {
                    @for &child in &node.children {
                        (toc_node(nodes, child))
                    }
                }
            }
        }
    }
}

/// Org 与书籍共用的危险协议判断; ASCII 空白/control 混淆不绕过拒绝表.
/// 相对链接、fragment 与未列出的协议保持原 Org 行为, 不分配规范化字符串.
pub(crate) fn dangerous_url(url: &str) -> bool {
    let Some((scheme, _)) = url.split_once(':') else {
        return false;
    };
    let normalized = scheme
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && !b.is_ascii_control())
        .map(|b| b.to_ascii_lowercase());
    ["javascript", "vbscript", "data", "file"]
        .iter()
        .any(|blocked| normalized.clone().eq(blocked.bytes()))
}

/// 将 DOC_STYLE 注入页面 </head> 之前, 覆盖各渲染器的默认样式.
pub fn inject_doc_style(html: &str) -> String {
    match html.find("</head>") {
        Some(head_end) => {
            format!(
                "{}<style>\n{DOC_STYLE}\n</style>\n{}",
                &html[..head_end],
                &html[head_end..]
            )
        }
        None => html.to_string(),
    }
}

/// 美化 pandoc/Emacs 导出的文档 HTML 的自定义样式. 亮色/暗色自适应.
/// 独立存放于 assets/chapbook-doc.css (编辑器高亮/lint 友好), 编译期内嵌进二进制.
pub const DOC_STYLE: &str = concat!(
    include_str!("../assets/chapbook-doc.css"),
    include_str!("../assets/chapbook-desk.css")
);

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::SystemTime;

    use super::*;

    fn meta(rel: PathBuf, is_directory: bool) -> FileMeta {
        FileMeta {
            relative_to_root: rel,
            display_name: String::new(),
            is_directory,
            size: 0,
            last_modified_time: SystemTime::UNIX_EPOCH,
            last_access_time: SystemTime::UNIX_EPOCH,
            creation_time: SystemTime::UNIX_EPOCH,
        }
    }

    /// 片段 helper: 恰好一个外层 `.cb-doc` 包装, 无 doctype/head/style/body 骨架.
    #[test]
    fn doc_fragment_is_single_cb_doc_div_without_page_shell() {
        let frag = doc_fragment("<p>hi</p>");
        assert!(frag.starts_with("<div class=\"cb-doc\">"), "frag: {frag}");
        assert!(frag.ends_with("</div>"), "frag: {frag}");
        assert_eq!(
            frag.matches("<div class=\"cb-doc\">").count(),
            1,
            "frag: {frag}"
        );
        assert!(frag.contains("<p>hi</p>"), "frag: {frag}");
        assert!(!frag.contains("<!DOCTYPE"), "frag: {frag}");
        assert!(!frag.contains("<head"), "frag: {frag}");
        assert!(!frag.contains("<style"), "frag: {frag}");
        assert!(!frag.contains("<body"), "frag: {frag}");
    }

    /// 安全契约: 非 UTF-8 名称在所有条目出口都是 display-only — 名称经显示
    /// codec 出现在 bdi 中, 但不产生 anchor (更没有空 href) 与 action identity.
    #[cfg(unix)]
    #[test]
    fn non_utf8_entries_are_display_only_without_identity() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let bad = PathBuf::from(OsString::from_vec(b"\xFFbad.txt".to_vec()));
        let files = [meta(bad, false)];

        // 目录页: 行 display-only, 无空 href, 无行 identity / 行尾控制.
        // body 自身携带 root 的合法空 identity, 条目行不得再出现 identity.
        let page = dir_page(
            Path::new("/srv"),
            Path::new("/srv"),
            &files,
            ListingOptions::default(),
            None,
        )
        .into_string();
        assert!(
            page.contains("<bdi class=\"cb-name-stem\" dir=\"auto\">\\xFFbad</bdi>"),
            "page: {page}"
        );
        assert!(
            page.contains("<bdi class=\"cb-name-suffix\" dir=\"auto\">.txt</bdi>"),
            "page: {page}"
        );
        assert!(page.contains("非 UTF-8 名称（仅显示）"), "page: {page}");
        assert!(!page.contains(r#"href="""#), "page: {page}");
        assert_eq!(
            page.matches("data-native-path-encoded").count(),
            1,
            "only the body identity remains: {page}"
        );
        assert!(
            !page.contains(r#"data-cb-action="preview""#),
            "page: {page}"
        );
        assert!(!page.contains("?download=1"), "page: {page}");

        // 目录 fragment: wrapper identity 保留, 迷你条目无 anchor.
        let frag = dir_fragment(
            Path::new("/srv"),
            Path::new("/srv"),
            &files,
            ListingOptions::default(),
        );
        assert!(
            frag.contains("<bdi dir=\"auto\">\\xFFbad.txt</bdi>"),
            "frag: {frag}"
        );
        assert!(!frag.contains(r#"<a href="/"#), "frag: {frag}");
        assert_eq!(
            frag.matches("data-native-path-encoded").count(),
            1,
            "frag: {frag}"
        );

        // 搜索页: 名称 display-only, 位置链接仍保留有效显示规则.
        let result = SearchResult {
            entries: vec![meta(
                PathBuf::from(OsString::from_vec(b"dir/\xFFleaf.txt".to_vec())),
                false,
            )],
            truncated: false,
        };
        let page = search_page(
            Path::new("/srv"),
            "leaf",
            &result,
            ListingOptions {
                sort_by: SortBy {
                    column: SortColumn::Size,
                    order: SortOrder::Desc,
                },
                show_hidden: true,
            },
            None,
        )
        .into_string();
        assert!(
            page.contains("<bdi class=\"cb-name-stem\" dir=\"auto\">\\xFFleaf</bdi>"),
            "page: {page}"
        );
        assert!(
            page.contains("<bdi class=\"cb-name-suffix\" dir=\"auto\">.txt</bdi>"),
            "page: {page}"
        );
        assert!(
            page.contains(r#"<a href="/dir?sort=Size:Desc&amp;hidden=1">"#),
            "page: {page}"
        );
        assert!(!page.contains(r#"href="""#), "page: {page}");
    }

    /// codec + query 边界: RFC 3986 sub-delims 原样保留在 identity/href 中,
    /// 且行/网格 label 的 href 附加有效显示规则 (无 JS 导航不丢 hidden/sort).
    #[test]
    fn entry_links_preserve_encoded_identity_and_listing_options() {
        let options = ListingOptions {
            sort_by: SortBy {
                column: SortColumn::Size,
                order: SortOrder::Desc,
            },
            show_hidden: true,
        };
        let page = dir_page(
            Path::new("/srv"),
            Path::new("/srv"),
            &[meta(PathBuf::from("a!b$c(d)e*f.txt"), false)],
            options,
            None,
        )
        .into_string();
        assert!(
            page.contains(r#"data-native-path-encoded="a!b$c(d)e*f.txt""#),
            "page: {page}"
        );
        assert!(
            page.contains(
                r#"<a class="cb-title" href="/a!b$c(d)e*f.txt?sort=Size:Desc&amp;hidden=1">"#
            ),
            "page: {page}"
        );
        // 表头快捷入口保留同一 hidden 并携带 data-cb-sort.
        assert!(page.contains(r#"data-cb-sort="Size:Asc""#), "page: {page}");
        assert!(
            page.contains(r#"href="?sort=Size:Asc&amp;hidden=1""#),
            "page: {page}"
        );
    }

    /// root 的 fragment wrapper: encodedPath 是合法空字符串而不是属性缺失.
    #[test]
    fn dir_fragment_root_wrapper_empty_encoded_path() {
        let frag = dir_fragment(
            Path::new("/srv"),
            Path::new("/srv"),
            &[],
            ListingOptions::default(),
        );
        assert!(
            frag.contains(r#"data-native-path-encoded="""#),
            "frag: {frag}"
        );
    }

    /// identity 缺失/非法时 fail-closed: 不生成任何路径/动作控件, 只留身份无关
    /// 的搜索入口 (绝不从正文标题或显示文本重建路径).
    #[test]
    fn reading_page_without_identity_fails_closed() {
        let options = ListingOptions::default();
        for identity in [None, Some("")] {
            let page = doc_page("bad", "<p>x</p>", identity, options);
            assert!(!page.contains("data-cb-reading-parent"), "{page}");
            assert!(!page.contains("cb-reading-crumbs"), "{page}");
            assert!(!page.contains("根目录"), "{page}");
            assert!(!page.contains("?download=1"), "{page}");
            assert!(!page.contains("data-cb-reading-desk"), "{page}");
        }
    }

    /// 顶层文件: "所在目录"指向服务根; 面包屑是 root + 实际文件名.
    #[test]
    fn reading_page_root_level_file_parent_is_root() {
        let options = ListingOptions::default();
        let page = doc_page("t", "<p>x</p>", Some("file.md"), options);
        let parent = r#"data-cb-reading-parent href="/?sort=Name:Asc&amp;hidden=0""#;
        assert!(page.contains(parent), "{page}");
        assert!(page.contains("<bdi dir=\"auto\">file.md</bdi>"), "{page}");
    }

    /// 显示解码只影响显示: 逐段 `%XX` 解码后经显示 codec; href 与其累计前缀
    /// 始终是 canonical encoded 字符串 (literal `%`/`+`/Unicode 都不被误解码).
    #[test]
    fn reading_page_display_decodes_but_hrefs_stay_encoded() {
        let options = ListingOptions::default();
        let encoded = Some("a%25b/c%2Bd/%E6%8A%A5%E5%91%8A.md");
        let page = doc_page("t", "<p>x</p>", encoded, options);
        assert!(page.contains("<bdi dir=\"auto\">a%b</bdi>"), "{page}");
        assert!(page.contains("<bdi dir=\"auto\">c+d</bdi>"), "{page}");
        assert!(page.contains("<bdi dir=\"auto\">报告.md</bdi>"), "{page}");
        let first = r#"href="/a%25b?sort=Name:Asc&amp;hidden=0""#;
        let nested = r#"href="/a%25b/c%2Bd?sort=Name:Asc&amp;hidden=0""#;
        let download = r#"href="/a%25b/c%2Bd/%E6%8A%A5%E5%91%8A.md?download=1&amp;"#;
        assert!(page.contains(first), "{page}");
        assert!(page.contains(nested), "{page}");
        assert!(page.contains(download), "{page}");
        assert!(
            page.contains("download=1&amp;sort=Name:Asc&amp;hidden=0"),
            "{page}"
        );
    }

    /// 网格缩略图判定: 仅图片扩展名, 大小写不敏感; 目录/音视频/无扩展名一律 false.
    #[test]
    fn image_entry_detection_is_exact() {
        let cases: &[(&str, bool, bool)] = &[
            ("folder", true, false),
            ("a.png", false, true),
            ("b.JPG", false, true),
            ("c.webp", false, true),
            ("d.svg", false, true),
            ("v.mp4", false, false),
            ("w.MOV", false, false),
            ("s.mp3", false, false),
            ("t.flac", false, false),
            ("u.m4a", false, false),
            ("f.txt", false, false),
            ("noext", false, false),
        ];
        for (name, is_dir, expect_image) in cases {
            assert_eq!(
                is_image_entry(&meta(PathBuf::from(name), *is_dir)),
                *expect_image,
                "{name}"
            );
        }
    }

    /// 统一浏览壳: 顶栏品牌/路径/三视图/搜索/刷新/更多, 样式顺序 doc→katex→theme,
    /// 不再加载 Materialize; 列表保留表头与拆分名/类型/额外时间列, 每行菜单把
    /// 预览/书桌/定位/新标签/下载/本机打开放进原生 details.
    #[test]
    fn unified_browse_shell_has_topbar_split_names_and_item_menus() {
        let options = ListingOptions::default();
        let files = vec![
            meta(PathBuf::from("adir"), true),
            meta(PathBuf::from("a.md"), false),
            meta(PathBuf::from("img.png"), false),
        ];
        let page = dir_page(
            Path::new("/srv"),
            Path::new("/srv"),
            &files,
            options,
            Some("native-token"),
        )
        .into_string();
        assert!(page.contains(r#"class="cb-topbar""#), "{page}");
        assert!(page.contains(r#"class="cb-brand""#), "{page}");
        assert!(page.contains(r#"class="cb-path""#), "{page}");
        assert!(page.contains(r#"data-cb-view="desk""#), "{page}");
        assert!(page.contains(r#"data-cb-view="list""#), "{page}");
        assert!(page.contains(r#"data-cb-view="grid""#), "{page}");
        assert!(page.contains(r#"id="cb-search-q""#), "{page}");
        assert!(page.contains("cb-refresh"), "{page}");
        assert!(page.contains(r#"class="cb-more""#), "{page}");
        assert!(page.contains(r#"data-cb-hidden-toggle"#), "{page}");
        assert!(
            page.contains(r#"data-cb-compact-toggle"#)
                && page.contains(r#"data-cb-extra-cols-toggle"#),
            "{page}"
        );
        let doc_pos = page.find("/chapbook-doc.css").expect("doc css");
        let katex_pos = page.find("/katex.min.css").expect("katex css");
        let theme_pos = page.find("/chapbook-theme.css").expect("theme css");
        assert!(doc_pos < katex_pos && katex_pos < theme_pos, "{page}");
        assert!(!page.contains("materialize.min"), "{page}");
        // 列表行: 表头 + 名称拆分 + 类型/额外时间单元格 + eyes/menu.
        assert!(page.contains(r#"<thead>"#), "{page}");
        assert!(page.contains(r#"class="cb-name-stem""#), "{page}");
        assert!(page.contains(r#"class="cb-name-suffix""#), "{page}");
        assert!(page.contains(r#"class="cb-extra""#), "{page}");
        assert!(page.contains("cb-row-eye"), "{page}");
        assert!(page.contains(r#"class="cb-item-menu""#), "{page}");
        assert!(page.contains(r#"data-cb-action="preview""#), "{page}");
        assert!(page.contains(r#"data-cb-action="native""#), "{page}");
        assert!(page.contains(r#"target="_blank""#), "{page}");
        assert!(page.contains("download=1"), "{page}");
        assert!(
            page.contains("本机打开") && page.contains("在书桌中打开"),
            "{page}"
        );
        assert!(page.contains(">Markdown</td>"), "{page}");
        assert!(!page.contains(">../</a>"), "{page}");
        // 网格: 文件夹货架与文件货架分开, 图片走真实缩略图, 文件走纸面图标.
        assert!(
            page.contains(r#"class="cb-shelf cb-shelf-folders""#),
            "{page}"
        );
        assert!(
            page.contains(r#"class="cb-shelf cb-shelf-files""#),
            "{page}"
        );
        assert!(page.contains(r#"class="cb-folder-tile""#), "{page}");
        assert!(page.contains(r#"class="cb-papericon""#), "{page}");
        assert!(page.contains(r#"class="cb-photo""#), "{page}");
        // 两种视图都渲染, 初始只有列表可见 (网格 hidden).
        assert!(
            page.contains(r#"class="cb-view cb-view-grid" id="cb-view-grid" hidden>"#),
            "{page}"
        );
        // 预览面板独立于视图, 默认 hidden; 工具区排序 details 保留 12 个方向链接.
        assert!(
            page.contains(r#"<aside class="cb-preview" id="cb-preview" hidden"#),
            "{page}"
        );
        let sort_start = page.find(r#"<details class="cb-sort""#).expect("sort menu");
        let sort_end = sort_start
            + page[sort_start..]
                .find("</details>")
                .expect("sort menu end");
        assert_eq!(
            page[sort_start..sort_end]
                .matches(r#"data-cb-sort=""#)
                .count(),
            12,
            "{page}"
        );
    }

    /// 搜索页复用统一顶栏与列表/网格, 列表有位置列, 网格卡片有结果路径;
    /// 搜索不渲染额外访问/创建时间列, 也不渲染书桌壳.
    #[test]
    fn search_page_has_location_column_and_result_path() {
        let options = ListingOptions::default();
        let result = SearchResult {
            entries: vec![meta(PathBuf::from("adir/leaf.md"), false)],
            truncated: false,
        };
        let page = search_page(
            Path::new("/srv"),
            "leaf",
            &result,
            options,
            Some("native-token"),
        )
        .into_string();
        assert!(page.contains(r#"class="cb-topbar""#), "{page}");
        assert!(page.contains(r#"id="cb-search-q""#), "{page}");
        assert!(page.contains(r#"data-cb-view="list""#), "{page}");
        assert!(page.contains(r#"data-cb-view="grid""#), "{page}");
        assert!(!page.contains(r#"data-cb-view="desk""#), "{page}");
        assert!(
            page.contains(r#"class="cb-table cb-table-search""#),
            "{page}"
        );
        assert!(page.contains("位置"), "{page}");
        assert!(
            page.contains(r#"href="/adir?sort=Name:Asc&amp;hidden=0""#),
            "{page}"
        );
        assert!(page.contains(r#"class="cb-result-path""#), "{page}");
        assert!(!page.contains(r#"class="cb-extra""#), "{page}");
        assert!(page.contains(r#"id="cb-view-grid""#), "{page}");
        assert!(page.contains(r#"data-cb-action="native""#), "{page}");
    }
}

#[cfg(test)]
mod verify_page_tests {
    use super::*;

    #[test]
    fn initial_verify_page_structure_and_headers_markup() {
        let page = verify_page(VerifyView::Initial, "/");
        assert!(page.starts_with("<!DOCTYPE html>"));
        assert!(page.contains(r#"<html lang="zh-CN">"#));
        assert!(page.contains(r#"<meta charset="utf-8">"#));
        assert!(
            page.contains(r#"name="viewport" content="width=device-width, initial-scale=1.0""#)
        );
        assert!(page.contains("<title>客户端验证 · Chapbook</title>"));
        assert!(page.contains(r#"<body class="cb-verify">"#));
        assert!(
            page.contains(r#"<link rel="stylesheet" href="/__/static/css/chapbook-theme.css">"#)
        );
        assert!(page.contains("/__/static/brand/favicon-32.png"));
        assert!(page.contains("/__/static/brand/favicon.svg"));
        assert_eq!(page.matches("<h1>").count(), 1);
        assert!(page.contains("<h1>客户端验证</h1>"));
        assert!(page.contains(r#"<p id="intro">请向分享者索取 8 位验证码。</p>"#));
        assert!(page.contains(r#"<form method="post" action="/__/verify" enctype="application/x-www-form-urlencoded" autocomplete="off">"#));
        assert!(page.contains(r#"<input type="hidden" name="next" value="/">"#));
        assert!(page.contains(r#"<label for="code">验证码</label>"#));
        assert!(page.contains(r#"<p id="format">可含空格或连字符</p>"#));
        assert!(
            page.contains(
                r#"id="code" name="code" type="text" inputmode="numeric" enterkeyhint="go""#
            ) || page.contains("id=\"code\"")
        );
        for needle in [
            r#"inputmode="numeric""#,
            r#"enterkeyhint="go""#,
            r#"autocomplete="off""#,
            r#"autocapitalize="none""#,
            r#"spellcheck="false""#,
            " required",
            r#"placeholder="8 位数字""#,
            r#"aria-describedby="intro format source""#,
        ] {
            assert!(page.contains(needle), "missing {needle}");
        }
        assert!(!page.contains("aria-invalid"));
        assert!(!page.contains("id=\"notice\""));
        assert!(!page.contains("autofocus"));
        assert!(!page.contains("maxlength"));
        assert!(page.contains(r#"<button type="submit">验证并继续</button>"#));
        assert!(page.contains(r#"<p id="source">验证码可在主机的启动器或终端中查看。</p>"#));
        assert!(!page.contains("<script"));
        assert!(!page.contains("cb-native-open-token"));
        assert!(!page.contains("chapbook-browser.js"));
        assert!(!page.contains("/__/static/js/"));
        let order = [
            "cb-brand",
            "<h1>",
            "id=\"intro\"",
            "<form",
            "id=\"code\"",
            "type=\"submit\"",
            "id=\"source\"",
        ];
        let mut last = 0;
        for needle in order {
            let at = page.find(needle).expect(needle);
            assert!(at >= last, "{needle} out of order");
            last = at;
        }
    }

    #[test]
    fn failed_and_limited_verify_pages_carry_feedback_states() {
        let failed = verify_page(VerifyView::Failed, "/next");
        assert!(failed.contains("<title>验证未通过 · Chapbook</title>"));
        assert!(failed.contains(r#"aria-describedby="notice intro format source""#));
        assert!(failed.contains(r#"aria-invalid="true""#));
        assert!(
            failed.contains(r#"<p id="notice" role="alert">验证未通过，请核对验证码后重试。</p>"#)
        );
        assert!(failed.contains(r#"<input type="hidden" name="next" value="/next">"#));
        assert!(!failed.contains(" autofocus"));
        assert!(!failed.contains(" value=\"0"));

        let limited = verify_page(VerifyView::Limited { retry_after: 30 }, "/deep/a?x=1");
        assert!(limited.contains("<title>请稍后重试 · Chapbook</title>"));
        assert!(limited.contains(r#"aria-describedby="notice intro format source""#));
        assert!(!limited.contains("aria-invalid"));
        assert!(
            limited.contains(r#"<p id="notice" role="status">尝试次数过多，请等 30 秒再试。</p>"#)
        );
        assert!(limited.contains(r#"<input type="hidden" name="next" value="/deep/a?x=1">"#));
    }

    #[test]
    fn next_is_escaped_only_inside_hidden_attribute() {
        let next = "/a\"><b>";
        let page = verify_page(VerifyView::Initial, next);
        assert!(
            page.contains(r#"<input type="hidden" name="next" value="/a&quot;&gt;&lt;b&gt;">"#)
        );
        assert!(!page.contains("<b>"));
        assert!(!page.contains(next));
        assert!(!page.contains(&next.replace('"', "")));
        assert_eq!(page.matches("/a&quot;&gt;&lt;b&gt;").count(), 1);
    }
}
