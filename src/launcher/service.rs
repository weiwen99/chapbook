//! 同进程内嵌的 Chapbook 服务生命周期与端口/局域网处理。

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

pub const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// 启动失败分类：固定端口占用单独提示，其他错误显示错误详情。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StartFailure {
    PortInUse { port: u16 },
    Other(String),
}

pub struct RunningService {
    runtime: Option<tokio::runtime::Runtime>,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    done_rx: Receiver<io::Result<()>>,
    finished: Option<io::Result<()>>,
    stopped: bool,
    pub port: u16,
    pub lan_ip: Option<String>,
    /// 开启客户端验证时本次启动生成的 8 位验证码；关闭时为 `None`。
    pub verify_code: Option<String>,
}

/// 启动内嵌服务。`port == None` 表示自动选择空闲端口。
/// `wake` 在服务意外结束时被调用，用于唤醒 GUI 重绘。
pub fn start(
    root: PathBuf,
    lan: bool,
    port: Option<u16>,
    verify: bool,
    wake: impl Fn() + Send + 'static,
) -> Result<RunningService, StartFailure> {
    let ip = if lan {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    };
    let std_listener = std::net::TcpListener::bind((ip, port.unwrap_or(0))).map_err(|err| {
        if err.kind() == io::ErrorKind::AddrInUse
            && let Some(port) = port
        {
            return StartFailure::PortInUse { port };
        }
        StartFailure::Other(bind_error_message(port, &err))
    })?;
    let local = std_listener
        .local_addr()
        .map_err(|err| StartFailure::Other(format!("无法获取本机服务地址：{err}")))?;
    std_listener
        .set_nonblocking(true)
        .map_err(|err| StartFailure::Other(format!("无法配置本地服务监听：{err}")))?;

    let (app, verify_code) =
        chapbook::routes::app_with_options(root, chapbook::routes::AppOptions { verify }).map_err(
            |err| {
                if verify {
                    StartFailure::Other("无法启动客户端验证，请重试。".to_owned())
                } else {
                    StartFailure::Other(format!("无法初始化服务：{err}"))
                }
            },
        )?;

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .thread_name("chapbook-launcher")
        .build()
        .map_err(|err| StartFailure::Other(format!("无法启动服务运行环境：{err}")))?;

    let listener = {
        let _guard = runtime.enter();
        tokio::net::TcpListener::from_std(std_listener)
            .map_err(|err| StartFailure::Other(format!("无法注册本地服务监听：{err}")))?
    };

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let (result_tx, result_rx) = mpsc::channel::<io::Result<()>>();
    let server = runtime.spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async {
            let _ = shutdown_rx.await;
        })
        .await
    });
    runtime.spawn(async move {
        let result = match server.await {
            Ok(result) => result,
            Err(err) => Err(io::Error::other(format!("服务任务异常退出：{err}"))),
        };
        let _ = result_tx.send(result);
        wake();
    });

    let lan_ip = if lan { pick_lan_ipv4() } else { None };
    Ok(RunningService {
        runtime: Some(runtime),
        shutdown: Some(shutdown_tx),
        done_rx: result_rx,
        finished: None,
        stopped: false,
        port: local.port(),
        lan_ip,
        verify_code,
    })
}

fn bind_error_message(port: Option<u16>, err: &io::Error) -> String {
    match (err.kind(), port) {
        (io::ErrorKind::PermissionDenied, Some(port)) => {
            format!("没有权限监听端口 {port}。请在设置中改用 1024 以上的端口，或选择自动端口。")
        }
        (_, Some(port)) => format!("无法监听端口 {port}：{err}"),
        (_, None) => format!("无法选择空闲端口：{err}"),
    }
}

/// 选择一个用于局域网访问的 IPv4 地址：优先私有网段，其次其他非回环非链路本地地址。
pub fn pick_lan_ipv4() -> Option<String> {
    let mut fallback = None;
    for iface in if_addrs::get_if_addrs().ok()? {
        let IpAddr::V4(ip) = iface.ip() else {
            continue;
        };
        if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() {
            continue;
        }
        if ip.is_private() {
            return Some(ip.to_string());
        }
        if fallback.is_none() {
            fallback = Some(ip.to_string());
        }
    }
    fallback
}

impl RunningService {
    /// 优雅停止，最多等待 2 秒；超时后不再等待工作线程。
    pub fn stop(&mut self) -> io::Result<()> {
        if self.stopped {
            return Ok(());
        }
        self.stopped = true;
        if let Some(result) = self.finished.take() {
            if let Some(runtime) = self.runtime.take() {
                runtime.shutdown_timeout(Duration::ZERO);
            }
            return result;
        }
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        let result = self.done_rx.recv_timeout(SHUTDOWN_TIMEOUT);
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_timeout(Duration::ZERO);
        }
        match result {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("服务未在 {} 秒内停止", SHUTDOWN_TIMEOUT.as_secs()),
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(io::Error::other("服务停止时未收到退出结果"))
            }
        }
    }

    /// 检查服务是否在运行中意外结束（非用户停止）。正常运行时返回 None。
    pub fn try_stopped(&mut self) -> Option<String> {
        if self.finished.is_none() {
            match self.done_rx.try_recv() {
                Ok(result) => self.finished = Some(result),
                Err(mpsc::TryRecvError::Empty) => return None,
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.finished = Some(Err(io::Error::other("服务停止时未收到退出结果")));
                }
            }
        }
        match self.finished.as_ref() {
            Some(Ok(())) => Some("服务已停止。".to_owned()),
            Some(Err(err)) => Some(format!("服务运行失败：{err}")),
            None => None,
        }
    }
}

impl Drop for RunningService {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn temp_root() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("hello.txt"), "hello from chapbook").unwrap();
        dir
    }

    #[test]
    fn local_service_serves_and_stops() {
        let root = temp_root();
        let mut service = start(root.path().to_path_buf(), false, None, false, || {}).unwrap();
        assert_ne!(service.port, 0);
        assert!(service.try_stopped().is_none());

        let mut stream = std::net::TcpStream::connect(("127.0.0.1", service.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream
            .write_all(
                format!(
                    "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                    service.port
                )
                .as_bytes(),
            )
            .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(
            response.starts_with("HTTP/1.1 200"),
            "unexpected response: {}",
            response.chars().take(120).collect::<String>()
        );
        assert!(response.contains("hello.txt"));

        let started = std::time::Instant::now();
        service.stop().unwrap();
        assert!(started.elapsed() < SHUTDOWN_TIMEOUT + Duration::from_millis(200));
        assert!(std::net::TcpStream::connect(("127.0.0.1", service.port)).is_err());
    }

    #[test]
    fn fixed_port_conflict_is_reported() {
        let holder = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = holder.local_addr().unwrap().port();
        let root = temp_root();
        let result = start(root.path().to_path_buf(), false, Some(port), false, || {});
        match result {
            Err(StartFailure::PortInUse { port: reported }) => assert_eq!(reported, port),
            Err(other) => panic!("expected PortInUse, got {other:?}"),
            Ok(_) => panic!("expected bind failure"),
        }
    }

    #[test]
    fn verify_codes_are_returned_when_enabled_and_none_when_disabled() {
        let root = temp_root();
        let mut plain = start(root.path().to_path_buf(), false, None, false, || {}).unwrap();
        assert_eq!(plain.verify_code, None);
        plain.stop().unwrap();

        let mut first = start(root.path().to_path_buf(), false, None, true, || {}).unwrap();
        let code = first.verify_code.clone().expect("verify code");
        assert_eq!(code.len(), 8);
        assert!(code.bytes().all(|b| b.is_ascii_digit()));
        first.stop().unwrap();

        let mut second = start(root.path().to_path_buf(), false, None, true, || {}).unwrap();
        let code2 = second.verify_code.clone().expect("verify code");
        assert_eq!(code2.len(), 8);
        assert_ne!(code, code2);
        second.stop().unwrap();
    }
}
