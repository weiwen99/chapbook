#![cfg_attr(windows, windows_subsystem = "windows")]

mod app;
mod assets;
mod core;
mod fonts;
mod platform;
mod service;
#[cfg(feature = "launcher-snapshots")]
mod snapshot;
mod ui;

use app::{LauncherApp, load_initial};

fn main() -> eframe::Result<()> {
    let (model, config_path) = load_initial();
    let initial_height = ui::initial_height_for_model(&model, cfg!(target_os = "macos"));
    let mut viewport = eframe::egui::ViewportBuilder::default()
        .with_title("Chapbook")
        .with_app_id("chapbook-launcher")
        .with_inner_size([ui::WIDTH, initial_height])
        .with_min_inner_size([ui::WIDTH, 1.0])
        .with_max_inner_size([ui::WIDTH, 2400.0])
        .with_resizable(false)
        .with_drag_and_drop(true);
    // macOS 的 Dock 图标由应用包里的 AppIcon.icon / AppIcon.icns 提供；
    // eframe 的 with_icon 在 macOS 会调用 NSApplication.setApplicationIconImage，
    // 用内嵌 PNG 覆盖系统图标并绕过 macOS 26 的图标网格。
    // viewport.icon 留空时 eframe 会回退到自带的 egui 默认图标并照常调用
    // setApplicationIconImage；传入空的 IconData 让 eframe 跳过运行时图标设置。
    if cfg!(target_os = "macos") {
        viewport = viewport.with_icon(eframe::egui::IconData::default());
    } else if let Some(icon) = assets::app_icon() {
        viewport = viewport.with_icon(icon);
    }
    if cfg!(target_os = "macos") {
        // 原生红黄绿交通灯 + 整页内容视图：顶部 42pt 由应用自绘页面使用。
        // eframe 的 with_titlebar_shown(false) 映射为透明标题栏（不是隐藏标题栏），按钮保留。
        viewport = viewport
            .with_fullsize_content_view(true)
            .with_titlebar_shown(false)
            .with_title_shown(false)
            .with_transparent(false);
    }
    let options = eframe::NativeOptions {
        viewport,
        centered: true,
        persist_window: false,
        ..Default::default()
    };
    eframe::run_native(
        "Chapbook",
        options,
        Box::new(move |cc| Ok(Box::new(LauncherApp::new(cc, model, config_path)))),
    )
}
