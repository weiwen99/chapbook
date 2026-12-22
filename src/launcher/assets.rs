//! 启动器内嵌位图：品牌横版标志、扉页山水与线性图标（白色蒙版，绘制时着色）。
//!
//! 位图由仓库 `docs/brand/` 的 SVG 与交互稿中的山水路径在构建前栅格化得到，
//! 见 `src/launcher/assets/README.md`。嵌入后启动器保持单文件分发。

use eframe::egui::{ColorImage, Context, IconData, TextureHandle, TextureOptions};

pub const LOGO_LIGHT_PNG: &[u8] = include_bytes!("assets/logo-light.png");
pub const LOGO_DARK_PNG: &[u8] = include_bytes!("assets/logo-dark.png");
pub const LAKE_LIGHT_PNG: &[u8] = include_bytes!("assets/lake-light.png");
pub const LAKE_DARK_PNG: &[u8] = include_bytes!("assets/lake-dark.png");
pub const APP_ICON_PNG: &[u8] = include_bytes!("assets/icon.png");

pub const ICON_FOLDER_PNG: &[u8] = include_bytes!("assets/icons/folder.png");
pub const ICON_GO_PNG: &[u8] = include_bytes!("assets/icons/go.png");
pub const ICON_LOCK_PNG: &[u8] = include_bytes!("assets/icons/lock.png");
pub const ICON_NET_PNG: &[u8] = include_bytes!("assets/icons/net.png");
pub const ICON_GEAR_PNG: &[u8] = include_bytes!("assets/icons/gear.png");
pub const ICON_COPY_PNG: &[u8] = include_bytes!("assets/icons/copy.png");
pub const ICON_OPEN_PNG: &[u8] = include_bytes!("assets/icons/open.png");
pub const ICON_STOP_PNG: &[u8] = include_bytes!("assets/icons/stop.png");
pub const ICON_CHECK_PNG: &[u8] = include_bytes!("assets/icons/check.png");
pub const ICON_INFO_PNG: &[u8] = include_bytes!("assets/icons/info.png");

pub struct Assets {
    pub logo_light: TextureHandle,
    pub logo_dark: TextureHandle,
    pub lake_light: TextureHandle,
    pub lake_dark: TextureHandle,
    pub icon_folder: TextureHandle,
    pub icon_go: TextureHandle,
    pub icon_lock: TextureHandle,
    pub icon_net: TextureHandle,
    pub icon_gear: TextureHandle,
    pub icon_copy: TextureHandle,
    pub icon_open: TextureHandle,
    pub icon_stop: TextureHandle,
    pub icon_check: TextureHandle,
    pub icon_info: TextureHandle,
}

impl Assets {
    pub fn load(ctx: &Context) -> Self {
        let load = |name: &str, bytes: &[u8]| {
            let (w, h, rgba) = decode_rgba(bytes).unwrap_or_else(|err| {
                panic!("内嵌图片 {name} 解码失败：{err}");
            });
            let image = ColorImage::from_rgba_unmultiplied([w, h], &rgba);
            ctx.load_texture(name, image, TextureOptions::LINEAR)
        };
        Self {
            logo_light: load("chapbook-logo-light", LOGO_LIGHT_PNG),
            logo_dark: load("chapbook-logo-dark", LOGO_DARK_PNG),
            lake_light: load("chapbook-lake-light", LAKE_LIGHT_PNG),
            lake_dark: load("chapbook-lake-dark", LAKE_DARK_PNG),
            icon_folder: load("chapbook-icon-folder", ICON_FOLDER_PNG),
            icon_go: load("chapbook-icon-go", ICON_GO_PNG),
            icon_lock: load("chapbook-icon-lock", ICON_LOCK_PNG),
            icon_net: load("chapbook-icon-net", ICON_NET_PNG),
            icon_gear: load("chapbook-icon-gear", ICON_GEAR_PNG),
            icon_copy: load("chapbook-icon-copy", ICON_COPY_PNG),
            icon_open: load("chapbook-icon-open", ICON_OPEN_PNG),
            icon_stop: load("chapbook-icon-stop", ICON_STOP_PNG),
            icon_check: load("chapbook-icon-check", ICON_CHECK_PNG),
            icon_info: load("chapbook-icon-info", ICON_INFO_PNG),
        }
    }

    pub fn logo(&self, dark: bool) -> &TextureHandle {
        if dark {
            &self.logo_dark
        } else {
            &self.logo_light
        }
    }

    pub fn lake(&self, dark: bool) -> &TextureHandle {
        if dark {
            &self.lake_dark
        } else {
            &self.lake_light
        }
    }
}

pub fn app_icon() -> Option<IconData> {
    let (width, height, rgba) = decode_rgba(APP_ICON_PNG).ok()?;
    Some(IconData {
        rgba,
        width: width as u32,
        height: height as u32,
    })
}

fn decode_rgba(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let output_size = reader
        .output_buffer_size()
        .ok_or_else(|| "图片尺寸过大".to_owned())?;
    let mut buf = vec![0; output_size];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return Err(format!(
            "预期 RGBA8，实际 {:?}/{:?}",
            info.color_type, info.bit_depth
        ));
    }
    let pixels = &buf[..info.buffer_size()];
    Ok((info.width as usize, info.height as usize, pixels.to_vec()))
}
