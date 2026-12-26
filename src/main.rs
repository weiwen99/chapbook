//! chapbook — a simple static file server.

use std::net::SocketAddr;

use chapbook::opts::Opts;
use chapbook::routes::{self, AppOptions};
use clap::Parser;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let opts = Opts::parse();
    tracing::info!(
        root = %opts.root.display(),
        host = %opts.host,
        port = opts.port,
        "server parameters"
    );

    // 初始化 app (token / 可选验证码生成) 先于 bind: 初始化失败记录清晰错误并退出,
    // 绝不降级为弱 token 运行.
    let (app, verify_code) = match routes::app_with_options(
        opts.root,
        AppOptions {
            verify: opts.verify,
        },
    ) {
        Ok(pair) => pair,
        Err(e) => {
            if opts.verify {
                tracing::error!(error = %e, "客户端验证初始化失败");
            } else {
                tracing::error!(error = %e, "failed to initialize server (token generation)");
            }
            std::process::exit(1);
        }
    };

    let listener = match tokio::net::TcpListener::bind((opts.host.as_str(), opts.port)).await {
        Ok(listener) => listener,
        Err(e) => {
            tracing::error!(error = %e, host = %opts.host, port = opts.port, "failed to bind");
            std::process::exit(1);
        }
    };

    if let Some(code) = verify_code.as_deref()
        && let (Some(first), Some(last)) = (code.get(..4), code.get(4..))
    {
        if bind_host_is_loopback(&opts.host) {
            tracing::info!(
                "客户端验证已开启。验证码：{first} {last}。当前仅限本机，无需输入验证码。"
            );
        } else {
            tracing::info!(
                "客户端验证已开启。验证码：{first} {last}。回环连接免验证。连接未加密，请只在可信网络中使用。"
            );
        }
    }

    if let Err(e) = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    {
        tracing::error!(error = %e, "server error");
        std::process::exit(1);
    }
    tracing::info!("server stopped.");
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

/// 启动日志文案的监听范围判定（`--host` bind 串）：字面 `localhost` 或可解析为
/// 回环 IP 时才判“仅监听回环”；`0.0.0.0`、`::`、具体非回环 IP 或主机名均判监听
/// 非回环。只影响文案，不影响请求门禁（门禁看实际 peer IP）。
fn bind_host_is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bind_host_loopback_classification() {
        for host in ["localhost", "LOCALHOST", "127.0.0.1", "127.0.0.2", "::1"] {
            assert!(bind_host_is_loopback(host), "{host}");
        }
        for host in ["0.0.0.0", "::", "192.168.1.24", "example.local", "[::1]"] {
            assert!(!bind_host_is_loopback(host), "{host}");
        }
    }
}
