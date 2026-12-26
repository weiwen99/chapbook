//! 启动器状态机：配置、最近目录、页面流转与副作用请求（与图形层无关，可单测）。

use chrono::{DateTime, Datelike, Local, TimeZone, Weekday};
use serde::{Deserialize, Serialize};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_PORT: u16 = 8090;
pub const MAX_RECENT: usize = 8;

/// 启动器自己的偏好与最近目录，存在平台标准配置目录下的 `config.json`。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// 配置格式版本；当前只有 1。
    pub version: u32,
    pub auto_open_browser: bool,
    pub lan: bool,
    pub verify: bool,
    pub fixed_port: bool,
    pub port: u16,
    pub recent: Vec<RecentEntry>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 1,
            auto_open_browser: true,
            lan: false,
            verify: false,
            fixed_port: false,
            port: DEFAULT_PORT,
            recent: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentEntry {
    /// 规范化后的绝对 UTF-8 路径；非 UTF-8 路径不进入最近记录（本次运行仍可服务）。
    pub path: String,
    /// Unix 时间戳（秒）。
    pub last_opened: i64,
}

impl Config {
    /// 读取配置；缺失、损坏或版本未知时回退默认值，不阻止启动。
    pub fn load(path: &Path) -> Self {
        let Ok(bytes) = std::fs::read(path) else {
            return Self::default();
        };
        let Ok(mut config) = serde_json::from_slice::<Config>(&bytes) else {
            return Self::default();
        };
        if config.version != 1 {
            return Self::default();
        }
        config.normalize();
        config
    }

    /// 原子写入配置（同目录临时文件 + rename）；失败时返回错误由调用方提示。
    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        let mut tmp = path.as_os_str().to_os_string();
        tmp.push(format!(".{}.tmp", std::process::id()));
        let tmp = PathBuf::from(tmp);
        let mut file = std::fs::File::create(&tmp)?;
        if let Err(err) = file.write_all(&json).and_then(|()| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
        drop(file);
        if let Err(err) = std::fs::rename(&tmp, path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
        Ok(())
    }

    fn normalize(&mut self) {
        if self.port == 0 {
            self.port = DEFAULT_PORT;
        }
        // 最近目录按时间倒序、按路径去重、限制条数。
        self.recent
            .sort_by_key(|entry| std::cmp::Reverse(entry.last_opened));
        let mut seen = std::collections::HashSet::new();
        self.recent.retain(|entry| seen.insert(entry.path.clone()));
        self.recent.truncate(MAX_RECENT);
    }

    fn touch_recent(&mut self, folder: &Folder, now: i64) {
        // 配置以 JSON 文本保存；非 UTF-8 路径无法无损重开，不写入最近记录。
        let Some(path) = folder.path.to_str().map(str::to_owned) else {
            return;
        };
        self.recent.retain(|entry| entry.path != path);
        self.recent.insert(
            0,
            RecentEntry {
                path,
                last_opened: now,
            },
        );
        self.recent.truncate(MAX_RECENT);
    }
}

/// 配置文件位置：macOS Application Support / Windows %APPDATA% / Linux XDG_CONFIG_HOME。
pub fn config_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")?;
        Some(
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("Chapbook")
                .join("config.json"),
        )
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var_os("APPDATA").or_else(|| {
            std::env::var_os("USERPROFILE").map(|p| {
                PathBuf::from(p)
                    .join("AppData")
                    .join("Roaming")
                    .into_os_string()
            })
        })?;
        Some(PathBuf::from(appdata).join("Chapbook").join("config.json"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
        Some(base.join("chapbook").join("config.json"))
    }
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// 把主目录前缀缩写为 `~`（入参是已转义的显示路径）。
pub fn abbreviate_home(display: &str, home_display: &str) -> String {
    if home_display.is_empty() {
        return display.to_owned();
    }
    if display == home_display {
        return "~".to_owned();
    }
    if let Some(rest) = display.strip_prefix(home_display)
        && let Some(tail) = rest.strip_prefix('/')
    {
        return format!("~/{tail}");
    }
    display.to_owned()
}

fn display_path(path: &Path) -> String {
    let text = chapbook::meta::display_path_text(path);
    match home_dir() {
        Some(home) => abbreviate_home(&text, &chapbook::meta::display_path_text(&home)),
        None => text,
    }
}

fn name_from_display(display: &str) -> String {
    let trimmed = display.trim_end_matches('/');
    if trimmed.is_empty() || (trimmed.len() == 2 && trimmed.ends_with(':')) {
        return display.to_owned();
    }
    match trimmed.rsplit('/').next() {
        Some(last) if !last.is_empty() => last.to_owned(),
        _ => display.to_owned(),
    }
}

/// 一个可服务的文件夹：规范化路径 + 显示名 + 缩写显示路径。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    pub path: PathBuf,
    pub name: String,
    pub display: String,
}

impl Folder {
    /// 规范化并校验目录存在且可列出；失败用于“找不到”提示。
    pub fn open(path: &Path) -> io::Result<Self> {
        let canonical = path.canonicalize()?;
        if !canonical.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "不是文件夹"));
        }
        // 打开目录确认可读，避免启动后才失败。
        std::fs::read_dir(&canonical)?;
        #[cfg(windows)]
        let canonical = dunce::simplified(&canonical).to_path_buf();
        let display = display_path(&canonical);
        Ok(Self {
            name: name_from_display(&display),
            display,
            path: canonical,
        })
    }

    /// 按原始路径构造显示信息（不访问文件系统）；显示文本经统一转义。
    pub fn from_path(path: &Path) -> Self {
        let display = display_path(path);
        Self {
            name: name_from_display(&display),
            display,
            path: path.to_path_buf(),
        }
    }

    /// 仅按保存的路径构造显示信息（不访问文件系统），用于“找不到”提示。
    pub fn from_stored(path: &str) -> Self {
        Self::from_path(Path::new(path))
    }
}

/// 设置页的编辑缓冲。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Draft {
    pub auto_open_browser: bool,
    pub lan: bool,
    pub verify: bool,
    pub fixed_port: bool,
    pub port: String,
}

impl Draft {
    pub fn from_config(config: &Config) -> Self {
        Self {
            auto_open_browser: config.auto_open_browser,
            lan: config.lan,
            verify: config.verify,
            fixed_port: config.fixed_port,
            port: config.port.to_string(),
        }
    }

    pub fn port_value(&self) -> Option<u16> {
        parse_port(&self.port)
    }

    pub fn valid(&self) -> bool {
        !self.fixed_port || self.port_value().is_some()
    }
}

/// 端口输入校验：1–65535 的十进制整数（至多 5 位数字）。
pub fn parse_port(text: &str) -> Option<u16> {
    if text.is_empty() || text.len() > 5 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let value: u32 = text.parse().ok()?;
    if (1..=65535).contains(&value) {
        Some(value as u16)
    } else {
        None
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Page {
    Home,
    Running,
    Settings,
    /// 局域网启动前确认（按文件夹与本次验证选项显示警告 A/B）。
    LanConfirm {
        target: Folder,
        auto_port: bool,
        verify: bool,
    },
    /// 固定端口被占用。
    PortError {
        target: Folder,
        port: u16,
        lan: bool,
    },
    /// 其他启动失败。
    StartError {
        target: Folder,
        message: String,
    },
    /// 最近目录已不可用。
    Missing {
        folder: Folder,
    },
    /// 所选目录无法读取（已删除、权限或不是目录）。
    FolderError {
        folder: Folder,
        message: String,
    },
    /// 运行中的服务意外停止。
    RuntimeError {
        detail: String,
    },
}

impl Page {
    pub fn is_sheet(&self) -> bool {
        matches!(
            self,
            Page::LanConfirm { .. }
                | Page::PortError { .. }
                | Page::StartError { .. }
                | Page::Missing { .. }
                | Page::FolderError { .. }
                | Page::RuntimeError { .. }
        )
    }
}

/// 正在运行的本地服务（界面展示与控制所需的信息）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Active {
    pub folder: Folder,
    pub lan: bool,
    pub verify: bool,
    /// 开启验证的运行服务验证码（8 位连续数字）；`verify == false` 时恒为 `None`。
    /// 不变式：`verify == true` 蕴含 `code.is_some()`。
    pub code: Option<String>,
    pub port: u16,
    pub local_url: String,
    pub lan_url: Option<String>,
}

impl Active {
    /// 地址卡与“复制地址”使用的 URL：局域网模式优先局域网地址，找不到时回退本机地址。
    pub fn shown_url(&self) -> &str {
        if self.lan
            && let Some(url) = &self.lan_url
        {
            return url;
        }
        &self.local_url
    }

    pub fn address_label(&self) -> &'static str {
        if self.lan && self.lan_url.is_some() {
            "局域网地址"
        } else {
            "本机地址"
        }
    }

    pub fn scope_label(&self) -> &'static str {
        scope_label(self.lan, self.verify)
    }

    /// “在浏览器中打开”的 URL：仅本次开启客户端验证时走本机回环地址；
    /// 关闭时保持基线（跟随展示地址）。
    pub fn browser_url(&self) -> &str {
        if self.verify {
            &self.local_url
        } else {
            self.shown_url()
        }
    }
}

/// 范围标签：四态组合共用（首页读下次启动设置，运行页读本次服务）。
/// 局域网两种验证状态都返回局域网态标签（颜色由调用方按 `lan` 决定）。
pub fn scope_label(lan: bool, verify: bool) -> &'static str {
    match (lan, verify) {
        (false, _) => "仅限本机",
        (true, false) => "局域网 · 无密码",
        (true, true) => "局域网 · 需验证码",
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartRequest {
    pub folder: Folder,
    pub lan: bool,
    pub verify: bool,
    /// `None` 表示自动选择空闲端口。
    pub port: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    StartService(StartRequest),
    StopService,
    OpenUrl(String),
    SaveConfig,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StartFailure {
    /// 固定端口被其他程序占用。
    PortInUse {
        port: u16,
    },
    Other(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attempt {
    pub folder: Folder,
    pub lan: bool,
    pub verify: bool,
    pub auto_port: bool,
}

#[derive(Clone, Debug)]
pub struct Model {
    pub config: Config,
    pub page: Page,
    pub previous: Page,
    pub active: Option<Active>,
    pub draft: Draft,
    pub attempt: Option<Attempt>,
}

impl Model {
    pub fn new(config: Config) -> Self {
        let draft = Draft::from_config(&config);
        Self {
            config,
            page: Page::Home,
            previous: Page::Home,
            active: None,
            draft,
            attempt: None,
        }
    }

    /// 开始打开一个已验证的文件夹；局域网模式下先进入确认页。
    pub fn request_start(
        &mut self,
        folder: Folder,
        auto_port: bool,
        lan_confirmed: bool,
    ) -> Vec<Effect> {
        let verify = self.config.verify;
        if self.config.lan && !lan_confirmed {
            self.page = Page::LanConfirm {
                target: folder,
                auto_port,
                verify,
            };
            return Vec::new();
        }
        self.launch(folder, self.config.lan, auto_port, verify)
    }

    fn launch(&mut self, folder: Folder, lan: bool, auto_port: bool, verify: bool) -> Vec<Effect> {
        let port = if self.config.fixed_port && !auto_port {
            Some(self.config.port)
        } else {
            None
        };
        self.attempt = Some(Attempt {
            folder: folder.clone(),
            lan,
            verify,
            auto_port,
        });
        vec![Effect::StartService(StartRequest {
            folder,
            lan,
            verify,
            port,
        })]
    }

    /// 允许局域网访问并启动（来自 LanConfirm；验证选项固定为确认页所示值）。
    pub fn allow_lan(&mut self) -> Vec<Effect> {
        let Page::LanConfirm {
            target,
            auto_port,
            verify,
        } = self.page.clone()
        else {
            return Vec::new();
        };
        self.launch(target, true, auto_port, verify)
    }

    /// 固定端口被占用后，本次临时改用自动端口（不改保存的设置）。
    /// 与原型流程一致：重新走一次启动确认（局域网模式会再次显示确认页）。
    pub fn retry_auto_port(&mut self) -> Vec<Effect> {
        let Page::PortError { target, .. } = self.page.clone() else {
            return Vec::new();
        };
        self.request_start(target, true, false)
    }

    pub fn recent_folder(&self, index: usize) -> Option<Folder> {
        self.config
            .recent
            .get(index)
            .map(|entry| Folder::from_stored(&entry.path))
    }

    /// 最近项不可用：展示“找不到”提示页。
    pub fn show_missing(&mut self, folder: Folder) {
        self.page = Page::Missing { folder };
    }

    pub fn service_started(
        &mut self,
        port: u16,
        now: i64,
        lan_ip: Option<&str>,
        verify_code: Option<String>,
    ) -> Vec<Effect> {
        let Some(attempt) = self.attempt.take() else {
            return Vec::new();
        };
        let local_url = format!("http://127.0.0.1:{port}/");
        let lan_url = lan_ip.map(|ip| format!("http://{ip}:{port}/"));
        let verify = attempt.verify;
        let code = if verify { verify_code } else { None };
        debug_assert!(
            !verify || code.is_some(),
            "Active.verify == true requires a verification code"
        );
        let active = Active {
            folder: attempt.folder.clone(),
            lan: attempt.lan,
            verify,
            code,
            port,
            local_url,
            lan_url,
        };
        self.config.touch_recent(&attempt.folder, now);
        let mut effects = vec![Effect::SaveConfig];
        if self.config.auto_open_browser {
            effects.push(Effect::OpenUrl(active.browser_url().to_owned()));
        }
        self.active = Some(active);
        self.page = Page::Running;
        self.previous = Page::Home;
        effects
    }

    pub fn service_failed(&mut self, failure: StartFailure) {
        let Some(attempt) = self.attempt.take() else {
            return;
        };
        self.page = match failure {
            StartFailure::PortInUse { port } => Page::PortError {
                target: attempt.folder,
                port,
                lan: attempt.lan,
            },
            StartFailure::Other(message) => Page::StartError {
                target: attempt.folder,
                message,
            },
        };
    }

    /// 服务在运行中意外停止（不是用户点“停止服务”）。
    pub fn abort_service(&mut self, detail: String) -> bool {
        if self.active.take().is_some() {
            self.page = Page::RuntimeError { detail };
            self.previous = Page::Home;
            true
        } else {
            false
        }
    }

    pub fn stop_service(&mut self) -> Vec<Effect> {
        if self.active.take().is_some() {
            self.page = Page::Home;
            self.previous = Page::Home;
            vec![Effect::StopService]
        } else {
            Vec::new()
        }
    }

    pub fn open_settings(&mut self) {
        self.previous = self.page.clone();
        self.draft = Draft::from_config(&self.config);
        self.page = Page::Settings;
    }

    pub fn cancel_settings(&mut self) {
        // 从设置页返回进入前的页面；不会从运行态直接套用未保存草稿。
        let mut previous = std::mem::replace(&mut self.previous, Page::Home);
        if matches!(previous, Page::Settings) {
            previous = Page::Home;
        }
        self.page = previous;
    }

    /// 保存设置（调用方先确认 `draft.valid()`）。
    pub fn save_settings(&mut self) -> SettingsSaved {
        if !self.draft.valid() {
            return SettingsSaved {
                saved: false,
                was_running: self.active.is_some(),
            };
        }
        let was_running = self.active.is_some();
        self.config.auto_open_browser = self.draft.auto_open_browser;
        self.config.lan = self.draft.lan;
        self.config.verify = self.draft.verify;
        self.config.fixed_port = self.draft.fixed_port;
        if let Some(port) = self.draft.port_value() {
            self.config.port = port;
        }
        self.page = if was_running {
            Page::Running
        } else {
            Page::Home
        };
        self.previous = Page::Home;
        SettingsSaved {
            saved: true,
            was_running,
        }
    }

    /// 关闭任意提示页（返回首页）。
    pub fn dismiss_sheet(&mut self) {
        if self.page.is_sheet() {
            self.page = Page::Home;
            self.previous = Page::Home;
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SettingsSaved {
    pub saved: bool,
    pub was_running: bool,
}

/// 界面动作（由 UI 层产生，应用层修改 Model 并处理副作用）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    PickFolder,
    OpenRecent(usize),
    OpenSettings,
    SaveSettings,
    CancelSettings,
    AllowLan,
    RetryAutoPort,
    DismissSheet,
    ReselectFolder,
    StopService,
    OpenBrowser,
    CopyAddress,
    CopyVerifyCode,
}

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 最近目录的时间标签：今天 / 昨天 / 周一…周日 / M月D日 / YYYY年M月。
pub fn relative_day_label(last_opened: i64, now: DateTime<Local>) -> String {
    let Some(last) = Local.timestamp_opt(last_opened, 0).single() else {
        return String::new();
    };
    let last_day = last.date_naive();
    let today = now.date_naive();
    let diff = (today - last_day).num_days();
    if diff <= 0 {
        "今天".to_owned()
    } else if diff == 1 {
        "昨天".to_owned()
    } else if diff < 7 {
        match last_day.weekday() {
            Weekday::Mon => "周一",
            Weekday::Tue => "周二",
            Weekday::Wed => "周三",
            Weekday::Thu => "周四",
            Weekday::Fri => "周五",
            Weekday::Sat => "周六",
            Weekday::Sun => "周日",
        }
        .to_owned()
    } else if last.year() == now.year() {
        format!("{}月{}日", last.month(), last.day())
    } else {
        format!("{}年{}月", last.year(), last.month())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn folder(path: &str) -> Folder {
        Folder {
            path: PathBuf::from(path),
            name: name_from_display(path),
            display: path.to_owned(),
        }
    }

    #[test]
    fn config_roundtrip_and_defaults_for_missing_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("config.json");
        let mut config = Config {
            lan: true,
            fixed_port: true,
            port: 8091,
            auto_open_browser: false,
            ..Default::default()
        };
        config.recent.push(RecentEntry {
            path: "/tmp/a".into(),
            last_opened: 10,
        });
        config.save(&path).unwrap();
        assert_eq!(Config::load(&path), config);

        std::fs::write(&path, br#"{"lan":true,"port":9000}"#).unwrap();
        let loaded = Config::load(&path);
        assert!(loaded.lan);
        assert_eq!(loaded.port, 9000);
        assert_eq!(loaded.version, 1);
        assert!(loaded.auto_open_browser);
        assert!(!loaded.fixed_port);
        assert!(loaded.recent.is_empty());
    }

    #[test]
    fn corrupt_or_unknown_version_config_falls_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, b"not json").unwrap();
        assert_eq!(Config::load(&path), Config::default());
        std::fs::write(&path, br#"{"version":2,"lan":true}"#).unwrap();
        assert_eq!(Config::load(&path), Config::default());
        std::fs::write(&path, br#"{"version":1,"port":0,"recent":[{"path":"/b","lastOpened":1},{"path":"/a","lastOpened":5},{"path":"/b","lastOpened":9}]}"#).unwrap();
        let loaded = Config::load(&path);
        assert_eq!(loaded.port, DEFAULT_PORT);
        let paths: Vec<_> = loaded.recent.iter().map(|e| e.path.as_str()).collect();
        // 排序后 /b 最新的一条先保留，重复项丢弃。
        assert_eq!(paths, vec!["/b", "/a"]);
    }

    #[cfg(unix)]
    #[test]
    fn non_utf8_path_is_not_persisted_as_recent() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        let mut config = Config::default();
        let path = PathBuf::from(OsString::from_vec(b"/tmp/book-\xff".to_vec()));
        let folder = Folder {
            name: "book".to_owned(),
            display: "/tmp/book-\\xff".to_owned(),
            path,
        };
        config.touch_recent(&folder, 1);
        assert!(config.recent.is_empty());
    }

    #[test]
    fn recent_dedupe_and_limit() {
        let mut config = Config::default();
        let folder = folder("/x/y");
        for i in 0..(MAX_RECENT as i64 + 5) {
            config.touch_recent(&folder, i);
            let other = Folder {
                path: PathBuf::from(format!("/z/{i}")),
                name: format!("{i}"),
                display: format!("/z/{i}"),
            };
            config.touch_recent(&other, i);
        }
        assert_eq!(config.recent.len(), MAX_RECENT);
        assert_eq!(
            config.recent[0].path,
            format!("/z/{}", MAX_RECENT as i64 + 4)
        );
        config.touch_recent(&folder, 1000);
        assert_eq!(config.recent[0].path, "/x/y");
        assert_eq!(config.recent.iter().filter(|e| e.path == "/x/y").count(), 1);
    }

    #[test]
    fn home_abbreviation_only_matches_whole_segment() {
        assert_eq!(
            abbreviate_home("/Users/wei/Documents", "/Users/wei"),
            "~/Documents"
        );
        assert_eq!(abbreviate_home("/Users/wei", "/Users/wei"), "~");
        assert_eq!(
            abbreviate_home("/Users/wei2/x", "/Users/wei"),
            "/Users/wei2/x"
        );
        assert_eq!(abbreviate_home("/a", ""), "/a");
    }

    #[test]
    fn folder_names_and_display() {
        let f = Folder::from_stored("/Users/nobody/Documents/山野手记");
        assert_eq!(f.name, "山野手记");
        assert_eq!(Folder::from_stored("/").name, "/");
        #[cfg(windows)]
        assert_eq!(Folder::from_stored("C:\\").name, "C:/");
    }

    #[test]
    fn port_validation() {
        assert_eq!(parse_port("1"), Some(1));
        assert_eq!(parse_port("65535"), Some(65535));
        assert_eq!(parse_port("080"), Some(80));
        assert_eq!(parse_port("0"), None);
        assert_eq!(parse_port("65536"), None);
        assert_eq!(parse_port(""), None);
        assert_eq!(parse_port("80a"), None);
        assert_eq!(parse_port(" 80"), None);
        assert_eq!(parse_port("123456"), None);
        let mut draft = Draft::from_config(&Config::default());
        assert!(draft.valid());
        draft.fixed_port = true;
        draft.port = "0".into();
        assert!(!draft.valid());
    }

    #[test]
    fn local_start_flow() {
        let mut model = Model::new(Config::default());
        let f = folder("/tmp/book");
        let fx = model.request_start(f.clone(), false, false);
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f.clone(),
                lan: false,
                verify: false,
                port: None,
            })]
        );
        let fx = model.service_started(51234, 100, None, None);
        assert_eq!(model.page, Page::Running);
        let active = model.active.as_ref().unwrap();
        assert_eq!(active.folder, f);
        assert_eq!(active.shown_url(), "http://127.0.0.1:51234/");
        assert_eq!(active.address_label(), "本机地址");
        assert!(model.config.recent[0].path.ends_with("/tmp/book"));
        assert_eq!(
            fx,
            vec![
                Effect::SaveConfig,
                Effect::OpenUrl("http://127.0.0.1:51234/".into())
            ]
        );
    }

    #[test]
    fn auto_open_disabled_skips_browser_effect() {
        let config = Config {
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        model.request_start(folder("/tmp/book"), false, false);
        let fx = model.service_started(40000, 1, None, None);
        assert_eq!(fx, vec![Effect::SaveConfig]);
    }

    #[test]
    fn lan_start_requires_confirmation_then_shows_lan_url() {
        let config = Config {
            lan: true,
            ..Default::default()
        };
        let mut model = Model::new(config);
        let f = folder("/tmp/book");
        let fx = model.request_start(f.clone(), false, false);
        assert!(fx.is_empty());
        assert_eq!(
            model.page,
            Page::LanConfirm {
                target: f.clone(),
                auto_port: false,
                verify: false
            }
        );
        let fx = model.allow_lan();
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f,
                lan: true,
                verify: false,
                port: None,
            })]
        );
        let fx = model.service_started(52143, 5, Some("192.168.1.24"), None);
        let active = model.active.as_ref().unwrap();
        assert_eq!(active.shown_url(), "http://192.168.1.24:52143/");
        assert_eq!(active.address_label(), "局域网地址");
        assert_eq!(
            fx,
            vec![
                Effect::SaveConfig,
                Effect::OpenUrl("http://192.168.1.24:52143/".into())
            ]
        );
    }

    #[test]
    fn lan_without_ip_falls_back_to_local_address() {
        let config = Config {
            lan: true,
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        model.request_start(folder("/tmp/book"), false, true);
        model.service_started(52143, 5, None, None);
        let active = model.active.as_ref().unwrap();
        assert!(active.lan);
        assert_eq!(active.address_label(), "本机地址");
        assert_eq!(active.shown_url(), "http://127.0.0.1:52143/");
    }

    #[test]
    fn fixed_port_conflict_and_auto_retry() {
        let config = Config {
            fixed_port: true,
            port: 8080,
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        let f = folder("/tmp/book");
        let fx = model.request_start(f.clone(), false, false);
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f.clone(),
                lan: false,
                verify: false,
                port: Some(8080),
            })]
        );
        model.service_failed(StartFailure::PortInUse { port: 8080 });
        assert_eq!(
            model.page,
            Page::PortError {
                target: f.clone(),
                port: 8080,
                lan: false
            }
        );
        let fx = model.retry_auto_port();
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f,
                lan: false,
                verify: false,
                port: None,
            })]
        );
        // 临时自动端口不修改保存的固定端口设置。
        model.service_started(40001, 9, None, None);
        assert!(model.config.fixed_port);
        assert_eq!(model.config.port, 8080);
    }

    #[test]
    fn lan_port_retry_reconfirms_before_starting() {
        let config = Config {
            lan: true,
            fixed_port: true,
            port: 8080,
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        let f = folder("/tmp/book");
        model.request_start(f.clone(), false, false);
        assert!(matches!(model.page, Page::LanConfirm { .. }));
        let fx = model.allow_lan();
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f.clone(),
                lan: true,
                verify: false,
                port: Some(8080),
            })]
        );
        model.service_failed(StartFailure::PortInUse { port: 8080 });
        let fx = model.retry_auto_port();
        assert!(fx.is_empty());
        assert_eq!(
            model.page,
            Page::LanConfirm {
                target: f.clone(),
                auto_port: true,
                verify: false
            }
        );
        let fx = model.allow_lan();
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f,
                lan: true,
                verify: false,
                port: None,
            })]
        );
    }

    #[test]
    fn other_start_failure_shows_message_page() {
        let mut model = Model::new(Config::default());
        let f = folder("/tmp/book");
        model.request_start(f.clone(), false, false);
        model.service_failed(StartFailure::Other("boom".into()));
        assert_eq!(
            model.page,
            Page::StartError {
                target: f,
                message: "boom".into()
            }
        );
        model.dismiss_sheet();
        assert_eq!(model.page, Page::Home);
    }

    #[test]
    fn settings_mutations_only_apply_on_save_and_keep_running_page() {
        let mut model = Model::new(Config::default());
        let f = folder("/tmp/book");
        model.request_start(f, false, false);
        model.service_started(40000, 1, None, None);
        model.open_settings();
        assert_eq!(model.page, Page::Settings);
        model.draft.lan = true;
        model.draft.fixed_port = true;
        model.draft.port = "8090".into();
        model.draft.auto_open_browser = false;
        // 取消不改配置，返回运行页。
        model.cancel_settings();
        assert_eq!(model.page, Page::Running);
        assert!(!model.config.lan);
        assert!(model.config.auto_open_browser);

        model.open_settings();
        model.draft.lan = true;
        model.draft.fixed_port = true;
        model.draft.port = "9000".into();
        model.draft.auto_open_browser = false;
        let res = model.save_settings();
        assert_eq!(
            res,
            SettingsSaved {
                saved: true,
                was_running: true
            }
        );
        assert_eq!(model.page, Page::Running);
        assert!(model.config.lan);
        assert!(model.config.fixed_port);
        assert_eq!(model.config.port, 9000);
        assert!(!model.config.auto_open_browser);
        // 当前运行中的局域网标志不变（下次启动生效）。
        assert!(!model.active.as_ref().unwrap().lan);
    }

    #[test]
    fn invalid_settings_are_not_saved() {
        let mut model = Model::new(Config::default());
        model.open_settings();
        model.draft.fixed_port = true;
        model.draft.port = "99999".into();
        let res = model.save_settings();
        assert!(!res.saved);
        assert_eq!(model.page, Page::Settings);
        assert!(!model.config.fixed_port);
    }

    #[test]
    fn cancel_settings_returns_to_originating_sheet() {
        let mut model = Model::new(Config::default());
        let f = folder("/tmp/book");
        model.request_start(f.clone(), false, false);
        model.service_failed(StartFailure::PortInUse { port: 8080 });
        let error_page = model.page.clone();
        model.open_settings();
        assert_eq!(model.page, Page::Settings);
        model.cancel_settings();
        assert_eq!(model.page, error_page);
    }

    #[test]
    fn stop_and_abort_return_home() {
        let mut model = Model::new(Config::default());
        model.request_start(folder("/tmp/book"), false, false);
        model.service_started(40000, 1, None, None);
        assert_eq!(model.stop_service(), vec![Effect::StopService]);
        assert_eq!(model.page, Page::Home);
        assert!(model.active.is_none());

        model.request_start(folder("/tmp/book"), false, false);
        model.service_started(40000, 1, None, None);
        assert!(model.abort_service("boom".into()));
        assert_eq!(
            model.page,
            Page::RuntimeError {
                detail: "boom".into()
            }
        );
        assert!(!model.abort_service("again".into()));
        model.dismiss_sheet();
        assert_eq!(model.page, Page::Home);
    }

    #[test]
    fn missing_folder_page_keeps_path_for_display() {
        let mut model = Model::new(Config::default());
        model.show_missing(Folder::from_stored("/tmp/design"));
        match &model.page {
            Page::Missing { folder } => {
                assert_eq!(folder.name, "design");
                assert!(folder.display.ends_with("/tmp/design"));
            }
            other => panic!("unexpected page {other:?}"),
        }
        model.dismiss_sheet();
        assert_eq!(model.page, Page::Home);
    }

    #[test]
    fn relative_day_labels() {
        let now = Local.with_ymd_and_hms(2026, 12, 22, 15, 0, 0).unwrap();
        let ts = |y, m, d| {
            Local
                .with_ymd_and_hms(y, m, d, 8, 0, 0)
                .unwrap()
                .timestamp()
        };
        assert_eq!(relative_day_label(ts(2026, 12, 22), now), "今天");
        assert_eq!(relative_day_label(ts(2026, 12, 21), now), "昨天");
        assert_eq!(relative_day_label(ts(2026, 12, 20), now), "周日");
        assert_eq!(relative_day_label(ts(2026, 12, 18), now), "周五");
        assert_eq!(relative_day_label(ts(2026, 12, 10), now), "12月10日");
        assert_eq!(relative_day_label(ts(2025, 12, 10), now), "2025年12月");
        // 未来时间按“今天”处理。
        assert_eq!(relative_day_label(ts(2026, 12, 24), now), "今天");
    }

    #[test]
    fn config_verify_roundtrip_and_missing_field_defaults_false() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let config = Config {
            verify: true,
            ..Default::default()
        };
        config.save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"verify\": true"), "{text}");
        assert!(Config::load(&path).verify);
        std::fs::write(&path, br#"{"lan":true,"port":9000}"#).unwrap();
        let loaded = Config::load(&path);
        assert!(!loaded.verify);
        assert_eq!(loaded.version, 1);
    }

    #[test]
    fn draft_verify_initializes_from_config_and_saves_boolean() {
        let config = Config {
            verify: true,
            ..Default::default()
        };
        let mut model = Model::new(config);
        assert!(model.draft.verify);
        model.open_settings();
        let draft = Draft::from_config(&model.config);
        assert!(draft.verify);
        model.draft.verify = false;
        let saved = model.save_settings();
        assert!(saved.saved);
        assert!(!model.config.verify);
        // 运行中保存同样写入偏好，但不改变当前 Active 的旧状态。
    }

    #[test]
    fn scope_label_covers_four_states() {
        assert_eq!(scope_label(false, false), "仅限本机");
        assert_eq!(scope_label(false, true), "仅限本机");
        assert_eq!(scope_label(true, false), "局域网 · 无密码");
        assert_eq!(scope_label(true, true), "局域网 · 需验证码");
        let active = Active {
            folder: folder("/tmp/book"),
            lan: true,
            verify: true,
            code: Some("02461357".into()),
            port: 52143,
            local_url: "http://127.0.0.1:52143/".into(),
            lan_url: None,
        };
        assert_eq!(active.scope_label(), "局域网 · 需验证码");
        assert!(active.lan);
    }

    #[test]
    fn browser_url_uses_local_url_when_verify_enabled() {
        let base = Active {
            folder: folder("/tmp/book"),
            lan: true,
            verify: true,
            code: Some("02461357".into()),
            port: 52143,
            local_url: "http://127.0.0.1:52143/".into(),
            lan_url: Some("http://192.168.1.24:52143/".into()),
        };
        assert_eq!(base.browser_url(), "http://127.0.0.1:52143/");
        assert_eq!(base.shown_url(), "http://192.168.1.24:52143/");
        let no_verify = Active {
            verify: false,
            code: None,
            ..base.clone()
        };
        assert_eq!(no_verify.browser_url(), "http://192.168.1.24:52143/");
        let local = Active {
            folder: folder("/tmp/book"),
            lan: false,
            verify: true,
            code: Some("02461357".into()),
            port: 52143,
            local_url: "http://127.0.0.1:52143/".into(),
            lan_url: None,
        };
        assert_eq!(local.browser_url(), "http://127.0.0.1:52143/");
        assert_eq!(local.scope_label(), "仅限本机");
    }

    #[test]
    fn request_start_lan_confirm_and_attempt_fix_verify() {
        let config = Config {
            lan: true,
            verify: true,
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        let f = folder("/tmp/book");
        let fx = model.request_start(f.clone(), false, false);
        assert!(fx.is_empty());
        assert_eq!(
            model.page,
            Page::LanConfirm {
                target: f.clone(),
                auto_port: false,
                verify: true,
            }
        );
        // 确认期间改设置（模拟草稿保存到 config）不影响已进入的确认页固定值。
        model.config.verify = false;
        let fx = model.allow_lan();
        assert_eq!(
            fx,
            vec![Effect::StartService(StartRequest {
                folder: f,
                lan: true,
                verify: true,
                port: None,
            })]
        );
        assert!(model.attempt.as_ref().unwrap().verify);
    }

    #[test]
    fn service_started_fills_verify_and_code() {
        let config = Config {
            verify: true,
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        model.request_start(folder("/tmp/book"), false, false);
        // 启动期间改设置不影响本次 Attempt；Active 仍按本次启动的选项与码。
        model.config.verify = false;
        model.service_started(40000, 1, None, Some("02461357".into()));
        let active = model.active.as_ref().unwrap();
        assert!(active.verify);
        assert_eq!(active.code.as_deref(), Some("02461357"));

        let mut plain = Model::new(Config::default());
        plain.request_start(folder("/tmp/book"), false, false);
        plain.service_started(40000, 1, None, Some("02461357".into()));
        let active = plain.active.as_ref().unwrap();
        assert!(!active.verify);
        assert_eq!(active.code, None);
    }

    #[test]
    fn saving_settings_while_running_keeps_active_verify_and_code() {
        let config = Config {
            verify: true,
            auto_open_browser: false,
            ..Default::default()
        };
        let mut model = Model::new(config);
        model.request_start(folder("/tmp/book"), false, false);
        model.service_started(40000, 1, None, Some("02461357".into()));
        model.open_settings();
        model.draft.verify = false;
        let saved = model.save_settings();
        assert!(saved.saved);
        assert!(!model.config.verify);
        let active = model.active.as_ref().unwrap();
        assert!(active.verify);
        assert_eq!(active.code.as_deref(), Some("02461357"));
        assert_eq!(active.scope_label(), "仅限本机");
    }
}
