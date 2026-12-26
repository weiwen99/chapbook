//! 库入口: chapbook — a simple static file server.

pub mod assets;
mod books;
#[cfg(windows)]
pub mod desktop;
pub mod highlight;
pub mod listing;
pub mod markdown;
pub mod math;
pub mod meta;
pub mod office;
pub mod opts;
pub mod org;
pub mod render;
pub mod routes;
pub mod sort;
mod verify;
