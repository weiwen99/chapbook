//! 启动器界面：按「扉页」交互稿用 egui 自绘。
//!
//! 所有尺寸以逻辑像素（pt）书写，与交互稿的 CSS 数值一一对应：
//! 窗口宽 672；macOS 顶部 42pt 为隐藏标题栏区域（交通灯由系统绘制），
//! Windows / Linux 使用系统窗口装饰，内容从页面顶部开始。

use std::sync::Arc;
use std::time::Instant;

use chrono::Local;
use eframe::egui;
use eframe::egui::text::{LayoutJob, TextFormat};
use eframe::egui::{
    Color32, CursorIcon, FontId, Galley, Id, Pos2, Rect, Response, Sense, Stroke, StrokeKind,
    TextureHandle, Ui, Vec2, pos2, vec2,
};

use super::app::{CopyTarget, LauncherApp, Toast};
use super::assets::Assets;
use super::core::{Folder, Intent, Model, Page, relative_day_label, scope_label};
use super::fonts;
use chapbook::meta;

pub const WIDTH: f32 = 672.0;
pub const HEADER_H: f32 = 42.0;
const MAC: bool = cfg!(target_os = "macos");

const FONT_SIZE_BODY: f32 = 14.0;
const LINE_BODY: f32 = 21.0;
const LINE_SMALL: f32 = 19.5;

#[derive(Clone, Copy)]
pub struct Theme {
    pub dark: bool,
    pub paper: Color32,
    pub surface: Color32,
    pub text: Color32,
    pub ink: Color32,
    pub sub: Color32,
    pub line: Color32,
    pub wash: Color32,
    pub green: Color32,
    pub primary: Color32,
    pub on: Color32,
    pub alert: Color32,
    pub tint: Color32,
}

impl Theme {
    pub fn new(dark: bool) -> Self {
        if dark {
            Self {
                dark,
                paper: rgb(0x10, 0x27, 0x25),
                surface: rgb(0x19, 0x35, 0x32),
                text: rgb(0xf5, 0xf2, 0xe7),
                ink: rgb(0xfa, 0xf7, 0xed),
                sub: rgb(0xac, 0xc2, 0xb9),
                line: rgba(0xe8, 0xff, 0xf3, 0x27),
                wash: rgba(0xc0, 0xff, 0xdf, 0x14),
                green: rgb(0x91, 0xdc, 0xc2),
                primary: rgb(0x91, 0xdc, 0xc2),
                on: rgb(0x0e, 0x30, 0x2e),
                alert: rgb(0xff, 0x9a, 0x7e),
                tint: rgb(0x43, 0x2e, 0x26),
            }
        } else {
            Self {
                dark,
                paper: rgb(0xfb, 0xfa, 0xf4),
                surface: rgb(0xff, 0xfe, 0xf9),
                text: rgb(0x1c, 0x32, 0x2e),
                ink: rgb(0x10, 0x3f, 0x37),
                sub: rgb(0x54, 0x67, 0x5f),
                line: rgba(0x21, 0x3c, 0x32, 0x26),
                wash: rgba(0x17, 0x59, 0x44, 0x0e),
                green: rgb(0x11, 0x69, 0x56),
                primary: rgb(0x10, 0x3f, 0x37),
                on: rgb(0xff, 0xfd, 0xf4),
                alert: rgb(0xa3, 0x38, 0x20),
                tint: rgb(0xfb, 0xec, 0xe1),
            }
        }
    }

    pub fn primary_hover(&self) -> Color32 {
        blend(self.primary, rgb(0x45, 0xc2, 0x99), 0.13)
    }
}

fn rgb(r: u8, g: u8, b: u8) -> Color32 {
    Color32::from_rgb(r, g, b)
}

fn rgba(r: u8, g: u8, b: u8, a: u8) -> Color32 {
    Color32::from_rgba_unmultiplied(r, g, b, a)
}

fn blend(a: Color32, b: Color32, t: f32) -> Color32 {
    let mix = |x: u8, y: u8| (x as f32 * (1.0 - t) + y as f32 * t).round() as u8;
    Color32::from_rgba_unmultiplied(
        mix(a.r(), b.r()),
        mix(a.g(), b.g()),
        mix(a.b(), b.b()),
        mix(a.a(), b.a()),
    )
}

fn fade(color: Color32, factor: f32) -> Color32 {
    Color32::from_rgba_unmultiplied(
        color.r(),
        color.g(),
        color.b(),
        (color.a() as f32 * factor).round() as u8,
    )
}

const COVER_COLORS: [Color32; 3] = [
    Color32::from_rgb(0x28, 0x73, 0x64),
    Color32::from_rgb(0xb0, 0x5b, 0x3f),
    Color32::from_rgb(0x54, 0x69, 0x89),
];

const WARNING_BOLD: &str = "无需密码。";
const WARNING_BODY: &str =
    " 能连接到这台电脑的其他人可以查看和下载该文件夹中的文件。请只在可信网络中开启。";
const WARNING_VERIFY_BOLD: &str = "需要验证码。";
const WARNING_VERIFY_BODY: &str =
    " 通过局域网地址访问时，验证后可查看和下载文件。连接未加密，请只在可信网络中使用。";

pub fn configure_style(ctx: &egui::Context) {
    ctx.set_theme(egui::ThemePreference::System);
    for dark in [false, true] {
        let theme = Theme::new(dark);
        let mut visuals = if dark {
            egui::Visuals::dark()
        } else {
            egui::Visuals::light()
        };
        visuals.panel_fill = theme.paper;
        visuals.window_fill = theme.paper;
        visuals.extreme_bg_color = theme.surface;
        visuals.faint_bg_color = theme.wash;
        visuals.override_text_color = Some(theme.text);
        visuals.selection.bg_fill = rgba(theme.green.r(), theme.green.g(), theme.green.b(), 70);
        visuals.selection.stroke = Stroke::new(1.0, theme.text);
        visuals.hyperlink_color = theme.green;
        visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0, theme.line);
        let egui_theme = if dark {
            egui::Theme::Dark
        } else {
            egui::Theme::Light
        };
        ctx.set_visuals_of(egui_theme, visuals);
        ctx.style_mut_of(egui_theme, |style| {
            style.spacing.item_spacing = Vec2::ZERO;
            style.spacing.button_padding = vec2(0.0, 0.0);
            style.text_styles.insert(
                egui::TextStyle::Body,
                FontId::new(FONT_SIZE_BODY, fonts::regular()),
            );
            style.text_styles.insert(
                egui::TextStyle::Button,
                FontId::new(FONT_SIZE_BODY, fonts::semibold()),
            );
            style
                .text_styles
                .insert(egui::TextStyle::Small, FontId::new(13.0, fonts::regular()));
            style
                .text_styles
                .insert(egui::TextStyle::Monospace, FontId::new(14.0, fonts::mono()));
        });
    }
}

struct Canvas<'a> {
    ui: &'a mut Ui,
    p: egui::Painter,
    org: Pos2,
    oy: f32,
    theme: Theme,
    assets: &'a Assets,
}

impl<'a> Canvas<'a> {
    fn page_pos(&self, x: f32, y: f32) -> Pos2 {
        self.org + vec2(x, self.oy + y)
    }

    fn window_pos(&self, x: f32, y: f32) -> Pos2 {
        self.org + vec2(x, y)
    }

    fn prect(&self, x: f32, y: f32, w: f32, h: f32) -> Rect {
        Rect::from_min_size(self.page_pos(x, y), vec2(w, h))
    }

    fn wrect(&self, x: f32, y: f32, w: f32, h: f32) -> Rect {
        Rect::from_min_size(self.window_pos(x, y), vec2(w, h))
    }

    #[allow(clippy::too_many_arguments)]
    fn galley(
        &self,
        text: &str,
        family: egui::FontFamily,
        size: f32,
        color: Color32,
        line_height: f32,
        wrap_width: f32,
        max_rows: usize,
    ) -> Arc<Galley> {
        self.galley_spaced(
            text,
            family,
            size,
            color,
            line_height,
            wrap_width,
            max_rows,
            0.0,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn galley_spaced(
        &self,
        text: &str,
        family: egui::FontFamily,
        size: f32,
        color: Color32,
        line_height: f32,
        wrap_width: f32,
        max_rows: usize,
        letter_spacing: f32,
    ) -> Arc<Galley> {
        let mut job = LayoutJob::simple(
            text.to_owned(),
            FontId::new(size, family),
            color,
            wrap_width,
        );
        if let Some(section) = job.sections.first_mut() {
            section.format.line_height = Some(line_height);
            section.format.extra_letter_spacing = letter_spacing;
        }
        job.wrap.max_rows = max_rows;
        if max_rows != usize::MAX {
            job.wrap.break_anywhere = true;
            job.wrap.overflow_character = Some('…');
        }
        self.p.layout_job(job)
    }

    #[allow(clippy::too_many_arguments)]
    fn text_at(
        &self,
        x: f32,
        y: f32,
        text: &str,
        family: egui::FontFamily,
        size: f32,
        color: Color32,
        line_height: f32,
        max_width: f32,
        max_rows: usize,
    ) -> (Arc<Galley>, Rect) {
        let galley = self.galley(text, family, size, color, line_height, max_width, max_rows);
        let pos = self.page_pos(x, y);
        let rect = Rect::from_min_size(pos, galley.size());
        self.p.galley(pos, galley.clone(), color);
        (galley, rect)
    }

    #[allow(clippy::too_many_arguments)]
    fn window_text_centered(
        &self,
        center_x: f32,
        y: f32,
        text: &str,
        family: egui::FontFamily,
        size: f32,
        color: Color32,
        line_height: f32,
    ) {
        let galley = self.galley(text, family, size, color, line_height, f32::INFINITY, 1);
        let pos = self.window_pos(center_x - galley.size().x / 2.0, y);
        self.p.galley(pos, galley, color);
    }

    fn image(&self, texture: &TextureHandle, rect: Rect, tint: Color32) {
        self.p.image(
            texture.id(),
            rect,
            Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)),
            tint,
        );
    }

    fn icon(&self, texture: &TextureHandle, x: f32, y: f32, size: f32, color: Color32) {
        let rect = Rect::from_min_size(self.page_pos(x, y), vec2(size, size));
        self.image(texture, rect, color);
    }

    fn line(&self, x1: f32, y: f32, x2: f32, color: Color32, thickness: f32) {
        let p1 = self.page_pos(x1, y);
        let p2 = self.page_pos(x2, y);
        self.p.line_segment([p1, p2], Stroke::new(thickness, color));
    }

    fn interact(
        &mut self,
        id: impl std::hash::Hash + std::fmt::Debug,
        rect: Rect,
        sense: Sense,
    ) -> Response {
        let id = Id::unique(("chapbook", id));
        self.ui.interact(rect, id, sense)
    }
}

/// 主入口：在根 Ui 上绘制当前页面并处理交互。
pub fn render(app: &mut LauncherApp, ui: &mut Ui) {
    let ctx = ui.ctx().clone();
    let screen = ui.max_rect();
    let theme = Theme::new(app.theme_dark);
    let mac = MAC;
    let mut actions: Vec<Intent> = Vec::new();
    let browser_error = app
        .browser_error()
        .map(|(error, auto)| (error.to_owned(), auto));
    let copied = app
        .copied
        .filter(|copied| Instant::now() < copied.until)
        .map(|copied| copied.target);

    handle_shortcuts(&ctx, &app.model, &mut actions);

    let page_height;
    let drag_overlay;
    {
        let LauncherApp {
            model,
            assets,
            toast,
            recent_scroll,
            drag_hover,
            ..
        } = app;
        drag_overlay = *drag_hover && matches!(&model.page, Page::Home);
        let painter = ui.painter().clone();
        let mut c = Canvas {
            ui,
            p: painter,
            org: screen.min,
            oy: if mac { HEADER_H } else { 0.0 },
            theme,
            assets,
        };
        c.p.rect_filled(screen, 0.0, theme.paper);

        page_height = match &model.page {
            Page::Home => draw_home(&mut c, model, recent_scroll, &mut actions),
            Page::Running => draw_running_page(
                &mut c,
                model,
                browser_error
                    .as_ref()
                    .map(|(error, auto)| (error.as_str(), *auto)),
                copied,
                &mut actions,
            ),
            Page::Settings => {
                draw_settings_page(&mut c, model, model.active.is_some(), &mut actions)
            }
            Page::LanConfirm { target, verify, .. } => {
                draw_lan_confirm(&mut c, target, *verify, &mut actions)
            }
            Page::PortError { target, port, .. } => {
                draw_port_error(&mut c, target, *port, &mut actions)
            }
            Page::StartError { target, message } => {
                draw_start_error(&mut c, target, message, &mut actions)
            }
            Page::Missing { folder } => draw_missing(&mut c, folder, &mut actions),
            Page::FolderError { folder, message } => {
                draw_folder_error(&mut c, folder, message, &mut actions)
            }
            Page::RuntimeError { detail } => draw_runtime_error(&mut c, detail, &mut actions),
        };

        if mac && !matches!(&model.page, Page::Home) {
            c.window_text_centered(
                WIDTH / 2.0,
                11.25,
                "Chapbook",
                fonts::semibold(),
                13.0,
                theme.text,
                19.5,
            );
        }

        if drag_overlay {
            draw_drag_overlay(&mut c);
        }
        draw_toast(&mut c, toast.as_ref());
    }

    let desired_window_height = page_height + if mac { HEADER_H } else { 0.0 };
    for action in actions {
        app.handle_intent(action, &ctx);
        ctx.request_repaint();
    }
    sync_window_height(app, &ctx, desired_window_height);
}

fn handle_shortcuts(ctx: &egui::Context, model: &Model, actions: &mut Vec<Intent>) {
    let port_id = Id::unique(("chapbook", "port-input"));
    let typing = ctx.memory(|m| m.focused() == Some(port_id));
    let (esc, cmd_comma, cmd_q) = ctx.input(|i| {
        (
            i.key_pressed(egui::Key::Escape),
            !typing && i.modifiers.command && i.key_pressed(egui::Key::Comma),
            !typing && i.modifiers.command && i.key_pressed(egui::Key::Q),
        )
    });
    if esc {
        match &model.page {
            Page::Settings => actions.push(Intent::CancelSettings),
            page if page.is_sheet() => actions.push(Intent::DismissSheet),
            _ => {}
        }
    }
    let (cmd_o, cmd_w) = ctx.input(|i| {
        (
            !typing && i.modifiers.command && i.key_pressed(egui::Key::O),
            !typing && i.modifiers.command && i.key_pressed(egui::Key::W),
        )
    });
    if cmd_comma && matches!(&model.page, Page::Home | Page::Running) {
        actions.push(Intent::OpenSettings);
    }
    if cmd_o && matches!(&model.page, Page::Home) {
        actions.push(Intent::PickFolder);
    }
    if cmd_q || cmd_w {
        ctx.send_viewport_cmd(egui::ViewportCommand::Close);
    }
}

/// 初始窗口高度（含 macOS 42pt 标题栏区域）的估算；渲染后会按实际内容精确同步。
pub fn initial_height_for_model(model: &Model, mac: bool) -> f32 {
    let warn = 2.0 * 21.45 + 22.0;
    let content = match &model.page {
        Page::Home => {
            let n = model.config.recent.len().min(3);
            let rows = if model.config.recent.is_empty() {
                165.0
            } else {
                n as f32 * 60.0
            };
            197.0 + 13.0 + 34.0 + rows + 16.0 + 51.0
        }
        Page::Running => {
            let active = model.active.as_ref();
            let mut h: f32 = 30.0 + 21.0 + 24.0 + 60.0 + 27.0 + 19.5 + 8.0 + 52.0;
            if active.is_some_and(|a| a.lan && a.lan_url.is_none()) {
                h += LINE_SMALL;
            }
            if active.is_some_and(|a| a.verify) {
                h += 53.0;
            }
            if active.is_some_and(|a| a.lan) {
                h += 16.0 + warn;
            }
            h += 23.0 + 39.0;
            h.max(440.0 - 28.0 - 19.5 - 29.0) + 28.0 + 19.5 + 29.0 + 59.0
        }
        Page::Settings => {
            let mut h: f32 = 18.0 + 29.7 + 16.0 + 70.0;
            h += 70.0;
            if model.draft.lan {
                h += warn + 10.0;
            }
            h += 70.0 + 9.0;
            if !model.draft.valid() {
                h += 19.5;
            }
            h += 70.0 + 16.0 + 70.0;
            h
        }
        Page::LanConfirm { .. } => 28.0 + 28.35 + 8.0 + 19.5 + 20.0 + warn + 10.0 + 39.0 + 32.0,
        Page::PortError { .. } | Page::StartError { .. } | Page::Missing { .. } => {
            28.0 + 28.35 + 8.0 + 19.5 + 20.0 + 39.0 + 32.0
        }
        Page::FolderError { .. } | Page::RuntimeError { .. } => {
            28.0 + 28.35 + 8.0 + 19.5 * 2.0 + 20.0 + 39.0 + 32.0
        }
    };
    content + if mac { HEADER_H } else { 0.0 }
}

fn sync_window_height(app: &mut LauncherApp, ctx: &egui::Context, desired: f32) {
    let desired = desired.max(1.0);
    let current = ctx.input(|i| {
        i.viewport()
            .inner_rect
            .map(|r| r.size())
            .unwrap_or_else(|| vec2(WIDTH, app.last_height.unwrap_or(desired)))
    });
    let already = (current.y - desired).abs() < 0.6 && (current.x - WIDTH).abs() < 0.6;
    if !already {
        let old_h = current.y;
        ctx.send_viewport_cmd(egui::ViewportCommand::InnerSize(vec2(WIDTH, desired)));
        if let Some(outer) = ctx.input(|i| i.viewport().outer_rect) {
            let delta = desired - old_h;
            let new_pos = pos2(outer.min.x, outer.min.y - delta / 2.0);
            ctx.send_viewport_cmd(egui::ViewportCommand::OuterPosition(new_pos));
        }
        ctx.request_repaint();
    }
    app.last_height = Some(desired);
}

// ---------------------------------------------------------------------------
// 通用组件
// ---------------------------------------------------------------------------

fn draw_cover(painter: &egui::Painter, rect: Rect, variant: usize) {
    let scale = rect.width() / 25.0;
    let color = COVER_COLORS[variant % COVER_COLORS.len()];
    let radius = egui::CornerRadius {
        nw: (3.0 * scale).round() as u8,
        ne: (2.0 * scale).round() as u8,
        sw: (3.0 * scale).round() as u8,
        se: (2.0 * scale).round() as u8,
    };
    painter.rect_filled(
        rect.translate(vec2(0.0, 1.0 * scale)),
        radius,
        rgba(5, 28, 21, 24),
    );
    painter.rect_filled(rect, radius, color);
    let spine_dark = Rect::from_min_size(
        rect.min + vec2(rect.width() * 0.105, 0.0),
        vec2(rect.width() * 0.025, rect.height()),
    );
    painter.rect_filled(spine_dark, 0.0, rgba(0, 0, 0, 48));
    let spine_light = Rect::from_min_size(
        rect.min + vec2(rect.width() * 0.135, 0.0),
        vec2(rect.width() * 0.05, rect.height()),
    );
    painter.rect_filled(spine_light, 0.0, rgba(255, 255, 255, 34));
    let strip = Rect::from_min_size(
        pos2(rect.left() + 3.0 * scale, rect.bottom() - 4.0 * scale),
        vec2(rect.width() - 4.0 * scale, 2.0 * scale),
    );
    painter.rect_filled(
        strip,
        egui::CornerRadius {
            nw: 3,
            ne: 0,
            sw: 3,
            se: 0,
        },
        Color32::from_rgb(0xfa, 0xf7, 0xed),
    );
    let line_x = rect.left() + 8.0 * scale;
    let line_w = 11.0 * scale;
    painter.rect_filled(
        Rect::from_min_size(
            pos2(line_x, rect.top() + 6.0 * scale),
            vec2(line_w, 2.0 * scale),
        ),
        0.0,
        Color32::from_rgb(0xff, 0xf6, 0xda),
    );
    painter.rect_filled(
        Rect::from_min_size(
            pos2(line_x, rect.top() + 10.0 * scale),
            vec2(line_w, 1.0 * scale),
        ),
        0.0,
        rgba(0xff, 0xf6, 0xda, 0x99),
    );
    painter.rect_stroke(
        rect,
        radius,
        Stroke::new((0.7 * scale).max(0.5), rgba(0, 0, 0, 40)),
        StrokeKind::Inside,
    );
}

#[derive(Clone, Copy)]
struct ButtonSpec {
    height: f32,
    padding_x: f32,
    font_size: f32,
    line_height: f32,
}

impl ButtonSpec {
    fn primary_default() -> Self {
        Self {
            height: 39.0,
            padding_x: 16.0,
            font_size: 14.0,
            line_height: 21.0,
        }
    }
    fn sf() -> Self {
        Self {
            height: 35.0,
            padding_x: 20.0,
            font_size: 14.0,
            line_height: 21.0,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn button_primary(
    c: &mut Canvas,
    id: impl std::hash::Hash + std::fmt::Debug,
    x: f32,
    y: f32,
    label: &str,
    icon: Option<&TextureHandle>,
    spec: ButtonSpec,
    enabled: bool,
    align_right: Option<f32>,
) -> (Response, f32) {
    let text = c.galley(
        label,
        fonts::semibold(),
        spec.font_size,
        c.theme.on,
        spec.line_height,
        f32::INFINITY,
        1,
    );
    let icon_w = if icon.is_some() { 17.0 } else { 0.0 };
    let gap = if icon.is_some() { 8.0 } else { 0.0 };
    let width = spec.padding_x * 2.0 + icon_w + gap + text.size().x;
    let left = align_right.map(|right| right - width).unwrap_or(x);
    let rect = c.prect(left, y, width, spec.height);
    let response = c.interact(
        id,
        rect,
        if enabled {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    let response = if enabled {
        response.on_hover_cursor(CursorIcon::PointingHand)
    } else {
        response
    };
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, enabled, label));
    let alpha = if enabled { 1.0 } else { 0.45 };
    let fill = if response.hovered() && enabled {
        fade(c.theme.primary_hover(), alpha)
    } else {
        fade(c.theme.primary, alpha)
    };
    c.p.rect_filled(rect.translate(vec2(0.0, 1.5)), 8.0, rgba(16, 63, 55, 15));
    c.p.rect_filled(rect, 8.0, fill);
    let text_color = fade(c.theme.on, alpha);
    let mut x_inner = rect.left() + spec.padding_x;
    if let Some(tex) = icon {
        let ic = Rect::from_min_size(pos2(x_inner, rect.center().y - 8.5), vec2(17.0, 17.0));
        c.image(tex, ic, text_color);
        x_inner += 17.0 + gap;
    }
    let ty = rect.center().y - text.size().y / 2.0;
    c.p.galley(pos2(x_inner, ty), text, text_color);
    if response.has_focus() && enabled && !response.hovered() {
        c.p.rect_stroke(
            rect.expand(2.0),
            10.0,
            Stroke::new(2.0, c.theme.green),
            StrokeKind::Middle,
        );
    }
    (response, width)
}

#[allow(clippy::too_many_arguments)]
fn button_secondary(
    c: &mut Canvas,
    id: impl std::hash::Hash + std::fmt::Debug,
    right: f32,
    y: f32,
    label: &str,
    height: f32,
    padding_x: f32,
) -> (Response, f32) {
    let text = c.galley(
        label,
        fonts::semibold(),
        14.0,
        c.theme.text,
        21.0,
        f32::INFINITY,
        1,
    );
    let width = padding_x * 2.0 + text.size().x;
    let left = right - width;
    let rect = c.prect(left, y, width, height);
    let response = c
        .interact(id, rect, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, label));
    let fill = if response.hovered() {
        c.theme.wash
    } else {
        c.theme.surface
    };
    c.p.rect(
        rect,
        8.0,
        fill,
        Stroke::new(1.0, c.theme.line),
        StrokeKind::Inside,
    );
    let ty = rect.center().y - text.size().y / 2.0;
    let tx = rect.center().x - text.size().x / 2.0;
    c.p.galley(pos2(tx, ty), text, c.theme.text);
    if response.has_focus() && !response.hovered() {
        c.p.rect_stroke(
            rect.expand(2.0),
            10.0,
            Stroke::new(2.0, c.theme.green),
            StrokeKind::Middle,
        );
    }
    (response, width)
}

#[allow(clippy::too_many_arguments)]
fn flat_button(
    c: &mut Canvas,
    id: impl std::hash::Hash + std::fmt::Debug,
    x: f32,
    y_center: f32,
    label: &str,
    icon: Option<&TextureHandle>,
    icon_size: f32,
    font_size: f32,
    line_height: f32,
    color: Color32,
    danger: bool,
    align_right: Option<f32>,
    padding: (f32, f32),
) -> (Response, f32) {
    let text = c.galley(
        label,
        fonts::regular(),
        font_size,
        color,
        line_height,
        f32::INFINITY,
        1,
    );
    let gap = if icon.is_some() { 6.0 } else { 0.0 };
    let icon_w = if icon.is_some() { icon_size } else { 0.0 };
    let (pad_x, pad_y) = padding;
    let width = pad_x * 2.0 + icon_w + gap + text.size().x;
    let height = line_height + pad_y * 2.0;
    let left = align_right.map(|right| right - width).unwrap_or(x);
    let top = y_center - height / 2.0;
    let rect = c.prect(left, top, width, height);
    let response = c
        .interact(id, rect, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, label));
    if response.hovered() {
        let bg = if danger { c.theme.tint } else { c.theme.wash };
        c.p.rect_filled(rect, 8.0, bg);
    }
    let mut x_inner = rect.left() + pad_x;
    if let Some(tex) = icon {
        let ic = Rect::from_min_size(
            pos2(x_inner, rect.center().y - icon_size / 2.0),
            vec2(icon_size, icon_size),
        );
        c.image(tex, ic, color);
        x_inner += icon_size + gap;
    }
    let ty = rect.center().y - text.size().y / 2.0;
    c.p.galley(pos2(x_inner, ty), text, color);
    if response.has_focus() && !response.hovered() {
        c.p.rect_stroke(
            rect.expand(2.0),
            10.0,
            Stroke::new(2.0, c.theme.green),
            StrokeKind::Middle,
        );
    }
    (response, width)
}

fn segmented_width(c: &Canvas, labels: &[&str], selected: usize) -> Vec<f32> {
    labels
        .iter()
        .enumerate()
        .map(|(i, label)| {
            let font = if i == selected {
                fonts::semibold()
            } else {
                fonts::regular()
            };
            let g = c.galley(label, font, 13.0, c.theme.text, 19.5, f32::INFINITY, 1);
            g.size().x + 28.0
        })
        .collect()
}

fn segmented_right(
    c: &mut Canvas,
    right: f32,
    center_y: f32,
    labels: &[&str],
    selected: usize,
    prefix: &str,
) -> (Option<usize>, f32) {
    let widths = segmented_width(c, labels, selected);
    let total: f32 = widths.iter().sum::<f32>() + 8.0;
    let left = right - total;
    let height = 37.5;
    let top = center_y - height / 2.0;
    let outer = c.prect(left, top, total, height);
    c.p.rect(
        outer,
        9.0,
        c.theme.wash,
        Stroke::new(1.0, c.theme.line),
        StrokeKind::Inside,
    );
    let mut cursor = left + 4.0;
    let mut clicked = None;
    let button_h = 29.5;
    let button_y = top + 4.0;
    for (i, label) in labels.iter().enumerate() {
        let w = widths[i];
        let rect = c.prect(cursor, button_y, w, button_h);
        let response = c
            .interact(format!("{prefix}-{i}"), rect, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        response.widget_info(|| {
            egui::WidgetInfo::selected(egui::Role::RadioButton, true, i == selected, *label)
        });
        if i == selected {
            c.p.rect_filled(rect.translate(vec2(0.0, 1.0)), 6.0, rgba(0, 26, 23, 28));
            c.p.rect_filled(rect, 6.0, c.theme.surface);
        } else if response.hovered() {
            c.p.rect_filled(rect, 6.0, c.theme.wash);
        }
        let font = if i == selected {
            fonts::semibold()
        } else {
            fonts::regular()
        };
        let color = if i == selected {
            c.theme.ink
        } else {
            c.theme.text
        };
        let g = c.galley(label, font, 13.0, color, 19.5, f32::INFINITY, 1);
        let tx = rect.center().x - g.size().x / 2.0;
        let ty = rect.center().y - g.size().y / 2.0;
        c.p.galley(pos2(tx, ty), g, color);
        if response.has_focus() && !response.hovered() {
            c.p.rect_stroke(
                rect.expand(2.0),
                8.0,
                Stroke::new(2.0, c.theme.green),
                StrokeKind::Middle,
            );
        }
        if response.clicked() {
            clicked = Some(i);
        }
        cursor += w;
    }
    (clicked, total)
}

fn toggle_right(c: &mut Canvas, id: &str, right: f32, center_y: f32, on: bool, name: &str) -> bool {
    let w = 38.0;
    let h = 23.0;
    let rect = c.prect(right - w, center_y - h / 2.0, w, h);
    let response = c
        .interact(id, rect, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| egui::WidgetInfo::selected(egui::Role::Switch, true, on, name));
    let track = if on { c.theme.primary } else { c.theme.sub };
    c.p.rect_filled(rect, 11.5, track);
    let knob_x = if on {
        rect.right() - 3.0 - 8.5
    } else {
        rect.left() + 3.0 + 8.5
    };
    c.p.circle_filled(pos2(knob_x, rect.center().y), 8.5, c.theme.paper);
    if response.has_focus() && !response.hovered() {
        c.p.rect_stroke(
            rect.expand(2.0),
            13.0,
            Stroke::new(2.0, c.theme.green),
            StrokeKind::Middle,
        );
    }
    response.clicked()
}

fn warning_galley(
    c: &Canvas,
    bold_text: &str,
    body_text: &str,
    color: Color32,
    max_width: f32,
) -> Arc<Galley> {
    let mut job = LayoutJob::default();
    job.wrap.max_width = max_width;
    job.append(
        bold_text,
        0.0,
        TextFormat {
            font_id: FontId::new(13.0, fonts::semibold()),
            color,
            line_height: Some(21.45),
            ..Default::default()
        },
    );
    job.append(
        body_text,
        0.0,
        TextFormat {
            font_id: FontId::new(13.0, fonts::regular()),
            color,
            line_height: Some(21.45),
            ..Default::default()
        },
    );
    c.p.layout_job(job)
}

#[allow(clippy::too_many_arguments)]
fn warning_box(
    c: &mut Canvas,
    x: f32,
    y: f32,
    width: f32,
    bold_text: &str,
    body_text: &str,
    background: Color32,
    foreground: Color32,
) -> f32 {
    let inner_width = width - 28.0;
    let galley = warning_galley(c, bold_text, body_text, foreground, inner_width);
    let height = 11.0 + galley.size().y + 11.0;
    let rect = c.prect(x, y, width, height);
    c.p.rect_filled(rect, 7.0, background);
    c.p.galley(
        pos2(rect.left() + 14.0, rect.top() + 11.0),
        galley,
        foreground,
    );
    height
}

fn plain_warning_box(
    c: &mut Canvas,
    x: f32,
    y: f32,
    width: f32,
    text: &str,
    background: Color32,
    foreground: Color32,
) -> f32 {
    let inner = width - 28.0;
    let galley = c.galley(
        text,
        fonts::regular(),
        13.0,
        foreground,
        21.45,
        inner,
        usize::MAX,
    );
    let height = 11.0 + galley.size().y + 11.0;
    let rect = c.prect(x, y, width, height);
    c.p.rect_filled(rect, 7.0, background);
    c.p.galley(
        pos2(rect.left() + 14.0, rect.top() + 11.0),
        galley,
        foreground,
    );
    height
}

// ---------------------------------------------------------------------------
// 首页
// ---------------------------------------------------------------------------

fn draw_home(
    c: &mut Canvas,
    model: &mut Model,
    recent_scroll: &mut f32,
    actions: &mut Vec<Intent>,
) -> f32 {
    let theme = c.theme;
    let lake_w = 356.0;
    let lake_h = lake_w * 660.0 / 1110.0;
    let lake_rect = c.prect(WIDTH - 8.0 - lake_w, 197.0 - lake_h, lake_w, lake_h);
    c.image(c.assets.lake(theme.dark), lake_rect, Color32::WHITE);

    let logo_h = 38.4;
    let tagline_lh = 22.5;
    let action_h = 39.0;
    let content_h = logo_h + 14.0 + tagline_lh + 23.0 + action_h;
    let top = ((197.0 - 12.0) - content_h) / 2.0;

    c.image(
        c.assets.logo(theme.dark),
        c.prect(32.0, top, 216.0, logo_h),
        Color32::WHITE,
    );
    c.text_at(
        32.0,
        top + logo_h + 14.0,
        "在浏览器里阅读本地文件",
        fonts::regular(),
        15.0,
        theme.sub,
        22.5,
        f32::INFINITY,
        1,
    );
    let actions_y = top + logo_h + 14.0 + tagline_lh + 23.0;
    let (resp, btn_w) = button_primary(
        c,
        "choose-folder",
        32.0,
        actions_y,
        "选择文件夹…",
        Some(&c.assets.icon_folder),
        ButtonSpec::primary_default(),
        true,
        None,
    );
    if resp.clicked() {
        actions.push(Intent::PickFolder);
    }
    let hint_x = 32.0 + btn_w + 12.0;
    let hint = c.galley(
        "或拖入文件夹",
        fonts::regular(),
        13.0,
        theme.sub,
        LINE_SMALL,
        f32::INFINITY,
        1,
    );
    let hint_pos = c.page_pos(hint_x, actions_y + (action_h - hint.size().y) / 2.0);
    c.p.galley(hint_pos, hint, theme.sub);

    let section_top = 197.0 + 13.0;
    c.text_at(
        32.0,
        section_top + (34.0 - LINE_SMALL) / 2.0,
        "最近打开",
        fonts::semibold(),
        13.0,
        theme.sub,
        LINE_SMALL,
        f32::INFINITY,
        1,
    );

    let rows_top = section_top + 34.0;
    let n = model.config.recent.len();
    let rows_bottom = if n == 0 {
        let empty_h = 165.0;
        c.line(32.0, rows_top, 640.0, theme.line, 1.0);
        let icon = 24.0;
        let h2_lh = 21.0;
        let small_lh = 19.5;
        let total = icon + 4.0 + h2_lh + 6.0 + small_lh;
        let mut y = rows_top + (empty_h - total) / 2.0;
        c.icon(
            &c.assets.icon_folder,
            32.0 + (608.0 - icon) / 2.0,
            y,
            icon,
            theme.sub,
        );
        y += icon + 4.0;
        c.window_text_centered(
            WIDTH / 2.0,
            c.oy + y,
            "还没有打开过文件夹",
            fonts::semibold(),
            14.0,
            theme.text,
            h2_lh,
        );
        y += h2_lh + 6.0;
        c.window_text_centered(
            WIDTH / 2.0,
            c.oy + y,
            "第一次打开后，就能从这里继续。",
            fonts::regular(),
            13.0,
            theme.sub,
            small_lh,
        );
        rows_top + empty_h
    } else {
        let visible_rows = n.min(3);
        let clip = c.prect(32.0, rows_top, 608.0, visible_rows as f32 * 60.0);
        let content_h = n as f32 * 60.0;
        let max_scroll = (content_h - clip.height()).max(0.0);
        if c.ui.rect_contains_pointer(clip) {
            let dy = c.ui.input(|i| i.smooth_scroll_delta.y);
            if dy != 0.0 {
                *recent_scroll = (*recent_scroll - dy).clamp(0.0, max_scroll);
                c.ui.ctx().request_repaint();
            }
        }
        *recent_scroll = recent_scroll.clamp(0.0, max_scroll);

        let base_painter = c.p.clone();
        c.p = base_painter.with_clip_rect(clip);
        for (i, entry) in model.config.recent.iter().enumerate().take(n) {
            let row_top = rows_top + i as f32 * 60.0 - *recent_scroll;
            if row_top + 60.0 <= rows_top || row_top >= rows_top + clip.height() {
                continue;
            }
            let row_rect = Rect::from_min_size(c.page_pos(32.0, row_top), vec2(608.0, 60.0));
            let hit = row_rect.intersect(clip);
            let response = c
                .interact(("recent-row", i), hit, Sense::click())
                .on_hover_cursor(CursorIcon::PointingHand)
                .on_hover_text(meta::display_path_text(std::path::Path::new(&entry.path)));
            response.widget_info(|| {
                egui::WidgetInfo::labeled(
                    egui::Role::Button,
                    true,
                    format!(
                        "打开 {}",
                        meta::display_path_text(std::path::Path::new(&entry.path))
                    ),
                )
            });
            if response.hovered() {
                c.p.rect_filled(row_rect, 0.0, c.theme.wash);
            }
            c.p.rect_filled(
                Rect::from_min_size(c.page_pos(32.0, row_top), vec2(608.0, 1.0)),
                0.0,
                c.theme.line,
            );
            draw_cover(
                &c.p,
                c.prect(35.0, row_top + (60.0 - 31.0) / 2.0, 25.0, 31.0),
                i % 3,
            );
            let display_info = Folder::from_stored(&entry.path);
            let meta_x = 35.0 + 25.0 + 14.0;
            let label = relative_day_label(entry.last_opened, Local::now());
            let time = c.galley(
                &label,
                fonts::regular(),
                13.0,
                c.theme.sub,
                LINE_SMALL,
                f32::INFINITY,
                1,
            );
            let icon_size = 15.0;
            let icon_x = 32.0 + 608.0 - 5.0 - icon_size;
            let time_x = icon_x - 14.0 - time.size().x;
            let time_y = row_top + (60.0 - time.size().y) / 2.0;
            c.p.galley(c.page_pos(time_x, time_y), time, c.theme.sub);
            let icon_color = if response.hovered() {
                c.theme.green
            } else {
                c.theme.sub
            };
            let icon_rect = Rect::from_min_size(
                c.page_pos(icon_x, row_top + (60.0 - icon_size) / 2.0),
                vec2(icon_size, icon_size),
            );
            c.image(&c.assets.icon_go, icon_rect, icon_color);
            let meta_w = (time_x - 14.0 - meta_x).max(20.0);
            c.text_at(
                meta_x,
                row_top + 9.875,
                &display_info.name,
                fonts::semibold(),
                15.0,
                c.theme.text,
                22.5,
                meta_w,
                1,
            );
            c.text_at(
                meta_x,
                row_top + 9.875 + 22.5,
                &display_info.display,
                fonts::regular(),
                12.5,
                c.theme.sub,
                18.75,
                meta_w,
                1,
            );
            if response.has_focus() && !response.hovered() {
                c.p.rect_stroke(
                    hit.expand(-2.0),
                    6.0,
                    Stroke::new(2.0, c.theme.green),
                    StrokeKind::Inside,
                );
            }
            if response.clicked() {
                actions.push(Intent::OpenRecent(i));
            }
        }
        c.p = base_painter;
        if max_scroll > 0.0 {
            let track = c.prect(646.0, rows_top + 6.0, 3.0, clip.height() - 12.0);
            c.p.rect_filled(track, 1.5, fade(theme.line, 0.35));
            let thumb_h = (track.height() * clip.height() / content_h).max(24.0);
            let travel = track.height() - thumb_h;
            let thumb_y = track.top() + travel * (*recent_scroll / max_scroll);
            let thumb = Rect::from_min_size(pos2(track.left(), thumb_y), vec2(3.0, thumb_h));
            c.p.rect_filled(thumb, 1.5, fade(theme.sub, 0.45));
        }
        rows_top + visible_rows as f32 * 60.0
    };

    let page_height = rows_bottom + 16.0 + 51.0;
    draw_home_footer(c, page_height - 51.0, model, actions);
    page_height
}

fn draw_home_footer(c: &mut Canvas, y: f32, model: &Model, actions: &mut Vec<Intent>) {
    let theme = c.theme;
    let rect = c.prect(0.0, y, WIDTH, 51.0);
    c.p.rect_filled(rect, 0.0, theme.wash);
    c.line(0.0, y, WIDTH, theme.line, 1.0);
    let center_y = y + 51.0 / 2.0;
    let lan = model.config.lan;
    let scope_text = scope_label(lan, model.config.verify);
    let (scope_color, scope_icon) = if lan {
        (theme.alert, &c.assets.icon_net)
    } else {
        (theme.sub, &c.assets.icon_lock)
    };
    let (scope_resp, scope_w) = flat_button(
        c,
        "footer-scope",
        23.0,
        center_y,
        scope_text,
        Some(scope_icon),
        16.0,
        13.0,
        LINE_SMALL,
        scope_color,
        lan,
        None,
        (8.0, 6.0),
    );
    if scope_resp.clicked() {
        actions.push(Intent::OpenSettings);
    }
    let sep_x = 23.0 + scope_w + 10.0;
    c.p.rect_filled(c.prect(sep_x, center_y - 6.0, 1.0, 12.0), 0.0, theme.line);
    let port_label = if model.config.fixed_port {
        format!("端口 {}", model.config.port)
    } else {
        "自动端口".to_owned()
    };
    let port = c.galley(
        &port_label,
        fonts::regular(),
        13.0,
        theme.sub,
        LINE_SMALL,
        f32::INFINITY,
        1,
    );
    let port_x = sep_x + 1.0 + 10.0;
    c.p.galley(
        c.page_pos(port_x, center_y - port.size().y / 2.0),
        port,
        theme.sub,
    );

    let (resp, _) = flat_button(
        c,
        "footer-settings",
        0.0,
        center_y,
        "设置",
        Some(&c.assets.icon_gear),
        16.0,
        13.0,
        LINE_SMALL,
        theme.sub,
        false,
        Some(650.0),
        (8.0, 6.0),
    );
    if resp.clicked() {
        actions.push(Intent::OpenSettings);
    }
}

// ---------------------------------------------------------------------------
// 运行页
// ---------------------------------------------------------------------------

fn draw_running_page(
    c: &mut Canvas,
    model: &Model,
    browser_error: Option<(&str, bool)>,
    copied: Option<CopyTarget>,
    actions: &mut Vec<Intent>,
) -> f32 {
    let Some(active) = model.active.as_ref() else {
        // 理论上不会发生：运行页只在有活动服务时出现。
        return 480.0;
    };
    let theme = c.theme;
    let pad_x = 38.0;
    let mut y = 30.0;

    let status_h = 21.0;
    let dot_center = c.page_pos(pad_x + 4.0, y + status_h / 2.0);
    c.p.circle_filled(dot_center, 8.0, theme.wash);
    c.p.circle_filled(dot_center, 4.0, theme.green);
    c.text_at(
        pad_x + 8.0 + 10.0,
        y,
        "运行中",
        fonts::semibold(),
        14.0,
        theme.green,
        status_h,
        f32::INFINITY,
        1,
    );
    let scope_color = if active.lan { theme.alert } else { theme.sub };
    let scope = c.galley(
        active.scope_label(),
        fonts::semibold(),
        14.0,
        scope_color,
        status_h,
        f32::INFINITY,
        1,
    );
    let scope_x = WIDTH - pad_x - scope.size().x;
    c.p.galley(c.page_pos(scope_x, y), scope, scope_color);
    y += status_h + 24.0;

    let lead_h = 60.0;
    let cover_w = 47.5;
    let cover_h = 58.9;
    draw_cover(
        &c.p,
        c.prect(pad_x, y + (lead_h - cover_h) / 2.0, cover_w, cover_h),
        0,
    );
    let meta_x = pad_x + cover_w + 20.0;
    let meta_w = WIDTH - pad_x - meta_x;
    let h1_lh = 39.0;
    let path_lh = 21.0;
    {
        let name = c.galley(
            &active.folder.name,
            fonts::semibold(),
            26.0,
            theme.text,
            h1_lh,
            meta_w,
            1,
        );
        c.p.galley(c.page_pos(meta_x, y), name, theme.text);
        let path = c.galley(
            &active.folder.display,
            fonts::regular(),
            14.0,
            theme.sub,
            path_lh,
            meta_w,
            1,
        );
        c.p.galley(c.page_pos(meta_x, y + h1_lh), path, theme.sub);
    }
    let lead_hover = c.prect(meta_x, y, meta_w, lead_h);
    let _ = c
        .interact("lead-path", lead_hover, Sense::hover())
        .on_hover_text(meta::display_path_text(&active.folder.path));
    y += lead_h + 27.0;

    let label_lh = 19.5;
    c.text_at(
        pad_x,
        y,
        active.address_label(),
        fonts::regular(),
        13.0,
        theme.sub,
        label_lh,
        f32::INFINITY,
        1,
    );
    y += label_lh;
    if active.lan && active.lan_url.is_none() {
        c.text_at(
            pad_x,
            y,
            "未找到局域网地址，当前显示的是本机地址。",
            fonts::regular(),
            13.0,
            theme.sub,
            LINE_SMALL,
            f32::INFINITY,
            1,
        );
        y += LINE_SMALL;
    }
    y += 8.0;

    let card_w = WIDTH - 2.0 * pad_x;
    let card_h = if active.verify {
        52.0 + 1.0 + 52.0
    } else {
        52.0
    };
    let card_rect = c.prect(pad_x, y, card_w, card_h);
    c.p.rect(
        card_rect,
        9.0,
        theme.surface,
        Stroke::new(1.0, theme.line),
        StrokeKind::Inside,
    );
    let url_galley = c.galley(
        active.shown_url(),
        fonts::mono(),
        15.0,
        theme.text,
        22.5,
        f32::INFINITY,
        1,
    );
    c.p.galley(
        pos2(
            card_rect.left() + 17.0,
            card_rect.top() + 26.0 - url_galley.size().y / 2.0,
        ),
        url_galley,
        theme.text,
    );
    let copied_address = copied == Some(CopyTarget::Address);
    let copy_label = if copied_address {
        "已复制"
    } else {
        "复制地址"
    };
    let copy_icon = if copied_address {
        &c.assets.icon_check
    } else {
        &c.assets.icon_copy
    };
    let card_page_center_y = y + 26.0;
    let (copy_resp, _) = flat_button(
        c,
        "copy-address",
        0.0,
        card_page_center_y,
        copy_label,
        Some(copy_icon),
        17.0,
        14.0,
        LINE_BODY,
        theme.green,
        false,
        Some(card_rect.right() - 11.0),
        (8.0, 6.0),
    );
    if copy_resp.clicked() {
        actions.push(Intent::CopyAddress);
    }

    if active.verify {
        // 地址行下 1 pt 发丝线 + 52 pt 验证码行：标签、四位一组等宽码、提示、复制验证码。
        c.line(
            pad_x + 16.0,
            y + 52.0,
            pad_x + card_w - 16.0,
            theme.line,
            1.0,
        );
        let row_center_page_y = y + 52.0 + 1.0 + 26.0;
        let row_center_screen_y = card_rect.top() + 52.0 + 1.0 + 26.0;
        let inner_left = card_rect.left() + 17.0;
        let code_label = c.galley(
            "验证码",
            fonts::regular(),
            13.0,
            theme.sub,
            LINE_SMALL,
            f32::INFINITY,
            1,
        );
        c.p.galley(
            pos2(inner_left, row_center_screen_y - code_label.size().y / 2.0),
            code_label.clone(),
            theme.sub,
        );
        let code_text = grouped_code(active.code.as_deref().unwrap_or(""));
        let code_galley = c.galley_spaced(
            &code_text,
            fonts::mono_semibold(),
            20.0,
            theme.text,
            30.0,
            f32::INFINITY,
            1,
            1.0,
        );
        let code_x = inner_left + code_label.size().x + 14.0;
        c.p.galley(
            pos2(code_x, row_center_screen_y - code_galley.size().y / 2.0),
            code_galley.clone(),
            theme.text,
        );
        let hint_text = if active.lan {
            "重启服务后更换"
        } else {
            "本机地址免验证"
        };
        let hint = c.galley(
            hint_text,
            fonts::regular(),
            13.0,
            theme.sub,
            LINE_SMALL,
            f32::INFINITY,
            1,
        );
        let hint_x = code_x + code_galley.size().x + 14.0;
        c.p.galley(
            pos2(hint_x, row_center_screen_y - hint.size().y / 2.0),
            hint,
            theme.sub,
        );
        let copied_code = copied == Some(CopyTarget::VerifyCode);
        let code_copy_label = if copied_code {
            "已复制"
        } else {
            "复制验证码"
        };
        let code_copy_icon = if copied_code {
            &c.assets.icon_check
        } else {
            &c.assets.icon_copy
        };
        let (code_copy_resp, _) = flat_button(
            c,
            "copy-verify-code",
            0.0,
            row_center_page_y,
            code_copy_label,
            Some(code_copy_icon),
            17.0,
            14.0,
            LINE_BODY,
            theme.green,
            false,
            Some(card_rect.right() - 11.0),
            (8.0, 6.0),
        );
        if code_copy_resp.clicked() {
            actions.push(Intent::CopyVerifyCode);
        }
    }
    y += card_h;

    if active.lan {
        y += 16.0;
        let (bold, body) = if active.verify {
            (WARNING_VERIFY_BOLD, WARNING_VERIFY_BODY)
        } else {
            (WARNING_BOLD, WARNING_BODY)
        };
        y += warning_box(
            c,
            pad_x,
            y,
            WIDTH - 2.0 * pad_x,
            bold,
            body,
            theme.tint,
            theme.alert,
        );
    }
    if let Some((err, auto)) = browser_error {
        y += 16.0;
        let text = if active.verify {
            let verb = if auto {
                "无法自动打开浏览器"
            } else {
                "无法打开浏览器"
            };
            format!("{verb}，请在本机浏览器中打开 {}。", active.local_url)
        } else {
            format!("无法自动打开浏览器：{err}。请复制上面的地址手动打开。")
        };
        y += plain_warning_box(
            c,
            pad_x,
            y,
            WIDTH - 2.0 * pad_x,
            &text,
            theme.tint,
            theme.alert,
        );
    }

    y += 23.0;
    let (open_resp, _) = button_primary(
        c,
        "open-browser",
        pad_x,
        y,
        "在浏览器中打开",
        Some(&c.assets.icon_open),
        ButtonSpec::primary_default(),
        true,
        None,
    );
    if open_resp.clicked() {
        actions.push(Intent::OpenBrowser);
    }
    y += 39.0;

    let required_h = y + 28.0 + LINE_SMALL + 29.0;
    let run_h = required_h.max(440.0);
    let note_y = run_h - 29.0 - LINE_SMALL;
    let note_center = c.page_pos(pad_x + 8.5, note_y + LINE_SMALL / 2.0);
    let info_rect = Rect::from_min_size(
        pos2(note_center.x - 8.5, note_center.y - 8.5),
        vec2(17.0, 17.0),
    );
    c.image(&c.assets.icon_info, info_rect, theme.sub);
    c.text_at(
        pad_x + 17.0 + 7.0,
        note_y,
        "关闭启动器会停止服务。",
        fonts::regular(),
        13.0,
        theme.sub,
        LINE_SMALL,
        f32::INFINITY,
        1,
    );

    draw_running_footer(c, run_h, actions);
    run_h + 59.0
}

/// 验证码显示形式：四位一组空格分隔（保留前导零）；非 8 位原样显示。
fn grouped_code(code: &str) -> String {
    if code.len() == 8 && code.bytes().all(|byte| byte.is_ascii_digit()) {
        format!("{} {}", &code[..4], &code[4..])
    } else {
        code.to_owned()
    }
}

fn draw_running_footer(c: &mut Canvas, y: f32, actions: &mut Vec<Intent>) {
    let theme = c.theme;
    let rect = c.prect(0.0, y, WIDTH, 59.0);
    c.p.rect_filled(rect, 0.0, theme.wash);
    c.line(0.0, y, WIDTH, theme.line, 1.0);
    let center_y = y + 59.0 / 2.0;
    let (settings_resp, _) = flat_button(
        c,
        "run-settings",
        23.0,
        center_y,
        "设置",
        Some(&c.assets.icon_gear),
        16.0,
        13.0,
        LINE_SMALL,
        theme.sub,
        false,
        None,
        (8.0, 6.0),
    );
    if settings_resp.clicked() {
        actions.push(Intent::OpenSettings);
    }
    let (stop_resp, _) = flat_button(
        c,
        "run-stop",
        0.0,
        center_y,
        "停止服务",
        Some(&c.assets.icon_stop),
        16.0,
        13.0,
        LINE_SMALL,
        theme.alert,
        true,
        Some(649.0),
        (8.0, 6.0),
    );
    if stop_resp.clicked() {
        actions.push(Intent::StopService);
    }
}

// ---------------------------------------------------------------------------
// 设置页
// ---------------------------------------------------------------------------

fn draw_settings_page(
    c: &mut Canvas,
    model: &mut Model,
    active_running: bool,
    actions: &mut Vec<Intent>,
) -> f32 {
    let theme = c.theme;
    let pad_x = 36.0;
    let content_w = WIDTH - 2.0 * pad_x;
    let mut y = 18.0;
    c.text_at(
        pad_x,
        y,
        "启动设置",
        fonts::semibold(),
        22.0,
        theme.text,
        29.7,
        f32::INFINITY,
        1,
    );
    y += 29.7 + 16.0;

    let row_h = 70.0;
    c.line(pad_x, y, pad_x + content_w, theme.line, 1.0);
    draw_setting_labels(c, pad_x, y, row_h, "访问范围", "哪些设备可以访问文件夹");
    let (clicked, _) = segmented_right(
        c,
        672.0 - pad_x,
        y + row_h / 2.0,
        &["仅限本机", "局域网"],
        if model.draft.lan { 1 } else { 0 },
        "seg-lan",
    );
    if let Some(i) = clicked {
        model.draft.lan = i == 1;
        c.ui.ctx().request_repaint();
    }
    y += row_h;

    c.line(pad_x, y, pad_x + content_w, theme.line, 1.0);
    let verify_hint = if !model.draft.lan {
        "仅限本机时，无需输入验证码。"
    } else if model.draft.verify {
        "打开局域网地址时，先输入 8 位验证码。"
    } else {
        "开启后，打开局域网地址需先验证。"
    };
    draw_setting_labels(c, pad_x, y, row_h, "客户端验证", verify_hint);
    if toggle_right(
        c,
        "toggle-verify",
        672.0 - pad_x,
        y + row_h / 2.0,
        model.draft.verify,
        "客户端验证",
    ) {
        model.draft.verify = !model.draft.verify;
        c.ui.ctx().request_repaint();
    }
    y += row_h;

    let mut after_warning = false;
    if model.draft.lan {
        let (bold, body) = if model.draft.verify {
            (WARNING_VERIFY_BOLD, WARNING_VERIFY_BODY)
        } else {
            (WARNING_BOLD, WARNING_BODY)
        };
        y += warning_box(c, pad_x, y, content_w, bold, body, theme.tint, theme.alert);
        y += 10.0;
        after_warning = true;
    }

    if !after_warning {
        c.line(pad_x, y, pad_x + content_w, theme.line, 1.0);
    }
    let port_hint = if model.draft.fixed_port {
        "指定 1 到 65535 之间的端口"
    } else {
        "自动选择空闲端口"
    };
    draw_setting_labels(c, pad_x, y, row_h, "端口", port_hint);
    let fixed = model.draft.fixed_port;
    let right = 672.0 - pad_x;
    let input_w = 76.0;
    let seg_right_edge = if fixed { right - input_w - 9.0 } else { right };
    let (clicked_fixed, _) = segmented_right(
        c,
        seg_right_edge,
        y + row_h / 2.0,
        &["自动", "固定"],
        if fixed { 1 } else { 0 },
        "seg-port",
    );
    if let Some(i) = clicked_fixed {
        let new_fixed = i == 1;
        if new_fixed && !model.draft.fixed_port {
            c.ui.memory_mut(|m| m.request_focus(Id::unique(("chapbook", "port-input"))));
        }
        model.draft.fixed_port = new_fixed;
        c.ui.ctx().request_repaint();
    }
    if model.draft.fixed_port {
        let input_rect = c.prect(right - input_w, y + row_h / 2.0 - 17.5, input_w, 35.0);
        c.p.rect(
            input_rect,
            7.0,
            theme.surface,
            Stroke::new(1.0, theme.sub),
            StrokeKind::Inside,
        );
        let response = c.ui.put(
            input_rect,
            egui::TextEdit::singleline(&mut model.draft.port)
                .id(Id::unique(("chapbook", "port-input")))
                .font(FontId::new(14.0, fonts::mono()))
                .text_color(theme.text)
                .align(egui::Align2::CENTER_CENTER)
                .frame(egui::Frame::NONE)
                .margin(egui::Margin::symmetric(8, 6))
                .desired_width(input_w),
        );
        if response.has_focus() {
            c.p.rect_stroke(
                input_rect.expand(2.0),
                9.0,
                Stroke::new(2.0, theme.green),
                StrokeKind::Middle,
            );
        }
    }
    y += row_h;

    if !model.draft.valid() {
        c.text_at(
            pad_x,
            y,
            "请输入 1 到 65535 之间的整数。",
            fonts::regular(),
            13.0,
            theme.alert,
            LINE_SMALL,
            f32::INFINITY,
            1,
        );
        y += LINE_SMALL;
    }
    y += 9.0;
    let validate = model.draft.valid();

    c.line(pad_x, y, pad_x + content_w, theme.line, 1.0);
    draw_setting_labels(c, pad_x, y, row_h, "启动后自动打开浏览器", "");
    if toggle_right(
        c,
        "toggle-auto-open",
        672.0 - pad_x,
        y + row_h / 2.0,
        model.draft.auto_open_browser,
        "启动后自动打开浏览器",
    ) {
        model.draft.auto_open_browser = !model.draft.auto_open_browser;
        c.ui.ctx().request_repaint();
    }
    y += row_h;

    let footer_y = y + 16.0;
    let footer_h = 70.0;
    c.line(0.0, footer_y, WIDTH, theme.line, 1.0);
    if active_running {
        let note = c.galley(
            "下次启动服务时生效",
            fonts::regular(),
            13.0,
            theme.sub,
            LINE_SMALL,
            f32::INFINITY,
            1,
        );
        let note_pos = c.page_pos(pad_x, footer_y + (footer_h - note.size().y) / 2.0);
        c.p.galley(note_pos, note, theme.sub);
    }
    let center_y = footer_y + footer_h / 2.0;
    let save_label = if model.draft.lan && !model.config.lan {
        "保存并允许局域网访问"
    } else {
        "保存"
    };
    let (save_resp, save_w) = button_primary(
        c,
        "settings-save",
        0.0,
        center_y - 17.5,
        save_label,
        None,
        ButtonSpec::sf(),
        validate,
        Some(672.0 - pad_x),
    );
    if save_resp.clicked() && validate {
        actions.push(Intent::SaveSettings);
    }
    let cancel_text = c.galley(
        "取消",
        fonts::regular(),
        13.0,
        theme.sub,
        LINE_SMALL,
        f32::INFINITY,
        1,
    );
    let cancel_w = cancel_text.size().x + 16.0;
    let cancel_x = 672.0 - pad_x - save_w - 10.0 - cancel_w;
    let (cancel_resp, _) = flat_button(
        c,
        "settings-cancel",
        cancel_x,
        center_y,
        "取消",
        None,
        0.0,
        13.0,
        LINE_SMALL,
        theme.sub,
        false,
        None,
        (8.0, 6.0),
    );
    if cancel_resp.clicked() {
        actions.push(Intent::CancelSettings);
    }

    footer_y + footer_h
}

fn draw_setting_labels(c: &Canvas, x: f32, row_top: f32, row_h: f32, title: &str, hint: &str) {
    let h2_lh = 22.5;
    let small_lh = 19.5;
    let block_h = if hint.is_empty() {
        h2_lh
    } else {
        h2_lh + 3.0 + small_lh
    };
    let top = row_top + (row_h - block_h) / 2.0;
    c.text_at(
        x,
        top,
        title,
        fonts::semibold(),
        15.0,
        c.theme.text,
        h2_lh,
        f32::INFINITY,
        1,
    );
    if !hint.is_empty() {
        c.text_at(
            x,
            top + h2_lh + 3.0,
            hint,
            fonts::regular(),
            13.0,
            c.theme.sub,
            small_lh,
            f32::INFINITY,
            1,
        );
    }
}

// ---------------------------------------------------------------------------
// 提示页（sheet）
// ---------------------------------------------------------------------------

struct SheetLayout {
    title_y: f32,
    body_y: f32,
    actions_y: f32,
    height: f32,
}

fn sheet_header(c: &Canvas, title: &str, body: &str) -> (SheetLayout, Arc<Galley>, Arc<Galley>) {
    let pad_x = 36.0;
    let content_w = WIDTH - 2.0 * pad_x;
    let title_galley = c.galley(
        title,
        fonts::semibold(),
        21.0,
        c.theme.text,
        28.35,
        content_w,
        usize::MAX,
    );
    let mut body_job = LayoutJob::simple(
        body.to_owned(),
        FontId::new(13.0, fonts::regular()),
        c.theme.sub,
        content_w,
    );
    body_job.wrap.break_anywhere = true;
    if let Some(section) = body_job.sections.first_mut() {
        section.format.line_height = Some(LINE_SMALL);
    }
    let body_galley = c.p.layout_job(body_job);
    let title_y = 28.0;
    let body_y = title_y + title_galley.size().y + 8.0;
    let actions_y = body_y + body_galley.size().y + 20.0;
    let height = actions_y + 39.0 + 32.0;
    (
        SheetLayout {
            title_y,
            body_y,
            actions_y,
            height,
        },
        title_galley,
        body_galley,
    )
}

fn draw_sheet_titles(
    c: &mut Canvas,
    layout: &SheetLayout,
    title: &Arc<Galley>,
    body: &Arc<Galley>,
) {
    let pad_x = 36.0;
    c.p.galley(
        c.page_pos(pad_x, layout.title_y),
        title.clone(),
        c.theme.text,
    );
    c.p.galley(c.page_pos(pad_x, layout.body_y), body.clone(), c.theme.sub);
}

fn cancel_button(
    c: &mut Canvas,
    id: &str,
    right: f32,
    y: f32,
    label: &str,
    actions: &mut Vec<Intent>,
) -> f32 {
    let text = c.galley(
        label,
        fonts::regular(),
        14.0,
        c.theme.text,
        LINE_BODY,
        f32::INFINITY,
        1,
    );
    let w = text.size().x + 16.0;
    let (resp, _) = flat_button(
        c,
        id,
        right - w,
        y,
        label,
        None,
        0.0,
        14.0,
        LINE_BODY,
        c.theme.text,
        false,
        None,
        (8.0, 6.0),
    );
    if resp.clicked() {
        actions.push(Intent::DismissSheet);
    }
    w
}

fn draw_lan_confirm(
    c: &mut Canvas,
    target: &Folder,
    verify: bool,
    actions: &mut Vec<Intent>,
) -> f32 {
    let theme = c.theme;
    let title = "允许局域网访问这个文件夹？";
    let (layout, title_g, body_g) = sheet_header(c, title, &target.display);
    draw_sheet_titles(c, &layout, &title_g, &body_g);
    let pad_x = 36.0;
    let content_w = WIDTH - 2.0 * pad_x;
    let warning_y = layout.body_y + body_g.size().y + 20.0;
    let (bold, body) = if verify {
        (WARNING_VERIFY_BOLD, WARNING_VERIFY_BODY)
    } else {
        (WARNING_BOLD, WARNING_BODY)
    };
    let warn_h = warning_box(
        c,
        pad_x,
        warning_y,
        content_w,
        bold,
        body,
        theme.tint,
        theme.alert,
    );
    let actions_y = warning_y + warn_h + 10.0;
    let right = 672.0 - pad_x;
    let (primary_resp, primary_w) = button_primary(
        c,
        "lan-allow",
        0.0,
        actions_y,
        "允许并启动",
        None,
        ButtonSpec::primary_default(),
        true,
        Some(right),
    );
    if primary_resp.clicked() {
        actions.push(Intent::AllowLan);
    }
    cancel_button(
        c,
        "lan-cancel",
        right - primary_w - 12.0,
        actions_y + 19.5,
        "取消",
        actions,
    );
    actions_y + 39.0 + 32.0
}

fn draw_port_error(c: &mut Canvas, target: &Folder, port: u16, actions: &mut Vec<Intent>) -> f32 {
    let title = format!("端口 {port} 已被占用");
    let body = format!(
        "无法启动「{}」。可以临时使用空闲端口，或在设置中修改固定端口。",
        target.name
    );
    let (layout, title_g, body_g) = sheet_header(c, &title, &body);
    draw_sheet_titles(c, &layout, &title_g, &body_g);
    let pad_x = 36.0;
    let right = 672.0 - pad_x;
    let (retry_resp, retry_w) = button_primary(
        c,
        "port-retry",
        0.0,
        layout.actions_y,
        "这次用自动端口",
        None,
        ButtonSpec::primary_default(),
        true,
        Some(right),
    );
    if retry_resp.clicked() {
        actions.push(Intent::RetryAutoPort);
    }
    let (settings_resp, settings_w) = button_secondary(
        c,
        "port-settings",
        right - retry_w - 12.0,
        layout.actions_y,
        "设置",
        39.0,
        16.0,
    );
    if settings_resp.clicked() {
        actions.push(Intent::OpenSettings);
    }
    cancel_button(
        c,
        "port-cancel",
        right - retry_w - 12.0 - settings_w - 12.0,
        layout.actions_y + 19.5,
        "返回",
        actions,
    );
    layout.height
}

fn draw_missing(c: &mut Canvas, folder: &Folder, actions: &mut Vec<Intent>) -> f32 {
    let title = format!("找不到「{}」", folder.name);
    let body = format!("{} 可能已移动或删除。", folder.display);
    let (layout, title_g, body_g) = sheet_header(c, &title, &body);
    draw_sheet_titles(c, &layout, &title_g, &body_g);
    let pad_x = 36.0;
    let right = 672.0 - pad_x;
    let (primary_resp, primary_w) = button_primary(
        c,
        "missing-reselect",
        0.0,
        layout.actions_y,
        "重新选择文件夹…",
        None,
        ButtonSpec::primary_default(),
        true,
        Some(right),
    );
    if primary_resp.clicked() {
        actions.push(Intent::ReselectFolder);
    }
    cancel_button(
        c,
        "missing-cancel",
        right - primary_w - 12.0,
        layout.actions_y + 19.5,
        "取消",
        actions,
    );
    layout.height
}

fn draw_folder_error(
    c: &mut Canvas,
    folder: &Folder,
    message: &str,
    actions: &mut Vec<Intent>,
) -> f32 {
    let title = "无法读取这个文件夹";
    let body = format!("{}\n{}", folder.display, message);
    let (layout, title_g, body_g) = sheet_header(c, title, &body);
    draw_sheet_titles(c, &layout, &title_g, &body_g);
    let pad_x = 36.0;
    let right = 672.0 - pad_x;
    let (primary_resp, primary_w) = button_primary(
        c,
        "folder-error-reselect",
        0.0,
        layout.actions_y,
        "重新选择文件夹…",
        None,
        ButtonSpec::primary_default(),
        true,
        Some(right),
    );
    if primary_resp.clicked() {
        actions.push(Intent::ReselectFolder);
    }
    cancel_button(
        c,
        "folder-error-cancel",
        right - primary_w - 12.0,
        layout.actions_y + 19.5,
        "取消",
        actions,
    );
    layout.height
}

fn draw_start_error(
    c: &mut Canvas,
    target: &Folder,
    message: &str,
    actions: &mut Vec<Intent>,
) -> f32 {
    let title = format!("无法启动「{}」", target.name);
    let (layout, title_g, body_g) = sheet_header(c, &title, message);
    draw_sheet_titles(c, &layout, &title_g, &body_g);
    let pad_x = 36.0;
    let right = 672.0 - pad_x;
    let (reselect_resp, reselect_w) = button_primary(
        c,
        "start-error-reselect",
        0.0,
        layout.actions_y,
        "重新选择文件夹…",
        None,
        ButtonSpec::primary_default(),
        true,
        Some(right),
    );
    if reselect_resp.clicked() {
        actions.push(Intent::ReselectFolder);
    }
    let (settings_resp, settings_w) = button_secondary(
        c,
        "start-error-settings",
        right - reselect_w - 12.0,
        layout.actions_y,
        "设置",
        39.0,
        16.0,
    );
    if settings_resp.clicked() {
        actions.push(Intent::OpenSettings);
    }
    cancel_button(
        c,
        "start-error-cancel",
        right - reselect_w - 12.0 - settings_w - 12.0,
        layout.actions_y + 19.5,
        "返回",
        actions,
    );
    layout.height
}

fn draw_runtime_error(c: &mut Canvas, detail: &str, actions: &mut Vec<Intent>) -> f32 {
    let title = "服务意外停止";
    let body = format!("此地址已停止提供文件夹浏览。\n{detail}");
    let (layout, title_g, body_g) = sheet_header(c, title, &body);
    draw_sheet_titles(c, &layout, &title_g, &body_g);
    let right = 672.0 - 36.0;
    let (back_resp, _) = button_primary(
        c,
        "runtime-back",
        0.0,
        layout.actions_y,
        "返回",
        None,
        ButtonSpec::primary_default(),
        true,
        Some(right),
    );
    if back_resp.clicked() {
        actions.push(Intent::DismissSheet);
    }
    layout.height
}

// ---------------------------------------------------------------------------
// 拖入遮罩与轻提示
// ---------------------------------------------------------------------------

fn draw_drag_overlay(c: &mut Canvas) {
    let theme = c.theme;
    let h = c.ui.max_rect().height();
    let overlay = Rect::from_min_size(
        c.window_pos(9.0, 9.0),
        vec2(WIDTH - 18.0, (h - 18.0).max(20.0)),
    );
    c.p.rect_filled(overlay, 10.0, fade(theme.paper, 0.95));
    let dashed = |p: &egui::Painter, a: Pos2, b: Pos2, color: Color32, width: f32| {
        let dash = 7.0f32;
        let gap = 5.0f32;
        let total = (b - a).length();
        if total <= 0.0 {
            return;
        }
        let dir = (b - a) / total;
        let mut s = 0.0;
        while s < total {
            let e = (s + dash).min(total);
            p.line_segment([a + dir * s, a + dir * e], Stroke::new(width, color));
            s += dash + gap;
        }
    };
    let green = theme.green;
    dashed(&c.p, overlay.left_top(), overlay.right_top(), green, 2.0);
    dashed(
        &c.p,
        overlay.right_top(),
        overlay.right_bottom(),
        green,
        2.0,
    );
    dashed(
        &c.p,
        overlay.right_bottom(),
        overlay.left_bottom(),
        green,
        2.0,
    );
    dashed(&c.p, overlay.left_bottom(), overlay.left_top(), green, 2.0);
    let text = c.galley(
        "松开以打开文件夹",
        fonts::regular(),
        22.0,
        theme.ink,
        33.0,
        f32::INFINITY,
        1,
    );
    let pos = overlay.center() - text.size() / 2.0;
    c.p.galley(pos, text, theme.ink);
}

fn draw_toast(c: &mut Canvas, toast: Option<&Toast>) {
    let Some(toast) = toast else {
        return;
    };
    if Instant::now() >= toast.until {
        return;
    }
    let theme = c.theme;
    let galley = c.galley(
        &toast.text,
        fonts::regular(),
        13.0,
        theme.paper,
        LINE_SMALL,
        WIDTH * 0.85 - 28.0,
        1,
    );
    let width = (galley.size().x + 28.0).min(WIDTH * 0.85);
    let height = galley.size().y + 16.0;
    let x = (WIDTH - width) / 2.0;
    let rect = c.wrect(x, 10.0, width, height);
    c.p.rect_filled(rect.translate(vec2(0.0, 2.0)), 8.0, rgba(0, 0, 0, 34));
    c.p.rect_filled(rect, 8.0, theme.ink);
    c.p.galley(
        pos2(rect.left() + 14.0, rect.top() + 8.0),
        galley,
        theme.paper,
    );
}
