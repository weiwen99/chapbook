//! eframe 应用：把状态机、内嵌服务、系统集成与界面连接起来。

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use eframe::egui;
use eframe::egui::Context;

use super::assets::Assets;
use super::core::{
    Config, Effect, Folder, Intent, Model, Page, StartFailure, config_path, now_unix,
};
use super::platform;
use super::service::{self, RunningService};
use super::{fonts, ui};

pub struct Toast {
    pub text: String,
    pub until: Instant,
}

/// 最近一次复制反馈的目标（地址 / 验证码）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CopyTarget {
    Address,
    VerifyCode,
}

/// 复制反馈记录：目标与截止时刻（1.8 秒）。
#[derive(Clone, Copy, Debug)]
pub struct Copied {
    pub target: CopyTarget,
    pub until: Instant,
}

struct BrowserState {
    receiver: Option<Receiver<Result<(), String>>>,
    busy: bool,
    pub error: Option<String>,
    /// 最近一次打开尝试是否由自动打开（`Effect::OpenUrl`）发起。
    auto: bool,
}

impl BrowserState {
    fn new() -> Self {
        Self {
            receiver: None,
            busy: false,
            error: None,
            auto: false,
        }
    }

    fn poll(&mut self) {
        let Some(rx) = self.receiver.as_ref() else {
            return;
        };
        match rx.try_recv() {
            Ok(Ok(())) => {
                self.receiver = None;
                self.busy = false;
                self.error = None;
            }
            Ok(Err(err)) => {
                self.receiver = None;
                self.busy = false;
                self.error = Some(err);
            }
            Err(mpsc::TryRecvError::Empty) => {}
            Err(mpsc::TryRecvError::Disconnected) => {
                self.receiver = None;
                self.busy = false;
                self.error = Some("无法确认浏览器是否已打开".to_owned());
            }
        }
    }
}

pub struct LauncherApp {
    pub model: Model,
    pub config_path: Option<PathBuf>,
    pub assets: Assets,
    service: Option<RunningService>,
    browser: BrowserState,
    pub toast: Option<Toast>,
    pub copied: Option<Copied>,
    pub recent_scroll: f32,
    pub last_height: Option<f32>,
    pub theme_dark: bool,
    pub theme_override: Option<bool>,
    pub drag_hover: bool,
    pub drag_forced: bool,
}

/// 启动时加载配置与（可选）测试场景。
pub fn load_initial() -> (Model, Option<PathBuf>) {
    let path = config_path();
    #[cfg(feature = "launcher-snapshots")]
    let (config, path) = if std::env::var_os("CHAPBOOK_LAUNCHER_SCENE").is_some() {
        (Config::default(), None)
    } else {
        (path.as_deref().map(Config::load).unwrap_or_default(), path)
    };
    #[cfg(not(feature = "launcher-snapshots"))]
    let config = path.as_deref().map(Config::load).unwrap_or_default();
    let mut model = Model::new(config);
    apply_snapshot_scene(&mut model);
    (model, path)
}

fn apply_snapshot_scene(_model: &mut Model) {
    #[cfg(feature = "launcher-snapshots")]
    super::snapshot::apply(_model);
}

impl LauncherApp {
    pub fn new(
        cc: &eframe::CreationContext<'_>,
        model: Model,
        config_path: Option<PathBuf>,
    ) -> Self {
        let ctx = &cc.egui_ctx;
        fonts::install(ctx);
        ui::configure_style(ctx);
        let assets = Assets::load(ctx);
        let theme_dark = ctx.theme() == egui::Theme::Dark;
        #[allow(unused_mut)]
        let mut app = Self {
            model,
            config_path,
            assets,
            service: None,
            browser: BrowserState::new(),
            toast: None,
            copied: None,
            recent_scroll: 0.0,
            last_height: None,
            theme_dark,
            theme_override: None,
            drag_hover: false,
            drag_forced: false,
        };
        #[cfg(feature = "launcher-snapshots")]
        super::snapshot::apply_extras(&mut app);
        app
    }

    pub fn browser_error(&self) -> Option<(&str, bool)> {
        self.browser
            .error
            .as_deref()
            .map(|error| (error, self.browser.auto))
    }

    pub fn notify(&mut self, text: impl Into<String>) {
        self.toast = Some(Toast {
            text: text.into(),
            until: Instant::now() + Duration::from_secs(2),
        });
    }

    pub fn poll_background(&mut self) {
        self.browser.poll();
        let stopped = if let Some(service) = self.service.as_mut() {
            service.try_stopped()
        } else {
            None
        };
        if let Some(detail) = stopped {
            self.service.take();
            self.browser.error = None;
            self.copied = None;
            if !self.model.abort_service(detail.clone()) {
                self.model.page = Page::RuntimeError { detail };
            }
        }
    }

    pub fn handle_intent(&mut self, intent: Intent, ctx: &Context) {
        match intent {
            Intent::PickFolder | Intent::ReselectFolder => {
                if let Some(path) = platform::pick_folder() {
                    self.open_path(&path, ctx);
                }
            }
            Intent::OpenRecent(index) => {
                if let Some(folder) = self.model.recent_folder(index) {
                    match Folder::open(&folder.path) {
                        Ok(folder) => self.begin_start(folder, ctx),
                        Err(_) => self.model.show_missing(folder),
                    }
                }
            }
            Intent::OpenSettings => {
                if !matches!(&self.model.page, Page::Settings) {
                    self.model.open_settings();
                }
            }
            Intent::CancelSettings => self.model.cancel_settings(),
            Intent::SaveSettings => {
                if self.model.draft.valid() {
                    let was_running = self.model.active.is_some();
                    let res = self.model.save_settings();
                    if res.saved {
                        if self.save_config() {
                            self.notify(if was_running {
                                "已保存，下次启动服务时生效"
                            } else {
                                "设置已保存"
                            });
                        } else {
                            self.notify("设置仅在本次运行生效，无法写入配置目录");
                        }
                    }
                }
            }
            Intent::AllowLan => {
                let effects = self.model.allow_lan();
                self.process_effects(effects, ctx);
            }
            Intent::RetryAutoPort => {
                let effects = self.model.retry_auto_port();
                if matches!(&self.model.page, Page::LanConfirm { .. }) {
                    self.notify("已临时改用自动端口，请确认局域网访问");
                }
                self.process_effects(effects, ctx);
            }
            Intent::DismissSheet => self.model.dismiss_sheet(),
            Intent::StopService => {
                let was_running = self.model.active.is_some();
                let effects = self.model.stop_service();
                self.process_effects(effects, ctx);
                if was_running {
                    self.notify("服务已停止");
                }
            }
            Intent::OpenBrowser => {
                if let Some(active) = self.model.active.as_ref() {
                    let url = active.browser_url().to_owned();
                    self.open_browser_url(url, false, ctx);
                }
            }
            Intent::CopyAddress => {
                if let Some(active) = self.model.active.as_ref() {
                    let url = active.shown_url().to_owned();
                    ctx.copy_text(url);
                    self.copied = Some(Copied {
                        target: CopyTarget::Address,
                        until: Instant::now() + Duration::from_millis(1800),
                    });
                    self.notify("已复制地址");
                }
            }
            Intent::CopyVerifyCode => {
                if let Some(active) = self.model.active.as_ref()
                    && let Some(code) = active.code.as_deref()
                {
                    ctx.copy_text(code.replace(' ', ""));
                    self.copied = Some(Copied {
                        target: CopyTarget::VerifyCode,
                        until: Instant::now() + Duration::from_millis(1800),
                    });
                    self.notify("已复制验证码");
                }
            }
        }
    }

    pub fn open_path(&mut self, path: &Path, ctx: &Context) {
        match Folder::open(path) {
            Ok(folder) => self.begin_start(folder, ctx),
            Err(err) => {
                let folder = Folder::from_path(path);
                let message = friendly_folder_error(&err);
                self.model.page = Page::FolderError { folder, message };
            }
        }
    }

    fn begin_start(&mut self, folder: Folder, ctx: &Context) {
        let effects = self.model.request_start(folder, false, false);
        self.process_effects(effects, ctx);
    }

    fn process_effects(&mut self, effects: Vec<Effect>, ctx: &Context) {
        for effect in effects {
            match effect {
                Effect::StartService(request) => {
                    self.start_service(
                        request.folder,
                        request.lan,
                        request.port,
                        request.verify,
                        ctx,
                    );
                }
                Effect::StopService => {
                    if let Some(mut service) = self.service.take() {
                        let _ = service.stop();
                    }
                    self.browser.error = None;
                    self.copied = None;
                }
                Effect::OpenUrl(url) => {
                    self.open_browser_url(url, true, ctx);
                }
                Effect::SaveConfig => {
                    self.save_config();
                }
            }
        }
    }

    fn start_service(
        &mut self,
        folder: Folder,
        lan: bool,
        port: Option<u16>,
        verify: bool,
        ctx: &Context,
    ) {
        if let Some(mut old) = self.service.take() {
            let _ = old.stop();
        }
        self.browser.error = None;
        self.copied = None;
        let wake_ctx = ctx.clone();
        let result = service::start(folder.path.clone(), lan, port, verify, move || {
            wake_ctx.request_repaint();
        });
        match result {
            Ok(service) => {
                let port = service.port;
                let lan_ip = service.lan_ip.clone();
                let verify_code = service.verify_code.clone();
                self.service = Some(service);
                let effects =
                    self.model
                        .service_started(port, now_unix(), lan_ip.as_deref(), verify_code);
                self.process_effects(effects, ctx);
            }
            Err(failure) => {
                let failure = match failure {
                    service::StartFailure::PortInUse { port } => StartFailure::PortInUse { port },
                    service::StartFailure::Other(message) => StartFailure::Other(message),
                };
                self.model.service_failed(failure);
            }
        }
    }

    fn open_browser_url(&mut self, url: String, auto: bool, ctx: &Context) {
        if self.browser.busy {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.browser.receiver = Some(rx);
        self.browser.busy = true;
        self.browser.error = None;
        self.browser.auto = auto;
        let ctx = ctx.clone();
        let result = std::thread::Builder::new()
            .name("chapbook-browser".to_owned())
            .spawn(move || {
                let result = platform::open_url(&url).map_err(|err| err.to_string());
                let _ = tx.send(result);
                ctx.request_repaint();
            });
        if let Err(err) = result {
            self.browser.receiver = None;
            self.browser.busy = false;
            self.browser.error = Some(format!("无法启动浏览器线程：{err}"));
        }
    }

    fn save_config(&mut self) -> bool {
        let Some(path) = self.config_path.as_deref() else {
            return false;
        };
        if let Err(err) = self.model.config.save(path) {
            self.notify(format!("设置未能保存：{err}"));
            return false;
        }
        true
    }

    pub fn stop_active_service(&mut self) {
        if let Some(mut service) = self.service.take() {
            let _ = service.stop();
        }
    }

    pub fn handle_drop(&mut self, files: &[egui::DroppedFileHandle], ctx: &Context) {
        if files.len() != 1 {
            self.notify("请一次拖入一个文件夹");
            return;
        }
        if !matches!(&self.model.page, Page::Home) {
            self.notify("请先回到首页");
            return;
        }
        let path = files[0].path();
        if !path.is_dir() {
            self.notify("请一次拖入一个文件夹");
            return;
        }
        match Folder::open(path) {
            Ok(folder) => self.begin_start(folder, ctx),
            Err(err) => {
                let folder = Folder::from_path(path);
                let message = friendly_folder_error(&err);
                self.model.page = Page::FolderError { folder, message };
            }
        }
    }
}

fn friendly_folder_error(err: &std::io::Error) -> String {
    match err.kind() {
        std::io::ErrorKind::NotFound => "文件夹不存在或已被移动。".to_owned(),
        std::io::ErrorKind::PermissionDenied => "没有读取这个文件夹的权限。".to_owned(),
        std::io::ErrorKind::InvalidInput => "这个位置不是文件夹。".to_owned(),
        _ => format!("无法读取这个文件夹：{err}"),
    }
}

impl Drop for LauncherApp {
    fn drop(&mut self) {
        self.stop_active_service();
    }
}

impl eframe::App for LauncherApp {
    fn logic(&mut self, ctx: &Context, _frame: &mut eframe::Frame) {
        self.theme_dark = match self.theme_override {
            Some(dark) => dark,
            None => ctx.theme() == egui::Theme::Dark,
        };
        if ctx.input(|i| i.viewport().close_requested()) {
            self.stop_active_service();
        }
        self.poll_background();
        let dropped = ctx.input(|i| i.raw.dropped_files.clone());
        if !dropped.is_empty() {
            self.handle_drop(&dropped, ctx);
        }
        self.drag_hover = self.drag_forced || ctx.input(|i| !i.raw.hovered_files.is_empty());
        if self
            .toast
            .as_ref()
            .is_some_and(|t| Instant::now() >= t.until)
        {
            self.toast = None;
        }
        if self
            .copied
            .is_some_and(|copied| Instant::now() >= copied.until)
        {
            self.copied = None;
            ctx.request_repaint();
        }
        if let Some(toast) = self.toast.as_ref() {
            let remaining = toast.until.saturating_duration_since(Instant::now());
            if !remaining.is_zero() {
                ctx.request_repaint_after(remaining);
            }
        }
        if let Some(copied) = self.copied {
            let remaining = copied.until.saturating_duration_since(Instant::now());
            if !remaining.is_zero() {
                ctx.request_repaint_after(remaining);
            }
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        ui::render(self, ui);
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        self.stop_active_service();
    }

    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        ui::Theme::new(self.theme_dark)
            .paper
            .to_normalized_gamma_f32()
    }
}
