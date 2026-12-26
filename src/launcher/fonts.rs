//! 启动器界面字体：按字重从系统字体中挑选拉丁与中日韩字形，组成 egui 字体族。
//!
//! egui 的 `FontId` 不带字重，所以为 Regular / Medium / SemiBold / Bold 各建一个
//! 命名族，每族依次放拉丁与 CJK 字体。Linux 上不依赖 libfontconfig：从字体目录读取
//! 候选文件，用 fontique 注册后查询；这样 musl 静态二进制在 NixOS 等没有全局
//! library 搜索路径的系统上也能找到系统字体。

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
use std::path::{Path, PathBuf};
use std::sync::Arc;

use eframe::egui;
use eframe::egui::{FontData, FontDefinitions, FontFamily};
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
use fontique::Blob;
use fontique::{
    Attributes, Collection, CollectionOptions, FontStyle, FontWeight, FontWidth, QueryFamily,
    QueryFont, SourceCache, SourceCacheOptions,
};

pub const FAMILY_MEDIUM: &str = "chapbook-medium";
pub const FAMILY_SEMIBOLD: &str = "chapbook-semibold";
pub const FAMILY_BOLD: &str = "chapbook-bold";
pub const FAMILY_MONO_SEMIBOLD: &str = "chapbook-mono-semibold";

pub fn semibold() -> FontFamily {
    FontFamily::Name(FAMILY_SEMIBOLD.into())
}

pub fn regular() -> FontFamily {
    FontFamily::Proportional
}

pub fn mono() -> FontFamily {
    FontFamily::Monospace
}

pub fn mono_semibold() -> FontFamily {
    FontFamily::Name(FAMILY_MONO_SEMIBOLD.into())
}

struct WeightSpec {
    weight: f32,
    latin: &'static [&'static str],
    cjk: &'static [&'static str],
    family: Option<&'static str>,
}

#[cfg(target_os = "macos")]
fn weight_specs() -> [WeightSpec; 4] {
    const LATIN: &[&str] = &["Helvetica Neue", "Helvetica", "Arial"];
    const CJK: &[&str] = &[
        "PingFang SC",
        "PingFang HK",
        "Hiragino Sans GB",
        "Songti SC",
    ];
    [
        WeightSpec {
            weight: 400.0,
            latin: LATIN,
            cjk: CJK,
            family: None,
        },
        WeightSpec {
            weight: 500.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_MEDIUM),
        },
        WeightSpec {
            weight: 600.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_SEMIBOLD),
        },
        WeightSpec {
            weight: 700.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_BOLD),
        },
    ]
}

#[cfg(target_os = "windows")]
fn weight_specs() -> [WeightSpec; 4] {
    const LATIN: &[&str] = &["Segoe UI", "Arial", "Tahoma"];
    const CJK: &[&str] = &[
        "Microsoft YaHei UI",
        "Microsoft YaHei",
        "DengXian",
        "SimSun",
    ];
    [
        WeightSpec {
            weight: 400.0,
            latin: LATIN,
            cjk: CJK,
            family: None,
        },
        WeightSpec {
            weight: 500.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_MEDIUM),
        },
        WeightSpec {
            weight: 600.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_SEMIBOLD),
        },
        WeightSpec {
            weight: 700.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_BOLD),
        },
    ]
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn weight_specs() -> [WeightSpec; 4] {
    const LATIN: &[&str] = &[
        "MiSans",
        "Noto Sans",
        "DejaVu Sans",
        "Liberation Sans",
        "Ubuntu",
        "Roboto",
        "Cantarell",
        "FreeSans",
    ];
    const CJK: &[&str] = &[
        "MiSans",
        "Noto Sans SC",
        "Noto Sans CJK SC",
        "Source Han Sans SC",
        "Source Han Sans CN",
        "Microsoft YaHei",
        "WenQuanYi Micro Hei",
        "WenQuanYi Zen Hei",
        "Droid Sans Fallback",
        "Noto Sans CJK TC",
        "AR PL UMing CN",
        "SimHei",
    ];
    [
        WeightSpec {
            weight: 400.0,
            latin: LATIN,
            cjk: CJK,
            family: None,
        },
        WeightSpec {
            weight: 500.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_MEDIUM),
        },
        WeightSpec {
            weight: 600.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_SEMIBOLD),
        },
        WeightSpec {
            weight: 700.0,
            latin: LATIN,
            cjk: CJK,
            family: Some(FAMILY_BOLD),
        },
    ]
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn mono_candidates() -> &'static [&'static str] {
    &[
        "DejaVu Sans Mono",
        "Noto Sans Mono",
        "Liberation Mono",
        "Ubuntu Mono",
        "Noto Sans Mono CJK SC",
    ]
}

#[cfg(target_os = "macos")]
fn mono_candidates() -> &'static [&'static str] {
    &["Menlo", "SF Mono", "Monaco", "Courier New"]
}

#[cfg(target_os = "windows")]
fn mono_candidates() -> &'static [&'static str] {
    &["Cascadia Mono", "Consolas", "Courier New"]
}

struct FaceRegistry<'a> {
    definitions: &'a mut FontDefinitions,
    used: std::collections::HashMap<(u64, u32), String>,
    next_id: usize,
}

impl FaceRegistry<'_> {
    fn register(&mut self, role: &str, font: QueryFont) -> Option<String> {
        let key = (font.blob.id(), font.index);
        if let Some(existing) = self.used.get(&key) {
            return Some(existing.clone());
        }
        let (blob, _blob_id) = font.blob.into_raw_parts();
        let data = FontData::from_blob(blob, font.index);
        self.next_id += 1;
        let name = format!("chapbook-{role}-{}", self.next_id);
        self.definitions
            .font_data
            .insert(name.clone(), Arc::new(data));
        self.used.insert(key, name.clone());
        Some(name)
    }
}

fn query_best(
    collection: &mut Collection,
    cache: &mut SourceCache,
    candidates: &[&str],
    weight: f32,
) -> Option<QueryFont> {
    for name in candidates {
        if collection.family_id(name).is_none() {
            continue;
        }
        let mut query = collection.query(cache);
        query.set_families([QueryFamily::Named(name)]);
        query.set_attributes(Attributes::new(
            FontWidth::NORMAL,
            FontStyle::Normal,
            FontWeight::new(weight),
        ));
        if let Some(font) = query.first_available_font() {
            return Some(font);
        }
    }
    None
}

/// 安装字体定义到 egui；必须在创建界面之前调用一次。
pub fn install(ctx: &egui::Context) {
    let mut definitions = FontDefinitions::default();
    // 内置字体留作最后的缺字/emoji 兜底，但比例族与等宽族由系统字体接管。
    let default_fallbacks: Vec<String> = definitions
        .font_data
        .keys()
        .filter(|name| !matches!(name.as_str(), "Ubuntu-Light" | "Hack"))
        .cloned()
        .collect();

    let (mut collection, mut cache) = new_collection();
    let mut registry = FaceRegistry {
        definitions: &mut definitions,
        used: std::collections::HashMap::new(),
        next_id: 0,
    };

    for spec in weight_specs() {
        let mut chain = Vec::new();
        if let Some(font) = query_best(&mut collection, &mut cache, spec.latin, spec.weight)
            && let Some(name) = registry.register("latin", font)
        {
            chain.push(name);
        }
        if let Some(name) = query_best(&mut collection, &mut cache, spec.cjk, spec.weight)
            .and_then(|font| registry.register("cjk", font))
            && !chain.contains(&name)
        {
            chain.push(name);
        }
        if chain.is_empty() && registry.definitions.font_data.contains_key("Ubuntu-Light") {
            chain.push("Ubuntu-Light".to_owned());
        }
        chain.extend(default_fallbacks.iter().cloned());
        let family = spec
            .family
            .map(|name| FontFamily::Name(name.into()))
            .unwrap_or(FontFamily::Proportional);
        registry.definitions.families.insert(family, chain);
    }

    // 等宽族：地址文本使用；CJK 回退到常规中文，避免路径字符显示成豆腐块。
    let mut mono_chain = Vec::new();
    if let Some(font) = query_best(&mut collection, &mut cache, mono_candidates(), 400.0)
        && let Some(name) = registry.register("mono", font)
    {
        mono_chain.push(name);
    }
    if let Some(name) = query_best(&mut collection, &mut cache, weight_specs()[0].cjk, 400.0)
        .and_then(|font| registry.register("mono-cjk", font))
        && !mono_chain.contains(&name)
    {
        mono_chain.push(name);
    }
    if mono_chain.is_empty() && registry.definitions.font_data.contains_key("Hack") {
        mono_chain.push("Hack".to_owned());
    }
    mono_chain.extend(default_fallbacks.iter().cloned());
    registry
        .definitions
        .families
        .insert(FontFamily::Monospace, mono_chain.clone());

    // 验证码行使用等宽半粗体：系统等宽字体按 600 字重挑选，缺字时回退常规等宽链。
    let mut mono_semibold_chain = Vec::new();
    if let Some(font) = query_best(&mut collection, &mut cache, mono_candidates(), 600.0)
        && let Some(name) = registry.register("mono-semibold", font)
    {
        mono_semibold_chain.push(name);
    }
    if mono_semibold_chain.is_empty() {
        mono_semibold_chain = mono_chain;
    } else {
        mono_semibold_chain.extend(mono_chain);
    }
    registry.definitions.families.insert(
        FontFamily::Name(FAMILY_MONO_SEMIBOLD.into()),
        mono_semibold_chain,
    );

    // 保留 egui 默认可能需要的其他族（如果有），然后交给 egui。
    ctx.set_fonts(definitions);
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn new_collection() -> (Collection, SourceCache) {
    let collection = Collection::new(CollectionOptions {
        shared: false,
        system_fonts: true,
    });
    let cache = SourceCache::new(SourceCacheOptions::default());
    (collection, cache)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn new_collection() -> (Collection, SourceCache) {
    let mut collection = Collection::new(CollectionOptions {
        shared: false,
        system_fonts: false,
    });
    let mut loaded: usize = 0;
    for path in linux_font_files() {
        if loaded >= MAX_FONT_BYTES {
            break;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if bytes.len() < 12 {
            continue;
        }
        loaded += bytes.len();
        let blob: Blob<u8> = bytes.into();
        collection.register_fonts(blob, None);
    }
    let cache = SourceCache::new(SourceCacheOptions::default());
    (collection, cache)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn linux_font_files() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(home) = &home {
        dirs.push(home.join(".local").join("share").join("fonts"));
        dirs.push(home.join(".fonts"));
    }
    if let Ok(data_home) = std::env::var("XDG_DATA_HOME") {
        dirs.push(PathBuf::from(data_home).join("fonts"));
    }
    if let Ok(conf) = std::fs::read_to_string("/etc/fonts/fonts.conf") {
        dirs.extend(parse_fontconfig_dirs(&conf, home.as_deref()));
    }
    dirs.extend(
        [
            "/usr/share/fonts",
            "/usr/local/share/fonts",
            "/run/current-system/sw/share/fonts",
            "/run/current-system/sw/share/X11/fonts",
        ]
        .into_iter()
        .map(PathBuf::from),
    );
    let mut seen = std::collections::HashSet::new();
    let mut files = Vec::new();
    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        let canonical = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if !seen.insert(canonical) {
            continue;
        }
        collect_files(&dir, 0, &mut files, MAX_FONT_CANDIDATES);
    }
    files.sort_by_key(|path| font_file_priority(path));
    files.truncate(MAX_FONT_FILES);
    files
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const MAX_FONT_FILES: usize = 120;
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const MAX_FONT_CANDIDATES: usize = 800;
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const MAX_FONT_BYTES: usize = 192 * 1024 * 1024;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn parse_fontconfig_dirs(conf: &str, home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for chunk in conf.split("<dir").skip(1) {
        let Some(gt) = chunk.find('>') else {
            continue;
        };
        let attrs = &chunk[..gt];
        let Some(end) = chunk.find("</dir>") else {
            continue;
        };
        let value = chunk[gt + 1..end].trim();
        if value.is_empty() {
            continue;
        }
        if attrs.contains("prefix=\"xdg\"") {
            let base = std::env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .or_else(|| home.map(|h| h.join(".local").join("share")));
            if let Some(base) = base {
                out.push(base.join(value));
            }
        } else {
            out.push(PathBuf::from(value));
        }
    }
    out
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn collect_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>, budget: usize) {
    if depth > 5 || out.len() >= budget {
        return;
    }
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        if out.len() >= budget {
            break;
        }
        let path = entry.path();
        // 跟随符号链接读取目标元数据：NixOS 的字体目录由指向 /nix/store 的
        // 符号链接组成，DirEntry::metadata 不跟随链接会把全部系统字体跳过。
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            collect_files(&path, depth + 1, out, budget);
        } else if meta.is_file() && is_font_candidate(&path) {
            let canonical = std::fs::canonicalize(&path).unwrap_or(path);
            if !out.contains(&canonical) {
                out.push(canonical);
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn is_font_candidate(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    if !matches!(ext.as_deref(), Some("ttf" | "otf" | "ttc" | "otc")) {
        return false;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    const TOKENS: &[&str] = &[
        "notosans",
        "notoserif",
        "sourcehan",
        "sourcesans",
        "sourceserif",
        "dejavu",
        "liberation",
        "ubuntu",
        "roboto",
        "cantarell",
        "freesans",
        "freeserif",
        "misans",
        "msyh",
        "yahei",
        "simsun",
        "simhei",
        "wqy",
        "wenquanyi",
        "droid",
        "arphic",
        "uming",
        "ukai",
        "pingfang",
        "hiragino",
    ];
    TOKENS.iter().any(|token| name.contains(token))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn font_file_priority(path: &Path) -> u8 {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if name.contains("notosanscjk")
        || name.contains("notosanssc")
        || name.contains("misans")
        || name.contains("msyh")
        || name.contains("yahei")
        || name.contains("dejavusans")
        || name.contains("liberationsans")
    {
        0
    } else if name.contains("notosans-") || name.contains("notosans[") || name.contains("notosans.")
    {
        1
    } else if name.contains("cjk")
        || name.contains("wenquan")
        || name.contains("wqy")
        || name.contains("droid")
        || name.contains("sourcehan")
    {
        2
    } else if name.contains("dejavu")
        || name.contains("noto")
        || name.contains("ubuntu")
        || name.contains("roboto")
        || name.contains("liberation")
    {
        3
    } else {
        4
    }
}

#[cfg(all(test, not(any(target_os = "macos", target_os = "windows"))))]
mod tests {
    use super::*;

    #[test]
    fn collect_files_follows_symlinked_entries() {
        let root = std::env::temp_dir().join(format!("chapbook-fonts-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let real_dir = root.join("real");
        let scan_dir = root.join("scan");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::create_dir_all(&scan_dir).unwrap();
        let real_font = real_dir.join("NotoSansCJK-Regular.ttc");
        std::fs::write(&real_font, b"fake-font-data").unwrap();
        // 文件符号链接（NixOS /run/current-system/sw/share/X11/fonts 的形态）。
        std::os::unix::fs::symlink(&real_font, scan_dir.join("NotoSansCJK-Regular.ttc")).unwrap();
        // 目录符号链接同样跟随，且与上面的文件符号链接按 canonicalize 去重。
        std::os::unix::fs::symlink(&real_dir, scan_dir.join("linked")).unwrap();

        let mut out = Vec::new();
        collect_files(&scan_dir, 0, &mut out, MAX_FONT_CANDIDATES);

        let canonical = std::fs::canonicalize(&real_font).unwrap();
        assert_eq!(out, vec![canonical]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
