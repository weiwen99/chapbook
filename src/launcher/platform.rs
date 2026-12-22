//! 与平台相关的系统集成：默认浏览器打开与原生文件夹选择。

use std::io;
use std::path::PathBuf;
#[cfg(not(windows))]
use std::process::{Command, Stdio};
#[cfg(not(windows))]
use std::time::{Duration, Instant};

/// 用系统默认浏览器打开 URL。
///
/// 只在独立工作线程中调用，避免 xdg-open 等启动器阻塞界面；不经过 shell，
/// URL 由启动器根据本机监听地址生成，不接受任意用户字符串。
#[cfg(not(windows))]
pub fn open_url(url: &str) -> io::Result<()> {
    let (program, args, fallback) = if cfg!(target_os = "macos") {
        ("open", vec![url], None)
    } else {
        ("xdg-open", vec![url], Some(("gio", vec!["open", url])))
    };
    match spawn_detached(program, &args) {
        Ok(()) => Ok(()),
        Err(primary) => match fallback {
            Some((alt, alt_args)) => spawn_detached(alt, &alt_args).map_err(|fallback| {
                io::Error::new(
                    fallback.kind(),
                    format!("{program} 失败：{primary}；{alt} 失败：{fallback}"),
                )
            }),
            None => Err(primary),
        },
    }
}

#[cfg(not(windows))]
fn spawn_detached(program: &str, args: &[&str]) -> io::Result<()> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    // xdg-open 之后可能继续等浏览器退出。短暂观察以捕获立即失败后改用后备命令；
    // 仍在执行的子进程交给回收线程，不占住调用线程。
    let deadline = Instant::now() + Duration::from_millis(900);
    loop {
        if let Some(status) = child.try_wait()? {
            return if status.success() {
                Ok(())
            } else {
                Err(io::Error::other(format!("{program} 退出状态：{status}")))
            };
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = std::thread::Builder::new()
        .name("chapbook-browser-wait".to_owned())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(())
}

#[cfg(windows)]
pub fn open_url(url: &str) -> io::Result<()> {
    chapbook::desktop::open(std::ffi::OsStr::new(url))
}

/// 打开系统文件夹选择框；取消返回 `None`。
pub fn pick_folder() -> Option<PathBuf> {
    rfd::FileDialog::new().set_title("选择文件夹").pick_folder()
}
