//! 截图与视觉回归用的场景注入（仅 `launcher-snapshots` 特性）。
//!
//! 读取环境变量 `CHAPBOOK_LAUNCHER_SCENE` 设定初始页面，配合 eframe 的
//! `EFRAME_SCREENSHOT_TO` 输出与交互稿同名的场景。生产构建不包含本模块。

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use super::app::{LauncherApp, Toast};
use super::core::{Active, Config, Folder, Model, Page, RecentEntry};

fn folder(path: &str, name: &str, display: &str) -> Folder {
    Folder {
        path: PathBuf::from(path),
        name: name.to_owned(),
        display: display.to_owned(),
    }
}

fn recent(path: &str, days_ago: i64) -> RecentEntry {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    RecentEntry {
        path: path.to_owned(),
        last_opened: now - days_ago * 86_400,
    }
}

pub fn apply(model: &mut Model) {
    let Ok(scene) = std::env::var("CHAPBOOK_LAUNCHER_SCENE") else {
        return;
    };
    let scene = scene.as_str();
    let mut config = Config::default();
    match scene {
        "home_empty" => {
            model.config = Config::default();
            model.page = Page::Home;
        }
        "home_recent" | "home" => {
            config.recent = vec![
                recent("/Users/weiwen/Documents/山野手记", 0),
                recent("/Users/weiwen/Books/海边的图书馆", 1),
                recent("/Users/weiwen/notes/周会纪要", 3),
                recent("/Users/weiwen/Downloads/论文", 6),
            ];
            model.config = config;
            model.page = Page::Home;
        }
        "running_local" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.active = Some(Active {
                folder: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                lan: false,
                verify: false,
                code: None,
                port: 51234,
                local_url: "http://127.0.0.1:51234/".to_owned(),
                lan_url: None,
            });
            model.page = Page::Running;
        }
        "running_lan" => {
            config.lan = true;
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.active = Some(Active {
                folder: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                lan: true,
                verify: false,
                code: None,
                port: 51234,
                local_url: "http://127.0.0.1:51234/".to_owned(),
                lan_url: Some("http://192.168.1.23:51234/".to_owned()),
            });
            model.page = Page::Running;
        }
        "settings" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.draft = super::core::Draft {
                auto_open_browser: true,
                lan: false,
                verify: false,
                fixed_port: false,
                port: "8090".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Home;
        }
        "settings_fixed" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.draft = super::core::Draft {
                auto_open_browser: true,
                lan: false,
                verify: false,
                fixed_port: true,
                port: "8090".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Home;
        }
        "settings_invalid" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.draft = super::core::Draft {
                auto_open_browser: true,
                lan: false,
                verify: false,
                fixed_port: true,
                port: "0".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Home;
        }
        "settings_running" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.active = Some(Active {
                folder: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                lan: false,
                verify: false,
                code: None,
                port: 51234,
                local_url: "http://127.0.0.1:51234/".to_owned(),
                lan_url: None,
            });
            model.draft = super::core::Draft {
                auto_open_browser: false,
                lan: true,
                verify: false,
                fixed_port: true,
                port: "8090".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Running;
        }
        "settings_lan" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.draft = super::core::Draft {
                auto_open_browser: true,
                lan: true,
                verify: false,
                fixed_port: false,
                port: "8090".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Home;
        }
        "lan_confirm" => {
            model.page = Page::LanConfirm {
                target: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                auto_port: false,
                verify: false,
            };
        }
        "lan_confirm_verify" => {
            model.page = Page::LanConfirm {
                target: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                auto_port: false,
                verify: true,
            };
        }
        "port_error" | "error" => {
            model.page = Page::PortError {
                target: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                port: 8090,
                lan: false,
            };
        }
        "start_error" => {
            model.page = Page::StartError {
                target: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                message: "没有权限监听端口 80。请在设置中改用 1024 以上的端口，或选择自动端口。"
                    .to_owned(),
            };
        }
        "missing" => {
            model.page = Page::Missing {
                folder: folder(
                    "/Users/weiwen/Documents/旧笔记本",
                    "旧笔记本",
                    "~/Documents/旧笔记本",
                ),
            };
        }
        "runtime_error" => {
            model.page = Page::RuntimeError {
                detail: "服务运行失败：服务任务异常退出。".to_owned(),
            };
        }
        "running_local_verify" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            config.verify = true;
            model.config = config;
            model.active = Some(Active {
                folder: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                lan: false,
                verify: true,
                code: Some("02461357".to_owned()),
                port: 51234,
                local_url: "http://127.0.0.1:51234/".to_owned(),
                lan_url: None,
            });
            model.page = Page::Running;
        }
        "running_lan_verify" => {
            config.lan = true;
            config.verify = true;
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.active = Some(Active {
                folder: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                lan: true,
                verify: true,
                code: Some("02461357".to_owned()),
                port: 51234,
                local_url: "http://127.0.0.1:51234/".to_owned(),
                lan_url: Some("http://192.168.1.23:51234/".to_owned()),
            });
            model.page = Page::Running;
        }
        "running_lan_no_ip_verify" => {
            config.lan = true;
            config.verify = true;
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.active = Some(Active {
                folder: folder(
                    "/Users/weiwen/Documents/山野手记",
                    "山野手记",
                    "~/Documents/山野手记",
                ),
                lan: true,
                verify: true,
                code: Some("02461357".to_owned()),
                port: 51234,
                local_url: "http://127.0.0.1:51234/".to_owned(),
                lan_url: None,
            });
            model.page = Page::Running;
        }
        "settings_verify_off" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.draft = super::core::Draft {
                auto_open_browser: true,
                lan: true,
                verify: false,
                fixed_port: false,
                port: "8090".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Home;
        }
        "settings_verify_on" => {
            config.recent = vec![recent("/Users/weiwen/Documents/山野手记", 0)];
            model.config = config;
            model.draft = super::core::Draft {
                auto_open_browser: true,
                lan: true,
                verify: true,
                fixed_port: false,
                port: "8090".to_owned(),
            };
            model.page = Page::Settings;
            model.previous = Page::Home;
        }
        _ => {}
    }
}

pub fn apply_extras(app: &mut LauncherApp) {
    if let Ok(theme) = std::env::var("CHAPBOOK_LAUNCHER_THEME") {
        let dark = theme.eq_ignore_ascii_case("dark");
        app.theme_dark = dark;
        app.theme_override = Some(dark);
    }
    if std::env::var_os("CHAPBOOK_LAUNCHER_DRAG").is_some() {
        app.drag_forced = true;
    }
    if let Ok(toast) = std::env::var("CHAPBOOK_LAUNCHER_TOAST") {
        app.toast = Some(Toast {
            text: toast,
            until: std::time::Instant::now() + std::time::Duration::from_secs(365 * 24 * 3600),
        });
    }
}
