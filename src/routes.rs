//! HTTP 路由.

use std::collections::{HashMap, HashSet};
use std::io;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::extract::path::ErrorKind;
use axum::extract::rejection::{ExtensionRejection, PathRejection};
use axum::extract::{ConnectInfo, Form, FromRequest, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use maud::html;
use tokio::sync::Semaphore;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::listing::ListingOptions;
use crate::meta::{
    content_disposition, display_path_markup, display_path_text, encode_relative_path,
    escape_os_name,
};
use crate::render::VerifyView;
use crate::verify::{self, VerifyState};
use crate::{assets, books, highlight, listing, markdown, office, org, render, sort::SortBy};

#[derive(Clone)]
struct AppState {
    /// 提供服务的文件系统根目录 (启动时已 canonicalize)
    root: PathBuf,
    /// 递归搜索并发门: 容量固定 1, 非空查询同一时刻只允许一个阻塞扫描.
    search_gate: Arc<Semaphore>,
    /// Office / 书籍转换与归档索引共用容量 1; 各格式在转换前检查输入预算.
    /// 忙即失败不排队 (fragment 占位 / 完整页 503 + Retry-After).
    document_gate: Arc<Semaphore>,
    /// 漫画图片按需解压: 容量 2, async 等待, 不能因浏览器并发加载而丢页.
    page_gate: Arc<Semaphore>,
    /// 本机打开 (native-open) 随机令牌: 从系统安全随机源生成 16 字节的 hex.
    /// 绝不写入日志; 仅嵌入 loopback 可信页面, 且仅 POST 校验链通过时使用.
    token: String,
    /// 本机打开执行器 (生产 PlatformOpener; 测试注入 RecordingOpener/FailingOpener).
    opener: Arc<dyn OpenWith>,
    /// 可选客户端验证状态；`None` 时与基线完全一致（无校验层、无 /__/verify 路由）。
    verify: Option<Arc<VerifyState>>,
}

/// 路由构造选项。
#[derive(Clone, Copy, Debug, Default)]
pub struct AppOptions {
    pub verify: bool,
}

/// 元信息 API / 搜索 / native-open / 静态资源与文件服务路由 (客户端验证关闭).
pub fn app(root: PathBuf) -> io::Result<Router> {
    let (app, _) = app_with_options(root, AppOptions::default())?;
    Ok(app)
}

/// 带选项的路由构造：`verify == true` 时生成一次性验证码并安装验证页/校验层，
/// 返回生成的 8 位数字验证码；关闭时返回 `None` 且路由与基线完全一致。
pub fn app_with_options(
    root: PathBuf,
    options: AppOptions,
) -> io::Result<(Router, Option<String>)> {
    let token = generate_token()?;
    let (verify, code) = if options.verify {
        let state = VerifyState::new()?;
        let code = state.code().to_owned();
        (Some(Arc::new(state)), Some(code))
    } else {
        (None, None)
    };
    let opener: Arc<dyn OpenWith> = Arc::new(PlatformOpener);
    Ok((app_with(root, token, opener, verify), code))
}

/// 私有状态装配: 唯一以 AppState 构造 Router 的入口; 同时创建搜索并发门
/// (Semaphore(1)). 私有 — 不对外暴露 gate/opener/token 等测试适配能力.
fn app_with(
    root: PathBuf,
    token: String,
    opener: Arc<dyn OpenWith>,
    verify: Option<Arc<VerifyState>>,
) -> Router {
    let state = AppState {
        root,
        search_gate: Arc::new(Semaphore::new(1)),
        document_gate: Arc::new(Semaphore::new(1)),
        page_gate: Arc::new(Semaphore::new(2)),
        token,
        opener,
        verify: verify.clone(),
    };
    let mut router = Router::new()
        .route("/__/status", get(status))
        .route("/__/search", get(serve_search))
        .route("/__/native-open", post(native_open))
        .route("/__/static/{*path}", get(static_asset))
        .route("/__/book-page/{*path}", get(serve_book_page))
        .route("/__/tree", get(serve_tree))
        .route("/__/tree/{*path}", get(serve_tree))
        .route("/", get(serve_path))
        .route("/{*path}", get(serve_path));
    if let Some(verify_state) = verify {
        router = router
            .route("/__/verify", get(verify_page).post(verify_submit))
            .layer(middleware::from_fn_with_state(verify_state, verify_gate));
    }
    router.with_state(state)
}

/// 启动时从系统安全随机源读取 16 字节; 失败则拒绝启动, 不降级为弱 token.
fn generate_token() -> io::Result<String> {
    random_hex_token()
}

/// 16 字节系统随机数的 32 位小写 hex；native-open token 与会话 token 共用。
pub(crate) fn random_hex_token() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(32);
    for byte in bytes {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(hex)
}

/// 本机打开执行器 seam (私有): 同步打开路径, spawn 失败返回 io::Error.
trait OpenWith: Send + Sync {
    fn open(&self, path: &Path) -> io::Result<()>;
}

/// 生产 adapter: Linux `xdg-open` / macOS `open` / Windows ShellExecuteExW.
/// Unix opener 使用 null stdio、kill_on_drop 与异步 reaper; Windows 直接传
/// UTF-16 文件路径给系统关联, 无 cmd/PowerShell、无命令字符串拼接.
struct PlatformOpener;

#[cfg(not(windows))]
impl OpenWith for PlatformOpener {
    fn open(&self, path: &Path) -> io::Result<()> {
        let program = if cfg!(target_os = "linux") {
            "xdg-open"
        } else if cfg!(target_os = "macos") {
            "open"
        } else {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "native-open is not supported on this platform",
            ));
        };
        let child = tokio::process::Command::new(program)
            .arg(path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let _handle = spawn_reaper(child);
        Ok(())
    }
}

#[cfg(windows)]
impl OpenWith for PlatformOpener {
    fn open(&self, path: &Path) -> io::Result<()> {
        crate::desktop::open(path.as_os_str())
    }
}

/// 私有 reaper: 普通 tokio::spawn 异步 wait 子进程; wait 失败仅 warn.
/// runtime shutdown 时 wait 任务随 runtime 丢弃, child drop 触发 kill-on-drop,
/// 保证 Ctrl-C 不被挂起的 opener 阻塞.
#[cfg(any(not(windows), test))]
fn spawn_reaper(mut child: tokio::process::Child) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if let Err(e) = child.wait().await {
            tracing::warn!(error = %e, "native-open: child wait failed");
        }
    })
}

/// 字面 loopback Host 判定: `localhost` (大小写不敏感) / `127.0.0.1` (exact) /
/// `[::1]` (bracketed), 各可带任意端口后缀; 其余一律 false (fail closed).
fn host_is_loopback(host: &str) -> bool {
    let bytes = host.as_bytes();
    let host_part = if let Some(rest) = bytes.strip_prefix(b"[") {
        // bracketed IPv6: 必须 `[::1]` 或 `[::1]:<任意端口>`
        let Some(end) = rest.iter().position(|&b| b == b']') else {
            return false;
        };
        let tail = &rest[end + 1..];
        if !(tail.is_empty() || (tail.starts_with(b":") && tail.len() > 1)) {
            return false;
        }
        &rest[..end]
    } else {
        // 非 bracketed: 可选 `:<任意端口>` 后缀; host 部分含冒号 (未加括号的
        // IPv6 或多余冒号) 一律拒绝 (fail closed)
        match bytes.iter().rposition(|&b| b == b':') {
            Some(idx) => {
                if idx == 0 || idx + 1 == bytes.len() {
                    return false;
                }
                let host_part = &bytes[..idx];
                if host_part.contains(&b':') {
                    return false;
                }
                host_part
            }
            None => bytes,
        }
    };
    host_part.eq_ignore_ascii_case(b"localhost")
        || host_part.eq_ignore_ascii_case(b"127.0.0.1")
        || host_part.eq_ignore_ascii_case(b"::1")
}

/// token 嵌入条件 (目录页/搜索页): ConnectInfo 提取成功 + peer loopback +
/// Host 字面 loopback; 任一不满足即 false (fail closed, 无 ConnectInfo 亦不嵌入).
fn native_controls_allowed(
    connect: &Result<ConnectInfo<SocketAddr>, ExtensionRejection>,
    host: Option<&HeaderValue>,
) -> bool {
    let Ok(ConnectInfo(peer)) = connect else {
        return false;
    };
    if !peer.ip().is_loopback() {
        return false;
    }
    host.and_then(|h| h.to_str().ok())
        .is_some_and(host_is_loopback)
}

/// POST /__/native-open: form { path, token }, 校验链顺序固定, 任一失败即拒:
/// 1. peer 存在且 loopback (否则 403); 2. Host 字面 loopback (否则 403);
/// 3. Origin 存在且 lowercase 等于 "http://" + lowercase Host (否则 403);
/// 4. token 精确匹配 (否则 403); 5. path 经 resolve_within_root (越界 403);
/// 6. 目标存在 (否则 404); 7. opener 打开绝对路径 (成功 204, spawn 失败 500 + warn).
///
/// 绝不 percent-decode; token 与错误 token 均不得写入日志.
///
/// 安全修复 (复审 finding): handler 以原始 `Request<Body>` 作为最终 extractor —
/// Form body 的消费/解析严格推迟到校验链 1–3 全部通过之后, 链前失败 (无 peer /
/// 非 loopback / 坏 Host / 坏 Origin) 的请求 body 绝不被触碰; 链通过后
/// `Form::from_request` 拒绝 (缺失/错误 Content-Type 或畸形 body) 一律 fail
/// closed 403, 不进入 token/path 步骤.
async fn native_open(
    State(state): State<AppState>,
    connect: Result<ConnectInfo<SocketAddr>, ExtensionRejection>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    // 1. peer 存在且为 loopback (提取失败按非 loopback 处理, fail closed)
    let Ok(ConnectInfo(peer)) = connect else {
        tracing::warn!("native-open rejected: no peer address");
        return StatusCode::FORBIDDEN.into_response();
    };
    if !peer.ip().is_loopback() {
        tracing::warn!(peer = %peer, "native-open rejected: peer is not loopback");
        return StatusCode::FORBIDDEN.into_response();
    }
    // 2. Host 为字面 loopback
    let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else {
        tracing::warn!("native-open rejected: missing Host");
        return StatusCode::FORBIDDEN.into_response();
    };
    if !host_is_loopback(host) {
        tracing::warn!(host, "native-open rejected: Host is not literal loopback");
        return StatusCode::FORBIDDEN.into_response();
    }
    // 3. Origin 存在且 (lowercase) 等于 "http://" + (lowercase) Host; null 即不匹配
    let origin_matches = headers
        .get(header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .map(|origin| {
            origin.to_ascii_lowercase() == format!("http://{}", host.to_ascii_lowercase())
        })
        .unwrap_or(false);
    if !origin_matches {
        tracing::warn!("native-open rejected: Origin missing or mismatch");
        return StatusCode::FORBIDDEN.into_response();
    }
    // 3.5 (复审修复): 校验链 1–3 通过后才消费/解析 body. 缺失或错误
    //    Content-Type / 畸形 body -> Form::from_request 拒绝, fail closed 403,
    //    opener 绝不调用; 绝不在链前做任何 body 工作.
    let Ok(form) = Form::<HashMap<String, String>>::from_request(request, &()).await else {
        tracing::warn!("native-open rejected: malformed or missing form body");
        return StatusCode::FORBIDDEN.into_response();
    };
    // 4. token 精确匹配 (日志绝不包含 token 与请求提供的错误 token)
    if form.get("token").map(String::as_str) != Some(state.token.as_str()) {
        tracing::warn!("native-open rejected: token mismatch");
        return StatusCode::FORBIDDEN.into_response();
    }
    // 5. form path 直接交给 resolve_within_root (Form 已解码一次; handler 不再
    //    percent-decode, 字面 %2e%2e 保持 Normal 分量)
    let Some(requested) = form.get("path") else {
        tracing::warn!("native-open rejected: missing path field");
        return StatusCode::FORBIDDEN.into_response();
    };
    let Some(fs_path) = resolve_within_root(&state.root, requested) else {
        tracing::warn!(path = %requested, "native-open rejected: path escapes root");
        return StatusCode::FORBIDDEN.into_response();
    };
    // 6. 目标存在 (文件或目录; metadata 跟随符号链接, 悬空链接 -> 404)
    if std::fs::metadata(&fs_path).is_err() {
        tracing::warn!(path = %fs_path.display(), "native-open rejected: target does not exist");
        return StatusCode::NOT_FOUND.into_response();
    }
    // 7. opener 打开 resolve_within_root 后的绝对精确路径
    match state.opener.open(&fs_path) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => {
            tracing::warn!(error = %e, path = %fs_path.display(), "native-open: spawn failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

const VERIFY_COOKIE: &str = "cb_verify";
const VERIFY_FORBIDDEN_BODY: &str = "需要客户端验证。\n";
const VERIFY_UNSUPPORTED_MEDIA_BODY: &str = "仅接受表单提交。\n";
const VERIFY_BAD_FORM_BODY: &str = "表单内容无法解析。\n";
const VERIFY_INTERNAL_BODY: &str = "服务器内部错误。\n";
/// 与既有 Form 提取的默认请求体上限一致。
const VERIFY_FORM_BODY_LIMIT: usize = 2 * 1024 * 1024;

/// 可选客户端验证校验层：回环 peer 免验证；有效会话放行；仅 `/__/verify`
/// 与 `/__/static/` 对未验证客户端开放 GET/HEAD，POST 仅 `/__/verify`。
/// 未验证的其它 GET/HEAD 303 到验证页（`next` 为清洗编码后的原始目标）；
/// 其余方法一律 403 固定纯文本（不泄露路径/目录/token）。
async fn verify_gate(
    State(verify_state): State<Arc<VerifyState>>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let now = Instant::now();
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    if peer.is_some_and(|ip| ip.is_loopback()) {
        return next.run(request).await;
    }
    if let Some(token) = cookie_value(request.headers(), VERIFY_COOKIE)
        && verify_state.session_valid(&token, now)
    {
        return next.run(request).await;
    }
    let method = request.method().clone();
    let path = request.uri().path();
    let allowed = match method {
        Method::GET | Method::HEAD => path == "/__/verify" || path.starts_with("/__/static/"),
        Method::POST => path == "/__/verify",
        _ => false,
    };
    if allowed {
        return next.run(request).await;
    }
    match method {
        Method::GET | Method::HEAD => {
            let raw = request
                .uri()
                .path_and_query()
                .map(|path_and_query| path_and_query.as_str())
                .unwrap_or("/");
            let target = verify::sanitize_next(raw);
            let location = format!("/__/verify?next={}", verify::encode_next_query(&target));
            see_other_with_location(&location)
        }
        _ => verify_text_error(StatusCode::FORBIDDEN, VERIFY_FORBIDDEN_BODY),
    }
}

/// `GET /__/verify`：已有有效会话时 303 回 `next`；否则显示验证页。
async fn verify_page(State(state): State<AppState>, uri: Uri, headers: HeaderMap) -> Response {
    let Some(verify_state) = state.verify.as_ref() else {
        return verify_text_error(StatusCode::INTERNAL_SERVER_ERROR, VERIFY_INTERNAL_BODY);
    };
    let raw_next = uri
        .query()
        .and_then(|query| verify::parse_form(query.as_bytes()))
        .and_then(|fields| form_field(&fields, "next").map(str::to_owned))
        .unwrap_or_else(|| "/".to_owned());
    let next = verify::sanitize_next(&raw_next);
    let now = Instant::now();
    if let Some(token) = cookie_value(&headers, VERIFY_COOKIE)
        && verify_state.session_valid(&token, now)
    {
        return see_other_with_location(&next);
    }
    verify_page_response(StatusCode::OK, VerifyView::Initial, &next)
}

/// `POST /__/verify`：先表单解析（415/400）→ 限速（429）→ 归一化比较；
/// 正确则发新会话 cookie 并 303 回清洗后的 `next`，错误 401 记一次失败。
async fn verify_submit(State(state): State<AppState>, request: Request<Body>) -> Response {
    let Some(verify_state) = state.verify.clone() else {
        return verify_text_error(StatusCode::INTERNAL_SERVER_ERROR, VERIFY_INTERNAL_BODY);
    };
    let now = Instant::now();
    let headers = request.headers().clone();
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    // 1. 表单解析（先于限速）：Content-Type 非表单 415，畸形/非 UTF-8 400。
    if !is_form_content_type(&headers) {
        return verify_text_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            VERIFY_UNSUPPORTED_MEDIA_BODY,
        );
    }
    let Ok(body) = axum::body::to_bytes(request.into_body(), VERIFY_FORM_BODY_LIMIT).await else {
        return verify_text_error(StatusCode::BAD_REQUEST, VERIFY_BAD_FORM_BODY);
    };
    let Some(fields) = verify::parse_form(&body) else {
        return verify_text_error(StatusCode::BAD_REQUEST, VERIFY_BAD_FORM_BODY);
    };
    let code = form_field(&fields, "code").unwrap_or("");
    let next = verify::sanitize_next(form_field(&fields, "next").unwrap_or("/"));
    // 2. 限速：命中则 429 + Retry-After，不归一化、不比较验证码、不记提交值。
    if let verify::RateCheck::Limited { retry_after } = verify_state.check_rate(peer, now) {
        tracing::warn!(peer = %peer_log_value(peer), "被限速");
        let mut response = verify_page_response(
            StatusCode::TOO_MANY_REQUESTS,
            VerifyView::Limited { retry_after },
            &next,
        );
        if let Ok(value) = HeaderValue::from_str(&retry_after.to_string()) {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
        return response;
    }
    // 3. 归一化并常量时间比较；格式非法按失败处理。
    if !verify_state.verify_code(code) {
        verify_state.record_failure(peer, now);
        tracing::warn!(peer = %peer_log_value(peer), "验证失败");
        return verify_page_response(StatusCode::UNAUTHORIZED, VerifyView::Failed, &next);
    }
    // 4. 成功：先取新 token（随机源失败 500 且状态不变），再轮换会话与清计数。
    let new_token = match verify::generate_session_token() {
        Ok(token) => token,
        Err(err) => {
            tracing::error!(error = %err, "客户端验证会话随机源失败");
            return verify_text_error(StatusCode::INTERNAL_SERVER_ERROR, VERIFY_INTERNAL_BODY);
        }
    };
    let cookie =
        format!("{VERIFY_COOKIE}={new_token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400");
    let Ok(cookie_header) = HeaderValue::from_str(&cookie) else {
        return verify_text_error(StatusCode::INTERNAL_SERVER_ERROR, VERIFY_INTERNAL_BODY);
    };
    let Ok(location) = HeaderValue::from_str(&next) else {
        return verify_text_error(StatusCode::INTERNAL_SERVER_ERROR, VERIFY_INTERNAL_BODY);
    };
    let old_token = cookie_value(&headers, VERIFY_COOKIE);
    verify_state.complete_success(old_token.as_deref(), peer, &new_token, now);
    let mut response = StatusCode::SEE_OTHER.into_response();
    let response_headers = response.headers_mut();
    response_headers.insert(header::LOCATION, location);
    response_headers.insert(header::SET_COOKIE, cookie_header);
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn verify_page_response(status: StatusCode, view: VerifyView, next: &str) -> Response {
    let mut response = (status, Html(render::verify_page(view, next))).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'; script-src 'self'"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn see_other_with_location(location: &str) -> Response {
    let Ok(location) = HeaderValue::from_str(location) else {
        return verify_text_error(StatusCode::INTERNAL_SERVER_ERROR, VERIFY_INTERNAL_BODY);
    };
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    headers.insert(header::LOCATION, location);
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// 门禁/验证流的纯文本错误体（AGENTS.md 行为契约 17）：固定正文、`no-store` 与 `nosniff`。
fn verify_text_error(status: StatusCode, body: &'static str) -> Response {
    let mut response = (status, body).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn is_form_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|content_type| {
            content_type.split(';').next().is_some_and(|media_type| {
                media_type
                    .trim()
                    .eq_ignore_ascii_case("application/x-www-form-urlencoded")
            })
        })
}

fn form_field<'a>(fields: &'a [(String, String)], name: &str) -> Option<&'a str> {
    fields
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

/// 请求 `Cookie` 头中名为 `name` 的值（精确匹配名；缺失/非 UTF-8 视为无）。
fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|part| {
            let (key, value) = part.trim().split_once('=')?;
            (key == name).then(|| value.to_owned())
        })
}

fn peer_log_value(peer: Option<std::net::IpAddr>) -> String {
    peer.map_or_else(|| "-".to_owned(), |ip| ip.to_string())
}

/// 递归搜索页: `GET /__/search?q=...` (可信 UI, anti-framing 头);
/// `?fragment=1` 时改为安全搜索片段 (无 token/head/工具区, HTML + nosniff).
/// 空/纯空白查询直接返回对应空结果, 不遍历; 非空查询经进程级并发门
/// (容量 1): 忙 -> 429 + Retry-After: 1, 不排队第二次扫描.
/// 完整页与片段使用同一 `listing::search` 结果、同一选项过滤/排序与截断语义;
/// 片段永不携带 token, 也不从完整页抽取 token.
async fn serve_search(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    connect: Result<ConnectInfo<SocketAddr>, ExtensionRejection>,
    headers: HeaderMap,
) -> Response {
    // final Fragment 出口 (download/raw 键在场时不降级为片段): 决定错误样式
    let fragment = parse_response_mode(&query) == Some(ResponseMode::Fragment);
    let options = match parse_listing_options(&query) {
        Ok(options) => options,
        Err(status) => return early_error(status, fragment, "无效的请求参数"),
    };
    // 仅 loopback peer + 字面 loopback Host 才嵌入 native token; 其余 fail closed
    let native_token = native_controls_allowed(&connect, headers.get(header::HOST))
        .then_some(state.token.as_str());
    let q = query.get("q").cloned().unwrap_or_default();
    let trimmed = q.trim().to_string();
    if trimmed.is_empty() {
        // 空/纯空白查询: 不遍历, 直接返回提示页/空片段
        let empty = listing::SearchResult {
            entries: Vec::new(),
            truncated: false,
        };
        return if fragment {
            fragment_response(render::search_fragment(&trimmed, &empty, options))
        } else {
            trusted_ui_response(
                render::search_page(&state.root, &trimmed, &empty, options, native_token)
                    .into_string(),
            )
        };
    }
    // 归一化一次; listing::search 不再做逐候选归一化
    let normalized = trimmed.to_lowercase();
    let root = state.root.clone();
    match run_blocking_job(state.search_gate.clone(), move || {
        listing::search(&root, &normalized, options)
    })
    .await
    {
        Ok(result) => {
            if fragment {
                fragment_response(render::search_fragment(&trimmed, &result, options))
            } else {
                trusted_ui_response(
                    render::search_page(&state.root, &trimmed, &result, options, native_token)
                        .into_string(),
                )
            }
        }
        Err(BlockingJobError::Busy) => {
            if fragment {
                fragment_failure(
                    StatusCode::TOO_MANY_REQUESTS,
                    Some(HeaderValue::from_static("1")),
                    "搜索繁忙，请稍后重试",
                )
            } else {
                let mut response = StatusCode::TOO_MANY_REQUESTS.into_response();
                response
                    .headers_mut()
                    .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
                response
            }
        }
        Err(BlockingJobError::Task(e)) => {
            tracing::warn!(error = %e, "search task panicked or was cancelled");
            if fragment {
                fragment_failure(StatusCode::INTERNAL_SERVER_ERROR, None, "搜索失败")
            } else {
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            }
        }
    }
}

/// 阻塞 job 并发门错误: Busy (未获取 permit, job 未被调用) / Task (阻塞任务失败).
#[derive(Debug)]
enum BlockingJobError {
    Busy,
    Task(tokio::task::JoinError),
}

/// 私有并发/生命周期 seam (搜索与文档转换共用, 各自持有独立 gate):
/// 容量 1 的信号量门 + spawn_blocking.
///
/// - `try_acquire_owned`: 失败即 Busy, **不调用 job**;
/// - permit 与 job 一起移入 `spawn_blocking` closure: 即使等待中的 handler
///   被取消 (客户端断开), 已启动的阻塞任务仍持有 permit 直到真实 job 结束;
/// - JoinError 显式映射为 Task.
async fn run_blocking_job<T, F>(
    gate: Arc<tokio::sync::Semaphore>,
    job: F,
) -> Result<T, BlockingJobError>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let Ok(permit) = gate.try_acquire_owned() else {
        return Err(BlockingJobError::Busy);
    };
    spawn_blocking_with_permit(permit, job)
        .await
        .map_err(BlockingJobError::Task)
}

/// 已取得的 permit 归真实 job 所有, fail-fast 与等待门共用取消语义.
async fn spawn_blocking_with_permit<T, F>(
    permit: tokio::sync::OwnedSemaphorePermit,
    job: F,
) -> Result<T, tokio::task::JoinError>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        job()
    })
    .await
}

/// Office 转换结果 (同步 seam, 在阻塞任务内执行): 成功 GFM markdown / anydoc
/// 转换失败 / 文件读取失败. 32 MiB 上限由调用方先行判定.
#[derive(Debug)]
enum OfficeConvert {
    Markdown(String),
    ConvertFailed(anydoc::ConvertError),
    ReadFailed(io::Error),
}

/// 读取 + anydoc 转换 (阻塞任务内执行, 不做 async 读).
fn convert_office_document(path: &Path, format: office::Format) -> OfficeConvert {
    match std::fs::read(path) {
        Ok(bytes) => match anydoc::to_markdown_bytes(&bytes, format) {
            Ok(markdown) => OfficeConvert::Markdown(markdown),
            Err(e) => OfficeConvert::ConvertFailed(e),
        },
        Err(e) => OfficeConvert::ReadFailed(e),
    }
}

async fn status() -> &'static str {
    "simple static server is running.\n"
}

async fn static_asset(AxumPath(path): AxumPath<String>) -> Response {
    match path.as_str() {
        "brand/mark.svg" => asset_response(assets::MARK, "image/svg+xml"),
        "brand/mark-dark.svg" => asset_response(assets::MARK_DARK, "image/svg+xml"),
        "brand/favicon.svg" => asset_response(assets::FAVICON, "image/svg+xml"),
        "brand/favicon-32.png" => asset_bytes_response(assets::FAVICON_PNG, "image/png"),
        "css/materialize.min.css" => asset_response(assets::MATERIALIZE_CSS, "text/css"),
        "css/chapbook-theme.css" => asset_response(assets::THEME_CSS, "text/css"),
        "css/chapbook-doc.css" => asset_response(render::DOC_STYLE, "text/css"),
        "js/materialize.min.js" => asset_response(assets::MATERIALIZE_JS, "application/javascript"),
        "js/chapbook-browser.js" => asset_response(assets::BROWSER_JS, "application/javascript"),
        "js/mermaid.min.js" => asset_bytes_response(assets::MERMAID_JS, "application/javascript"),
        "katex/katex.min.css" => asset_response(assets::KATEX_CSS, "text/css"),
        path if path.starts_with("katex/fonts/") => {
            let name = &path["katex/fonts/".len()..];
            match assets::KATEX_FONTS.iter().find(|(font, _)| *font == name) {
                Some((_, bytes)) => asset_bytes_response(bytes, "font/woff2"),
                None => StatusCode::NOT_FOUND.into_response(),
            }
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

fn asset_response(content: &'static str, content_type: &'static str) -> Response {
    ([(header::CONTENT_TYPE, content_type)], content).into_response()
}

fn asset_bytes_response(content: &'static [u8], content_type: &'static str) -> Response {
    ([(header::CONTENT_TYPE, content_type)], content).into_response()
}

/// 列出目录内容或者返回文件.
///
/// 响应模式**最先**集中解析一次 (download > raw > fragment > view, 见
/// [`parse_response_mode`]): 它决定之后一切提前失败 (参数 / Path 提取 / 越界 /
/// metadata) 的错误出口 — 最终模式为 Fragment 时, 成功与错误都必须是 CB 生成的
/// HTML + nosniff, 不能只检查 fragment 键是否存在.
///
/// - Download/Raw: 全部经 [`serve_file`] 单一 ServeFile 出口 (attachment / 原文);
/// - Fragment: 全部经 [`serve_fragment`] 严格接口 (生成 HTML, 绝不裸内容);
/// - Full/默认: 目录 -> md -> org -> Office -> 代码 -> ServeFile 顺序分派,
///   Office/代码在默认模式下按 Accept 协商 (含 text/html -> 渲染页).
async fn serve_path(
    State(state): State<AppState>,
    path: Result<AxumPath<String>, PathRejection>,
    Query(query): Query<HashMap<String, String>>,
    connect: Result<ConnectInfo<SocketAddr>, ExtensionRejection>,
    headers: HeaderMap,
) -> Response {
    let mode = parse_response_mode(&query);
    let fragment = mode == Some(ResponseMode::Fragment);

    // 统一显示规则 (sort 严格语法 / hidden 仅 0|1), 全条目出口共用
    let options = match parse_listing_options(&query) {
        Ok(options) => options,
        Err(status) => return early_error(status, fragment, "无效的请求参数"),
    };

    // HTML 源码视图: 只作为 fragment 的正交修饰符, 不参与 ResponseMode 优先级;
    // 单独 source=1 或 raw/full/download 模式下忽略, 默认出口仍由 ServeFile 原文.
    let source_view = query.get("source").is_some_and(|value| value == "1");

    // 仅 loopback peer + 字面 loopback Host 才嵌入 native token; 其余 fail closed
    let native_token = native_controls_allowed(&connect, headers.get(header::HOST))
        .then_some(state.token.as_str());

    // Path 提取的框架拒绝 (非法 UTF-8 路径等) 不得绕过最终模式出口:
    // Fragment -> 400 CB HTML + nosniff; 其余保留框架 rejection 既有 400 text/plain.
    let decoded = match path {
        Ok(AxumPath(decoded)) => decoded,
        // 无捕获段 (根路由) 的 WrongNumberOfParameters{got:0} 是合法根请求
        Err(rejection) if path_rejection_is_root_route(&rejection) => String::new(),
        Err(rejection) => {
            if fragment {
                return fragment_failure(StatusCode::BAD_REQUEST, None, "无效的路径编码");
            }
            return rejection.into_response();
        }
    };

    // 防路径穿越: 逐分量解析, 拒绝溢出根目录 (返回 403).
    // 注意: 词法的 startsWith(root) 前缀比较不会消除 `..` 分量,
    // `GET /%2e%2e/%2e%2e/etc/passwd` 可以绕过检查读到根目录外的文件.
    // `..` 分量弹到根目录时直接拒绝. 符号链接保持跟随语义.
    let Some(fs_path) = resolve_within_root(&state.root, &decoded) else {
        return early_error(StatusCode::FORBIDDEN, fragment, "路径越界");
    };

    // 如果文件不存在，返回 404 Not Found (metadata 跟随符号链接, 悬空链接 -> 404)
    let Ok(metadata) = std::fs::metadata(&fs_path) else {
        return early_error(StatusCode::NOT_FOUND, fragment, "未找到目标");
    };

    // 只有生成完整阅读页时才编码位置, 原始字节/目录出口不做额外分配.
    let encode_path =
        || encode_relative_path(fs_path.strip_prefix(&state.root).unwrap_or(Path::new("")));

    if metadata.is_dir() {
        // 目录忽略 download/raw/view (对目录无意义), 恒返回可信完整目录页;
        // 唯一例外: fragment 模式返回迷你列表片段 (面板下钻)
        if mode == Some(ResponseMode::Fragment) {
            return serve_fragment(&state, &fs_path, &metadata, FragmentKind::Dir, options).await;
        }
        let files = listing::list_dir(&fs_path, &state.root, options);
        trusted_ui_response(
            render::dir_page(&state.root, &fs_path, &files, options, native_token).into_string(),
        )
    } else {
        match mode {
            Some(ResponseMode::Download) => serve_file(&fs_path, headers, true).await,
            Some(ResponseMode::Raw) => serve_file(&fs_path, headers, false).await,
            Some(ResponseMode::Fragment) => {
                // HTML 源码视图复用代码 fragment 管线 (同一 1 MiB/UTF-8/行号语义);
                // 只有显式 source=1 才走这里, 默认 fragment 仍是 iframe 原生页面.
                let kind = if source_view && is_html_path(&fs_path) {
                    FragmentKind::Code("html")
                } else {
                    classify_fragment(&fs_path)
                };
                serve_fragment(&state, &fs_path, &metadata, kind, options).await
            }
            // Full (?view=1 强制渲染) 与默认 (无模式键): 类型分派;
            // Office / 书籍 / 代码在默认且 Accept 不含 text/html 时返回原文.
            Some(ResponseMode::Full) | None => {
                if fs_path.extension() == Some(std::ffi::OsStr::new("md")) {
                    let encoded = encode_path();
                    // 如果是 .md 文件，使用 comrak 渲染 (headers 透传供非 UTF-8 回退)
                    serve_markdown(&fs_path, headers, encoded.as_deref(), options).await
                } else if fs_path.extension() == Some(std::ffi::OsStr::new("org")) {
                    let encoded = encode_path();
                    // 如果是 .org 文件，使用 orgize 渲染 (headers 透传供非 UTF-8 回退)
                    serve_org(&fs_path, headers, encoded.as_deref(), options).await
                } else if let Some(format) = books::format_for_path(&fs_path) {
                    if mode == Some(ResponseMode::Full) || accepts_html(&headers) {
                        serve_book(
                            &state,
                            &fs_path,
                            format,
                            &metadata,
                            headers,
                            encode_path(),
                            options,
                        )
                        .await
                    } else {
                        serve_file(&fs_path, headers, false).await
                    }
                } else if let Some(format) = office::format_for_path(&fs_path) {
                    // Office 文档 / CSV: 浏览器 -> anydoc 转 markdown 渲染, 脚本 -> 原文
                    if mode == Some(ResponseMode::Full) || accepts_html(&headers) {
                        let encoded = encode_path();
                        serve_office(
                            &state,
                            &fs_path,
                            format,
                            &metadata,
                            headers,
                            encoded.as_deref(),
                            options,
                        )
                        .await
                    } else {
                        serve_file(&fs_path, headers, false).await
                    }
                } else if let Some(lang) = highlight::language_for_path(&fs_path) {
                    // 源代码文件: 浏览器 -> 高亮 HTML, 脚本 -> 原文
                    if mode == Some(ResponseMode::Full) || accepts_html(&headers) {
                        let encoded = encode_path();
                        serve_code(
                            &fs_path,
                            lang,
                            &metadata,
                            headers,
                            encoded.as_deref(),
                            options,
                        )
                        .await
                    } else {
                        serve_file(&fs_path, headers, false).await
                    }
                } else {
                    // 未知扩展名: 浏览器 / ?view=1 先按内容兜底为纯文本阅读页
                    // (ADR 0002); 不满足文本条件或读取失败时维持 ServeFile
                    // (支持 Range 请求, 否则播放音视频无法任意快进).
                    // .html/.htm 是网页不是文本: 完整页恒由浏览器原生渲染
                    // (历史上就依赖 ServeFile), 不能落入纯文本兜底.
                    let text = if (mode == Some(ResponseMode::Full) || accepts_html(&headers))
                        && !is_html_path(&fs_path)
                    {
                        match detect_plain_text(&fs_path, &metadata).await {
                            Ok(source) => source,
                            Err(e) => {
                                tracing::warn!(
                                    error = %e,
                                    path = %fs_path.display(),
                                    "failed to read plain text candidate"
                                );
                                None
                            }
                        }
                    } else {
                        None
                    };
                    match text {
                        Some(source) => {
                            let encoded = encode_path();
                            let title = file_name_text(&fs_path);
                            let body = highlight::code_block(&source, Some("Plain Text"));
                            let page = render::doc_page(&title, &body, encoded.as_deref(), options);
                            trusted_ui_response(render::inject_doc_style(&page))
                        }
                        None => serve_file(&fs_path, headers, false).await,
                    }
                }
            }
        }
    }
}

/// 树模式 JSON 端点: `GET /__/tree` (根) 与 `GET /__/tree/{*path}` (Option 提取器,
/// 与 serve_path 同模式). 请求路径逐分量复用 resolve_within_root (与文件服务同一
/// 防线); 越界 403, 不存在/非目录 404 (小 JSON 错误体). 全部文件系统活
/// (metadata/read_dir/identity) 在单个 spawn_blocking job 内执行, 不阻塞 Tokio
/// worker. 子项按统一显示规则 (sort/hidden, 与目录片段同一 comparator) 排序过滤;
/// 非法 sort/hidden 404 (既有 JSON 错误体). 目录携带 expandable: 非 UTF-8
/// (href None) 或 identity 与任一祖先相同 (符号链接环) 时为 false — 树内联展开
/// 终止, 但条目仍显示、仍可按 URL 导航.
async fn serve_tree(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    path: Option<AxumPath<String>>,
) -> Response {
    let options = match parse_listing_options(&query) {
        Ok(options) => options,
        Err(status) => {
            return (
                status,
                Json(TreeError {
                    error: "invalid query",
                }),
            )
                .into_response();
        }
    };
    let decoded = path.map(|p| p.0).unwrap_or_default();
    let Some(fs_path) = resolve_within_root(&state.root, &decoded) else {
        return (
            StatusCode::FORBIDDEN,
            Json(TreeError {
                error: "path escapes root",
            }),
        )
            .into_response();
    };
    let root = state.root.clone();
    let order = if query.get("natural").is_some_and(|v| v == "1") {
        listing::NameOrder::Natural {
            grouped: !query.get("group").is_some_and(|v| v == "0"),
        }
    } else {
        listing::NameOrder::Bytes
    };
    match tokio::task::spawn_blocking(move || build_tree_entries(&root, &fs_path, options, order))
        .await
    {
        Ok(Ok(response)) => Json(response).into_response(),
        Ok(Err(reason)) => (
            StatusCode::NOT_FOUND,
            Json(TreeError {
                error: reason.as_str(),
            }),
        )
            .into_response(),
        Err(err) => {
            tracing::error!(error = %err, "tree endpoint: blocking task failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(TreeError {
                    error: "internal error",
                }),
            )
                .into_response()
        }
    }
}

/// 树列表的同步核心 (在 spawn_blocking 内执行): metadata 判定、祖先 identity
/// 集合与环检测、子项收集与统一选项排序. Err 为 404 理由 (见 TreeBuildError).
/// 任一祖先 identity 不可得 (非 Unix canonicalize 失败) 时
/// ancestor_identities_complete 置 false — 此后所有子目录一律终止展开,
/// fail-closed, 绝不拿不完整集合做环判定.
fn build_tree_entries(
    root: &Path,
    fs_path: &Path,
    options: ListingOptions,
    order: listing::NameOrder,
) -> Result<TreeResponse, TreeBuildError> {
    let Ok(meta) = std::fs::metadata(fs_path) else {
        return Err(TreeBuildError::NotFound);
    };
    if !meta.is_dir() {
        return Err(TreeBuildError::NotDirectory);
    }
    let mut ancestors: HashSet<listing::DirIdentity> = HashSet::new();
    let mut ancestor_identities_complete = true;
    let mut cursor = root.to_path_buf();
    match std::fs::metadata(&cursor) {
        Ok(root_meta) => match listing::dir_identity(&cursor, &root_meta) {
            Some(id) => {
                ancestors.insert(id);
            }
            None => ancestor_identities_complete = false,
        },
        Err(_) => ancestor_identities_complete = false,
    }
    let rel = fs_path.strip_prefix(root).unwrap_or(Path::new(""));
    for comp in rel.components() {
        let Component::Normal(segment) = comp else {
            continue;
        };
        cursor.push(segment);
        match std::fs::metadata(&cursor) {
            Ok(anc_meta) => match listing::dir_identity(&cursor, &anc_meta) {
                Some(id) => {
                    ancestors.insert(id);
                }
                None => ancestor_identities_complete = false,
            },
            Err(_) => ancestor_identities_complete = false,
        }
    }
    // 统一过滤与排序 (目录优先 + 选项), 不再有本地固定的“目录优先、名称升序”整表排序
    let natural = matches!(order, listing::NameOrder::Natural { .. });
    let files = if natural {
        listing::try_list_dir(fs_path, root, options, order)
            .map_err(|_| TreeBuildError::NotFound)?
    } else {
        listing::list_dir(fs_path, root, options)
    };
    let entries = files
        .into_iter()
        .map(|f| {
            let href = f.href();
            let expandable = if f.is_directory {
                let child = root.join(&f.relative_to_root);
                let not_cyclic = match std::fs::metadata(&child) {
                    Ok(m) => {
                        listing::dir_identity(&child, &m).is_some_and(|id| !ancestors.contains(&id))
                    }
                    // identity 不可得: fail-closed 终止展开, 仍可按 URL 导航
                    Err(_) => false,
                };
                Some(ancestor_identities_complete && href.is_some() && not_cyclic)
            } else {
                None
            };
            // 数值不经 JSON number，保留亚毫秒精度。仅用于变化提示，不作为身份。
            let revision = natural.then(|| {
                let (sign, delta) = match f.last_modified_time.duration_since(std::time::UNIX_EPOCH)
                {
                    Ok(delta) => ("", delta),
                    Err(err) => ("-", err.duration()),
                };
                format!("{sign}{}:{}", delta.as_nanos(), f.size)
            });
            TreeEntry {
                revision,
                name: f.display_name,
                href,
                dir: f.is_directory,
                expandable,
            }
        })
        .collect();
    Ok(TreeResponse {
        entries,
        directory: natural.then(|| crate::meta::display_path_text(rel)),
    })
}
/// 树列表构建失败: 404 理由 (类型化, 响应文案不充当控制数据).
enum TreeBuildError {
    NotFound,
    NotDirectory,
}

impl TreeBuildError {
    fn as_str(&self) -> &'static str {
        match self {
            TreeBuildError::NotFound => "not found",
            TreeBuildError::NotDirectory => "not a directory",
        }
    }
}

/// 树端点 JSON 条目: name 为显示 codec 纯文本; href 为 root-relative RFC 3986
/// 编码 (非 UTF-8 为显式 null, 键恒存在); expandable 仅目录携带.
#[derive(serde::Serialize)]
struct TreeEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    name: String,
    href: Option<String>,
    dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    expandable: Option<bool>,
}
#[derive(serde::Serialize)]
struct TreeResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    directory: Option<String>,
    entries: Vec<TreeEntry>,
}

/// 树端点错误体: 强类型序列化, 与成功体同一 serde 管线.
#[derive(serde::Serialize)]
struct TreeError {
    error: &'static str,
}

/// 响应模式: 在 serve_path / serve_search 内集中解析一次, 先于类型分派与一切
/// 提前失败. 优先级 (查询键存在性): download > raw > fragment > view;
/// 无任何键时返回 None, 由类型默认裁定 (md/org Full; Office/代码按 Accept; 其余 Raw).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ResponseMode {
    Download,
    Raw,
    Fragment,
    Full,
}

fn parse_response_mode(query: &HashMap<String, String>) -> Option<ResponseMode> {
    if query.contains_key("download") {
        Some(ResponseMode::Download)
    } else if query.contains_key("raw") {
        Some(ResponseMode::Raw)
    } else if query.contains_key("fragment") {
        Some(ResponseMode::Fragment)
    } else if query.contains_key("view") {
        Some(ResponseMode::Full)
    } else {
        None
    }
}

/// 统一显示规则解析 (完整目录、目录 fragment、树 JSON、搜索完整页与 fragment 共用):
/// `sort=Column:Order` 保持精确大小写敏感语法, 非法值 404; `hidden` 仅接受
/// `0`/`1`, 缺省 false, 非法值同样 404.
fn parse_listing_options(query: &HashMap<String, String>) -> Result<ListingOptions, StatusCode> {
    let sort_by = match query.get("sort") {
        Some(raw) => raw.parse::<SortBy>().map_err(|_| StatusCode::NOT_FOUND)?,
        None => SortBy::default(),
    };
    let show_hidden = match query.get("hidden").map(String::as_str) {
        None | Some("0") => false,
        Some("1") => true,
        Some(_) => return Err(StatusCode::NOT_FOUND),
    };
    Ok(ListingOptions {
        sort_by,
        show_hidden,
    })
}

/// 提前失败出口: 最终模式为 Fragment 时必须仍是 CB HTML + nosniff;
/// 其余模式保留既有裸状态样式 (完整页/JSON 各自的既有错误样式).
fn early_error(status: StatusCode, fragment: bool, message: &str) -> Response {
    if fragment {
        fragment_failure(status, None, message)
    } else {
        status.into_response()
    }
}

/// 路由无捕获段 (根请求 `/`) 的 Path 提取失败是合法的“根路径”, 不是拒绝:
/// 其余拒绝 (非法 UTF-8 路径等) 必须原样保留框架状态/样式.
fn path_rejection_is_root_route(rejection: &PathRejection) -> bool {
    let PathRejection::FailedToDeserializePathParams(err) = rejection else {
        return false;
    };
    matches!(
        err.kind(),
        ErrorKind::WrongNumberOfParameters { got: 0, .. }
    )
}

/// fragment 类型分派: 与 serve_path 的类型判定顺序一致
/// (目录 -> md -> org -> 书籍 -> Office -> 代码 -> 媒体 -> 不支持).
enum FragmentKind {
    Dir,
    Markdown,
    Org,
    Html,
    Book(books::Format),
    Office(office::Format),
    Code(&'static str),
    Media(MediaKind),
    Unsupported,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum MediaKind {
    Image,
    Video,
    Audio,
}

fn classify_fragment(path: &Path) -> FragmentKind {
    if path.to_string_lossy().ends_with(".md") {
        FragmentKind::Markdown
    } else if path.to_string_lossy().ends_with(".org") {
        FragmentKind::Org
    } else if is_html_path(path) {
        FragmentKind::Html
    } else if let Some(format) = books::format_for_path(path) {
        FragmentKind::Book(format)
    } else if let Some(format) = office::format_for_path(path) {
        FragmentKind::Office(format)
    } else if let Some(lang) = highlight::language_for_path(path) {
        FragmentKind::Code(lang)
    } else if let Some(kind) = media_kind_for_path(path) {
        FragmentKind::Media(kind)
    } else {
        FragmentKind::Unsupported
    }
}

/// HTML 文件判定: `.html` / `.htm`, ASCII 大小写不敏感.
/// 只看末尾扩展名, 目录名 `folder.html` 由调用方在 dir 分支排除.
fn is_html_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
}

/// 媒体扩展名: 图片 / 视频 / 音频 (大小写不敏感).
fn media_kind_for_path(path: &Path) -> Option<MediaKind> {
    let ext = path.extension()?.to_str()?;
    let kind = match ext.to_ascii_lowercase().as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "ico" => MediaKind::Image,
        "mp4" | "webm" | "mov" | "m4v" => MediaKind::Video,
        "mp3" | "flac" | "ogg" | "opus" | "wav" | "m4a" => MediaKind::Audio,
        _ => return None,
    };
    Some(kind)
}

/// fragment 严格接口: 唯一的 Fragment 出口. 任何路径都不返回裸内容 —
/// 成功返回生成的安全 HTML fragment, 失败返回占位 fragment (200),
/// 绝不回退 ServeFile / text/plain.
///
/// 成功 fragment 的外层 wrapper (文件类型) 携带当前路径的 encoded identity
/// (data-native-path-encoded, ASCII-only) 与 reading 语义 (data-cb-surface /
/// data-cb-sort / data-cb-hidden), 供 JS 安装面板 action 与规则恢复;
/// 路径不可编码时省略 identity 属性 (action 保持禁用). 目录 fragment 由
/// `render::dir_fragment` 自带 wrapper (含 directory 语义与统一选项).
async fn serve_fragment(
    state: &AppState,
    path: &Path,
    metadata: &std::fs::Metadata,
    kind: FragmentKind,
    options: ListingOptions,
) -> Response {
    let rel = path.strip_prefix(&state.root).unwrap_or(Path::new(""));
    let encoded = encode_relative_path(rel);
    let title = display_path_text(rel);

    match kind {
        FragmentKind::Dir => {
            // 目录 fragment 自带 encoded wrapper (render::dir_fragment), 不重复包装
            let files = listing::list_dir(path, &state.root, options);
            fragment_response(render::dir_fragment(&state.root, path, &files, options))
        }
        FragmentKind::Markdown => {
            let inner = match read_utf8(path).await {
                Ok(source) => {
                    let file_name = file_name_text(path);
                    let (_, body) = markdown::render(&source, &file_name);
                    render::doc_fragment(&body)
                }
                Err(reason) => no_preview(&reason),
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Org => {
            let inner = match read_utf8(path).await {
                Ok(source) => {
                    let file_name = file_name_text(path);
                    let (_, body) = org::render(&source, &file_name);
                    render::doc_fragment(&body)
                }
                Err(reason) => no_preview(&reason),
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Html => {
            let inner = match encoded.as_deref() {
                Some(enc) => html_fragment(enc, &title),
                None => no_preview("路径无法编码"),
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Book(format) => {
            let inner = if !metadata.is_file() || metadata.len() > format.max_file_bytes() {
                no_preview("文件不是普通文件或超过预览大小限制")
            } else {
                let path_buf = path.to_path_buf();
                let resource_path = if format == books::Format::Cbz {
                    encoded.clone().unwrap_or_default()
                } else {
                    String::new()
                };
                match run_blocking_job(state.document_gate.clone(), move || {
                    books::render(&path_buf, format, &resource_path)
                })
                .await
                {
                    Ok(Ok(body)) => render::doc_fragment(&body),
                    Ok(Err(error)) => {
                        tracing::warn!(%error, path = ?path, "fragment: book preview failed");
                        no_preview(match error {
                            books::Error::Io(_) | books::Error::NotFound => "无法读取文件",
                            books::Error::Limit(_) => "文档超过预览资源限制",
                            books::Error::Invalid(_) | books::Error::Unsupported(_) => {
                                "书籍损坏或格式不受支持"
                            }
                        })
                    }
                    Err(BlockingJobError::Busy) => no_preview("预览繁忙，请稍后重试"),
                    Err(BlockingJobError::Task(error)) => {
                        tracing::warn!(%error, "fragment: book blocking task failed");
                        no_preview("转换失败")
                    }
                }
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Office(format) => {
            let inner = if metadata.len() > office::MAX_RENDER_BYTES {
                no_preview("文件过大（超过 32 MiB 限制）")
            } else {
                let file_name = file_name_text(path);
                let path_buf = path.to_path_buf();
                match run_blocking_job(state.document_gate.clone(), move || {
                    convert_office_document(&path_buf, format)
                })
                .await
                {
                    Ok(OfficeConvert::Markdown(markdown)) => {
                        let (_, body) = markdown::render(&markdown, &file_name);
                        render::doc_fragment(&body)
                    }
                    Ok(OfficeConvert::ConvertFailed(e)) => {
                        tracing::warn!(
                            error = %e,
                            path = %path.display(),
                            "fragment: failed to convert office document"
                        );
                        no_preview("转换失败")
                    }
                    Ok(OfficeConvert::ReadFailed(e)) => {
                        tracing::warn!(
                            error = %e,
                            path = %path.display(),
                            "fragment: failed to read office document"
                        );
                        no_preview("无法读取文件")
                    }
                    Err(BlockingJobError::Busy) => no_preview("预览繁忙，请稍后重试"),
                    Err(BlockingJobError::Task(e)) => {
                        tracing::warn!(error = %e, "fragment: office blocking task failed");
                        no_preview("预览繁忙，请稍后重试")
                    }
                }
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Code(lang) => {
            let inner = if metadata.len() > highlight::MAX_RENDER_BYTES {
                no_preview("文件过大（超过 1 MiB 限制）")
            } else {
                match read_utf8(path).await {
                    Ok(source) => render::doc_fragment(&highlight::code_block(&source, Some(lang))),
                    Err(reason) => no_preview(&reason),
                }
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Media(kind) => {
            let inner = media_fragment(encoded.as_deref(), &title, kind);
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
        FragmentKind::Unsupported => {
            // 未知扩展名按内容兜底 (ADR 0002); 不满足条件时仍是安全占位.
            let inner = match detect_plain_text(path, metadata).await {
                Ok(Some(source)) => {
                    render::doc_fragment(&highlight::code_block(&source, Some("Plain Text")))
                }
                Ok(None) => no_preview("不支持预览此文件类型"),
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        path = %path.display(),
                        "fragment: failed to read plain text candidate"
                    );
                    no_preview("无法读取文件")
                }
            };
            fragment_response(fragment_wrapper(encoded.as_deref(), rel, options, inner))
        }
    }
}

/// fragment 成功响应: 200, text/html; charset=utf-8, nosniff.
fn fragment_response(html: String) -> Response {
    fragment_status_response(StatusCode::OK, html)
}

/// fragment 模式的状态出口: 状态与 nosniff 固定, 内容恒为 CB 生成的 HTML.
fn fragment_status_response(status: StatusCode, html: String) -> Response {
    let mut response = (status, Html(html)).into_response();
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// fragment 模式错误/忙出口: 真实 HTTP 状态 + CB 生成的占位 HTML + nosniff,
/// 可选 Retry-After; 绝不返回裸字节或框架默认文本.
fn fragment_failure(
    status: StatusCode,
    retry_after: Option<HeaderValue>,
    message: &str,
) -> Response {
    let body = html! {
        div class="cb-doc" data-cb-content-state="placeholder" {
            p class="cb-no-preview" { (message) }
        }
    }
    .into_string();
    let mut response = fragment_status_response(status, body);
    if let Some(value) = retry_after {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}

/// 外层 fragment wrapper: 携带当前路径的 encoded identity 与 reading 语义
/// (surface/有效显示规则), 显示 title (文本 attr) 与逐段 bdi 隔离的标题 markup
/// (供 JS 安装到预览标题); encoded 为 None (路径不可编码) 时省略 data 属性,
/// JS action 保持禁用.
fn fragment_wrapper(
    encoded: Option<&str>,
    rel: &Path,
    options: ListingOptions,
    inner: String,
) -> String {
    let inner = maud::PreEscaped(inner);
    let title = display_path_text(rel);
    let title_markup = display_path_markup(rel);
    let sort = format!("{}:{}", options.sort_by.column, options.sort_by.order);
    let hidden = if options.show_hidden { "1" } else { "0" };
    let wrapper = match encoded {
        Some(enc) => html! {
            div class="cb-fragment" data-cb-surface="reading"
                data-cb-sort=(sort) data-cb-hidden=(hidden)
                data-native-path-encoded=(enc) title=(title) {
                span.cb-frag-title hidden { (title_markup) }
                (inner)
            }
        },
        None => html! {
            div class="cb-fragment" data-cb-surface="reading"
                data-cb-sort=(sort) data-cb-hidden=(hidden) title=(title) {
                span.cb-frag-title hidden { (title_markup) }
                (inner)
            }
        },
    };
    wrapper.into_string()
}

/// 占位 fragment: 200, maud 转义文案, 不含任何原始文件字节.
/// `data-cb-content-state=placeholder` 供 JS 识别非成功内容 (不靠文案猜测),
/// 忙/错误占位不得冒充可跳过重取的成功内容.
fn no_preview(reason: &str) -> String {
    html! {
        div class="cb-doc" data-cb-content-state="placeholder" {
            p class="cb-no-preview" { "无法预览：" (reason) }
        }
    }
    .into_string()
}

/// HTML fragment 内容: `<iframe>` 指向该文件的 exact raw URL (无 fragment query),
/// 页面由浏览器原生渲染. iframe 元素自身再带 `sandbox="allow-scripts"`:
/// 与 raw 响应的 `CSP: sandbox allow-scripts` 同值, 但作为跨导航持续的元素级
/// 保证; 两层都绝不包含 `allow-same-origin`. fragment 本身不含原始文件字节.
fn html_fragment(encoded: &str, title: &str) -> String {
    html! {
        div class="cb-doc cb-html-preview" {
            iframe class="cb-html-frame" src=(format!("/{encoded}"))
                title=(title) sandbox="allow-scripts" {}
        }
    }
    .into_string()
}

/// 媒体 fragment 内容: src 恒为 Full/raw 的 exact URL (无 fragment query),
/// 由当前 encoded path 构造; 路径不可编码时无有效 src, 返回占位.
fn media_fragment(encoded: Option<&str>, title: &str, kind: MediaKind) -> String {
    let Some(encoded) = encoded else {
        return no_preview("路径无法编码");
    };
    let src = format!("/{encoded}");
    match kind {
        MediaKind::Image => html! {
            img src=(src) alt=(title) loading="lazy";
        }
        .into_string(),
        MediaKind::Video => html! {
            video src=(src) controls preload="metadata";
        }
        .into_string(),
        MediaKind::Audio => html! {
            audio src=(src) controls preload="metadata";
        }
        .into_string(),
    }
}

/// 读取文件并严格 UTF-8 解码; 失败返回占位理由文案 (绝不 lossy 透传).
async fn read_utf8(path: &Path) -> Result<String, String> {
    match tokio::fs::read(path).await {
        Ok(bytes) => String::from_utf8(bytes).map_err(|_| "文件不是有效的 UTF-8 文本".to_string()),
        Err(e) => {
            tracing::warn!(error = %e, path = %path.display(), "fragment: failed to read file");
            Err("无法读取文件".to_string())
        }
    }
}

/// 未知扩展名的纯文本兜底判定 (ADR 0002): 只接受普通文件、≤1 MiB、非 `.pdf`、
/// 整文件严格 UTF-8 且不含 NUL. 返回内容供调用方直接渲染, 判定与渲染不重复读盘.
///
/// `Err` 与"不是文本"分开: fragment 对读取失败显示 "无法读取文件", 对 `Ok(None)`
/// 保持 "不支持预览此文件类型". 大小上限复用 `highlight::MAX_RENDER_BYTES`
/// (纯文本与代码共用同一渲染管线与上限).
async fn detect_plain_text(
    path: &Path,
    metadata: &std::fs::Metadata,
) -> std::io::Result<Option<String>> {
    // FIFO/设备/socket 读取会阻塞; 目录已在上游分派. 符号链接指向普通文件时
    // metadata 跟随链接, 仍按文本判定.
    if !metadata.is_file() || metadata.len() > highlight::MAX_RENDER_BYTES || is_pdf_path(path) {
        return Ok(None);
    }
    let bytes = tokio::fs::read(path).await?;
    let Ok(source) = String::from_utf8(bytes) else {
        return Ok(None);
    };
    if source.contains('\0') {
        return Ok(None);
    }
    Ok(Some(source))
}

/// PDF 由浏览器原生查看器接管 (见 `is_browser_native_content`): 即使是 ASCII-only
/// 的合法 UTF-8 PDF 也不能落进纯文本兜底, 否则会推翻原生打开契约.
fn is_pdf_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

/// 可见 fallback 标题 (md/org/office/code 全文页与 fragment 文档标题共用):
/// 经 `meta::escape_os_name` 安全显示 codec, 绝不 lossy 透传 basename.
fn file_name_text(path: &Path) -> String {
    path.file_name().map(escape_os_name).unwrap_or_default()
}

/// 可信 UI 统一出口 (所有 CB 生成的完整页: 目录/搜索/文档/代码/Office 渲染页):
/// 添加 anti-framing 头.
fn trusted_ui_response(markup: String) -> Response {
    let mut response = Html(markup).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'; script-src 'self'"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    response
}

/// 将 URL 路径解析为 root 内的文件系统路径. 溢出 root 或含平台前缀时返回 None.
fn resolve_within_root(root: &Path, decoded: &str) -> Option<PathBuf> {
    // URL identity 使用 `/`; Windows 的盘符、UNC/设备路径与 ADS 不能作为 segment.
    #[cfg(windows)]
    if decoded.contains(['\\', ':']) {
        return None;
    }
    let mut buf = root.to_path_buf();
    for comp in Path::new(decoded).components() {
        match comp {
            Component::Prefix(_) => return None,
            Component::RootDir | Component::CurDir => {}
            Component::Normal(segment) => buf.push(segment),
            Component::ParentDir => {
                if buf == *root {
                    return None;
                }
                buf.pop();
            }
        }
    }
    Some(buf)
}

/// 使用 comrak 将 Markdown 渲染为 HTML (纯 Rust, 无子进程, 不会失败).
/// 自建 TOC + 标题锚点 (与 org 同一 slug 函数); 代码块 syntect 高亮.
/// YAML front matter 的 title 进入 `<title>` 与 title-block-header.
/// 数学公式按原文显示; raw HTML 转义显示 (安全). 非 UTF-8 文件回退
/// ServeFile 裸字节 (单一 raw 出口, 带 sandbox CSP), 原请求头
/// (Range/条件请求) 原样透传.
async fn serve_markdown(
    path: &Path,
    headers: HeaderMap,
    encoded: Option<&str>,
    options: ListingOptions,
) -> Response {
    match tokio::fs::read(path).await {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(source) => render_markdown_response(&source, path, encoded, options).await,
            Err(_) => serve_file(path, headers, false).await,
        },
        Err(e) => {
            tracing::warn!(error = %e, path = %path.display(), "failed to read markdown file");
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

/// 共享: 把 markdown 源渲染为完整文档页 (.md 与 anydoc 转换结果共用).
/// comrak 纯 Rust 渲染 (表格/任务列表/footnotes 等 GFM 扩展), 不会失败.
/// encoded (root-relative, 既有编码器) 与 options 交给 `render::doc_page`,
/// 由渲染层输出独立阅读页的规范 identity 与有效显示规则.
async fn render_markdown_response(
    source: &str,
    path: &Path,
    encoded: Option<&str>,
    options: ListingOptions,
) -> Response {
    let file_name = file_name_text(path);
    let (title, body) = markdown::render(source, &file_name);
    let page = render::doc_page(&title, &body, encoded, options);
    trusted_ui_response(render::inject_doc_style(&page))
}

/// Full 模式的源代码渲染 (syntect, 纯 Rust; 提案 docs/2026-08-05-proposal-syntax-highlight-code-files.org, 方案 A).
///
/// 响应协商与 ?raw=1/?view=1 覆盖已由 serve_path 的 ResponseMode 统一裁定:
/// 到达此处的请求必然要 HTML 页面.
/// 降级: 非 UTF-8 / 超大文件 -> ServeFile 裸字节透传; 未知语言 -> 纯文本转义显示.
async fn serve_code(
    path: &Path,
    lang: &str,
    metadata: &std::fs::Metadata,
    headers: HeaderMap,
    encoded: Option<&str>,
    options: ListingOptions,
) -> Response {
    // 大文件保护: 超过阈值不做渲染
    if metadata.len() > highlight::MAX_RENDER_BYTES {
        return serve_file(path, headers, false).await;
    }
    match tokio::fs::read(path).await {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(source) => {
                let title = file_name_text(path);
                let body = highlight::code_block(&source, Some(lang));
                let page = render::doc_page(&title, &body, encoded, options);
                trusted_ui_response(render::inject_doc_style(&page))
            }
            // 非 UTF-8: 不做编码猜测, 裸字节透传
            Err(_) => serve_file(path, headers, false).await,
        },
        Err(e) => {
            tracing::warn!(error = %e, path = %path.display(), "failed to read code file");
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

fn accepts_html(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|accept| accept.contains("text/html"))
}

/// Full 模式的 Office 文档 / CSV 渲染 (anydoc 纯 Rust; 提案
/// docs/2026-08-12-proposal-render-office-documents.org, 方案 A).
///
/// 响应协商与 ?raw=1/?view=1 覆盖已由 serve_path 的 ResponseMode 统一裁定:
/// 到达此处的请求必然要 HTML 页面.
/// 降级: 转换失败 (加密/损坏/超限, anydoc ConvertError) 或超大文件
/// (> office::MAX_RENDER_BYTES) -> ServeFile 裸字节透传. PDF 不在此路径
/// (浏览器原生打开, 见 office 模块).
async fn serve_office(
    state: &AppState,
    path: &Path,
    format: office::Format,
    metadata: &std::fs::Metadata,
    headers: HeaderMap,
    encoded: Option<&str>,
    options: ListingOptions,
) -> Response {
    // 大文件保护: 转换是 CPU 活, 超过阈值不做渲染
    if metadata.len() > office::MAX_RENDER_BYTES {
        return serve_file(path, headers, false).await;
    }
    let path_buf = path.to_path_buf();
    match run_blocking_job(state.document_gate.clone(), move || {
        convert_office_document(&path_buf, format)
    })
    .await
    {
        Ok(OfficeConvert::Markdown(markdown)) => {
            render_markdown_response(&markdown, path, encoded, options).await
        }
        Ok(OfficeConvert::ConvertFailed(e)) => {
            tracing::warn!(error = %e, path = %path.display(), "failed to convert office document, serving raw");
            serve_file(path, headers, false).await
        }
        Ok(OfficeConvert::ReadFailed(e)) => {
            tracing::warn!(error = %e, path = %path.display(), "failed to read office document");
            StatusCode::NOT_FOUND.into_response()
        }
        Err(BlockingJobError::Busy) => {
            let mut response = StatusCode::SERVICE_UNAVAILABLE.into_response();
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
            response
        }
        Err(BlockingJobError::Task(e)) => {
            tracing::warn!(error = %e, "office blocking task failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// 书籍与 Office 使用相同协商/失败出口, 内部模型 HTML 不再经过 Markdown.
async fn serve_book(
    state: &AppState,
    path: &Path,
    format: books::Format,
    metadata: &std::fs::Metadata,
    headers: HeaderMap,
    encoded: Option<String>,
    options: ListingOptions,
) -> Response {
    if !metadata.is_file() || metadata.len() > format.max_file_bytes() {
        return serve_file(path, headers, false).await;
    }
    let path_buf = path.to_path_buf();
    match run_blocking_job(state.document_gate.clone(), move || {
        let body = books::render(&path_buf, format, encoded.as_deref().unwrap_or_default());
        (body, encoded)
    })
    .await
    {
        Ok((Ok(body), encoded)) => {
            let page = render::doc_page(&file_name_text(path), &body, encoded.as_deref(), options);
            trusted_ui_response(render::inject_doc_style(&page))
        }
        Ok((Err(books::Error::Io(error)), _)) => {
            tracing::warn!(%error, path = ?path, "failed to read book");
            StatusCode::NOT_FOUND.into_response()
        }
        Ok((Err(error), _)) => {
            tracing::warn!(%error, path = ?path, "book preview failed, serving original");
            serve_file(path, headers, false).await
        }
        Err(BlockingJobError::Busy) => (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
        )
            .into_response(),
        Err(BlockingJobError::Task(error)) => {
            tracing::warn!(%error, "book blocking task failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// 图片子资源不解释 ResponseMode; 原始归档仍由普通文件出口处理.
async fn serve_book_page(
    State(state): State<AppState>,
    raw_path: Result<AxumPath<String>, PathRejection>,
    query: Result<Query<HashMap<String, String>>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Ok(AxumPath(raw_path)) = raw_path else {
        return book_page_response(StatusCode::BAD_REQUEST.into_response());
    };
    let Ok(Query(params)) = query else {
        return book_page_response(StatusCode::NOT_FOUND.into_response());
    };
    let Some(index) = params
        .get("page")
        .filter(|value| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|value| value.parse::<usize>().ok())
    else {
        return book_page_response(StatusCode::NOT_FOUND.into_response());
    };
    let Some(path) = resolve_within_root(&state.root, &raw_path) else {
        return book_page_response(StatusCode::FORBIDDEN.into_response());
    };
    if books::format_for_path(&path) != Some(books::Format::Cbz) {
        return book_page_response(StatusCode::NOT_FOUND.into_response());
    }
    match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => {}
        _ => return book_page_response(StatusCode::NOT_FOUND.into_response()),
    }
    // 等待发生在 async 层; 尚未获得容量时不打开/解压归档或占用 blocking worker.
    let Ok(permit) = state.page_gate.clone().acquire_owned().await else {
        return book_page_response(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let response = match spawn_blocking_with_permit(permit, move || books::cbz_page(&path, index))
        .await
    {
        Ok(Ok(image)) => ([(header::CONTENT_TYPE, image.media_type)], image.bytes).into_response(),
        Ok(Err(error)) => {
            let status = match &error {
                books::Error::NotFound => StatusCode::NOT_FOUND,
                books::Error::Io(error) => match error.kind() {
                    io::ErrorKind::NotFound
                    | io::ErrorKind::NotADirectory
                    | io::ErrorKind::PermissionDenied => StatusCode::NOT_FOUND,
                    io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidData => {
                        StatusCode::UNPROCESSABLE_ENTITY
                    }
                    _ => StatusCode::INTERNAL_SERVER_ERROR,
                },
                books::Error::Invalid(_)
                | books::Error::Unsupported(_)
                | books::Error::Limit(_) => StatusCode::UNPROCESSABLE_ENTITY,
            };
            tracing::warn!(%error, index, "failed to read comic page");
            status.into_response()
        }
        Err(error) => {
            tracing::warn!(%error, "comic page blocking task failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    };
    book_page_response(response)
}

fn book_page_response(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// 渲染失败时的回退: 以纯文本返回原文.
///
/// 管线: `Org::parse` (纯内存解析) → 预扫描生成 TOC/元数据 → 自定义 HtmlHandler
/// 输出 body fragment (标题带锚点) → `render::doc_page` 自组完整页面 → 注入 DOC_STYLE.
///
/// 与旧 pandoc/emacs 管线的差异 (Phase 1, 见提案文档): 代码块无语法高亮 token
/// (内容完整); 4 级标题完整保留 (pandoc/emacs 会结构性丢失); 无子进程/超时兜底.
/// 非 UTF-8 文件回退 ServeFile 裸字节 (orgize 需要 UTF-8 输入; 单一 raw 出口),
/// 原请求头 (Range/条件请求) 原样透传.
async fn serve_org(
    path: &Path,
    headers: HeaderMap,
    encoded: Option<&str>,
    options: ListingOptions,
) -> Response {
    match tokio::fs::read(path).await {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(source) => {
                let file_name = file_name_text(path);
                let (title, body) = org::render(&source, &file_name);
                let page = render::doc_page(&title, &body, encoded, options);
                trusted_ui_response(render::inject_doc_style(&page))
            }
            Err(_) => serve_file(path, headers, false).await,
        },
        Err(e) => {
            tracing::warn!(error = %e, path = %path.display(), "failed to read org file");
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

/// (绝不 allow-same-origin); 浏览器原生内容 (audio/video/PDF) 省略 document
/// sandbox 以兼容 Chromium (内置媒体播放器拒绝 sandbox 子资源、内置 PDF
/// 查看器拒绝渲染 sandbox 文档), 并强制 nosniff, 防止伪装成原生内容的
/// 主动内容被重新解释。
/// download 时附加 `Content-Disposition: attachment` (RFC 8187, 仅 basename).
async fn serve_file(path: &Path, headers: HeaderMap, download: bool) -> Response {
    // ServeFile 依据请求头处理 Range / If-Modified-Since 等条件请求
    let mut request = Request::new(Body::empty());
    *request.headers_mut() = headers;
    match ServeFile::new(path).oneshot(request).await {
        Ok(response) => {
            let mut response = response.map(Body::new);
            let playable_status = matches!(
                response.status(),
                StatusCode::OK | StatusCode::PARTIAL_CONTENT
            );
            let headers = response.headers_mut();
            ensure_text_charset(headers);
            if download || !playable_status || !is_browser_native_content(headers) {
                headers.insert(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static("sandbox allow-scripts"),
                );
            } else {
                headers.insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    HeaderValue::from_static("nosniff"),
                );
            }
            if download {
                let disposition = content_disposition(
                    path.file_name().unwrap_or_else(|| std::ffi::OsStr::new("")),
                );
                if let Ok(value) = disposition.parse() {
                    headers.insert(header::CONTENT_DISPOSITION, value);
                }
            }
            response
        }
        Err(e) => {
            tracing::warn!(error = %e, path = %path.display(), "failed to serve file");
            let mut response = StatusCode::INTERNAL_SERVER_ERROR.into_response();
            response.headers_mut().insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("sandbox allow-scripts"),
            );
            response
        }
    }
}

/// Chromium 内置查看器直接消费的 MIME (200/206 时省略 document sandbox,
/// 同时强制 nosniff): audio/*、video/*、application/pdf 精确匹配.
fn is_browser_native_content(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value.starts_with("audio/") || value.starts_with("video/") || value == "application/pdf"
        })
}

/// mime_guess 给出的 text/* Content-Type 不带 charset (如 text/plain, text/x-rust),
/// 浏览器会按 Latin-1 等本地编码猜测, UTF-8 中文直接乱码. 统一补 charset=utf-8.
fn ensure_text_charset(headers: &mut HeaderMap) {
    if let Some(content_type) = headers.get(header::CONTENT_TYPE) {
        let ct = content_type.to_str().unwrap_or_default().to_string();
        if ct.starts_with("text/")
            && !ct.contains("charset")
            && let Ok(value) = format!("{ct}; charset=utf-8").parse()
        {
            headers.insert(header::CONTENT_TYPE, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// native-open 校验链拒绝用例: (peer, host, origin, body, label).
    type ValidationCase<'a> = (
        Option<SocketAddr>,
        &'a str,
        Option<&'a str>,
        String,
        &'a str,
    );

    fn q(keys: &[&str]) -> HashMap<String, String> {
        keys.iter()
            .map(|k| (k.to_string(), "1".to_string()))
            .collect()
    }

    async fn body_to_string(res: Response) -> String {
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .expect("read body");
        String::from_utf8(bytes.to_vec()).expect("body is utf-8")
    }

    /// 优先级总序 download > raw > fragment > view; 无键 -> None (类型默认).
    #[test]
    fn response_mode_priority_total_order() {
        assert_eq!(
            parse_response_mode(&q(&["download", "raw", "fragment", "view"])),
            Some(ResponseMode::Download)
        );
        assert_eq!(
            parse_response_mode(&q(&["download", "fragment"])),
            Some(ResponseMode::Download)
        );
        assert_eq!(
            parse_response_mode(&q(&["raw", "fragment", "view"])),
            Some(ResponseMode::Raw)
        );
        assert_eq!(
            parse_response_mode(&q(&["fragment", "view"])),
            Some(ResponseMode::Fragment)
        );
        assert_eq!(parse_response_mode(&q(&["view"])), Some(ResponseMode::Full));
        assert_eq!(parse_response_mode(&q(&[])), None);
        assert_eq!(parse_response_mode(&q(&["sort"])), None);
    }

    /// 键存在性判定: 空值键也算存在 (Query 表单语义).
    #[test]
    fn response_mode_keys_count_by_existence() {
        let mut query = HashMap::new();
        query.insert("download".to_string(), String::new());
        assert_eq!(parse_response_mode(&query), Some(ResponseMode::Download));
    }

    /// 媒体扩展名集合与大小写不敏感.
    #[test]
    fn media_kind_extensions_exact() {
        for ext in ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico"] {
            assert_eq!(
                media_kind_for_path(Path::new(&format!("a.{ext}"))),
                Some(MediaKind::Image),
                "{ext}"
            );
        }
        for ext in ["mp4", "webm", "mov", "m4v"] {
            assert_eq!(
                media_kind_for_path(Path::new(&format!("a.{ext}"))),
                Some(MediaKind::Video),
                "{ext}"
            );
        }
        for ext in ["mp3", "flac", "ogg", "opus", "wav", "m4a"] {
            assert_eq!(
                media_kind_for_path(Path::new(&format!("a.{ext}"))),
                Some(MediaKind::Audio),
                "{ext}"
            );
        }
        assert_eq!(
            media_kind_for_path(Path::new("a.MP3")),
            Some(MediaKind::Audio),
            "大小写不敏感"
        );
        assert_eq!(media_kind_for_path(Path::new("a.pdf")), None);
        assert_eq!(media_kind_for_path(Path::new("a.mp2")), None);
        assert_eq!(media_kind_for_path(Path::new("noext")), None);
    }

    /// fragment 类型分派顺序: 目录 -> md -> org -> Office -> 代码 -> 媒体 -> 不支持.
    #[test]
    fn classify_fragment_dispatches_all_kinds() {
        assert!(matches!(
            classify_fragment(Path::new("x.md")),
            FragmentKind::Markdown
        ));
        assert!(matches!(
            classify_fragment(Path::new("x.org")),
            FragmentKind::Org
        ));
        assert!(matches!(
            classify_fragment(Path::new("x.csv")),
            FragmentKind::Office(_)
        ));
        assert!(matches!(
            classify_fragment(Path::new("x.rs")),
            FragmentKind::Code("rust")
        ));
        assert!(matches!(
            classify_fragment(Path::new("xyz.env")),
            FragmentKind::Code("Plain Text")
        ));
        assert!(matches!(
            classify_fragment(Path::new(".env")),
            FragmentKind::Code("Plain Text")
        ));
        assert!(matches!(
            classify_fragment(Path::new("x.png")),
            FragmentKind::Media(MediaKind::Image)
        ));
        assert!(matches!(
            classify_fragment(Path::new("x.mp4")),
            FragmentKind::Media(MediaKind::Video)
        ));
        assert!(matches!(
            classify_fragment(Path::new("x.xyz123")),
            FragmentKind::Unsupported
        ));
    }

    /// 未知扩展名纯文本兜底: 守卫 (普通文件 / 上限 / PDF) 先于读取,
    /// 内容判定为严格 UTF-8 + 无 NUL; 读取失败与"不是文本"分开.
    #[tokio::test]
    async fn detect_plain_text_guards_and_content() {
        let dir = tempfile::tempdir().unwrap();

        let text = dir.path().join("LICENSE");
        std::fs::write(&text, "hello\n").unwrap();
        let meta = std::fs::metadata(&text).unwrap();
        assert_eq!(
            detect_plain_text(&text, &meta).await.unwrap().as_deref(),
            Some("hello\n")
        );

        // 空文件是合法 UTF-8, 正常渲染空页
        let empty = dir.path().join("EMPTY");
        std::fs::write(&empty, "").unwrap();
        let meta = std::fs::metadata(&empty).unwrap();
        assert_eq!(
            detect_plain_text(&empty, &meta).await.unwrap().as_deref(),
            Some("")
        );

        let invalid = dir.path().join("legacy.xyz");
        std::fs::write(&invalid, [0xff, 0xfe]).unwrap();
        let meta = std::fs::metadata(&invalid).unwrap();
        assert_eq!(detect_plain_text(&invalid, &meta).await.unwrap(), None);

        let nul = dir.path().join("nul.dat");
        std::fs::write(&nul, b"a\0b").unwrap();
        let meta = std::fs::metadata(&nul).unwrap();
        assert_eq!(detect_plain_text(&nul, &meta).await.unwrap(), None);

        // ASCII-only PDF 也是合法 UTF-8, 但必须由扩展名排除
        let pdf = dir.path().join("ascii.PDF");
        std::fs::write(&pdf, "plain text in pdf name").unwrap();
        let meta = std::fs::metadata(&pdf).unwrap();
        assert_eq!(detect_plain_text(&pdf, &meta).await.unwrap(), None);

        let big = dir.path().join("big.xyz");
        std::fs::write(&big, "x".repeat(highlight::MAX_RENDER_BYTES as usize + 1)).unwrap();
        let meta = std::fs::metadata(&big).unwrap();
        assert_eq!(detect_plain_text(&big, &meta).await.unwrap(), None);

        // 目录/特殊文件不是普通文件 (FIFO 读取会阻塞, 必须先拒绝)
        let subdir = dir.path().join("sub");
        std::fs::create_dir(&subdir).unwrap();
        let meta = std::fs::metadata(&subdir).unwrap();
        assert_eq!(detect_plain_text(&subdir, &meta).await.unwrap(), None);

        // metadata 存在但路径消失 -> 读取失败, 与"不是文本"区分
        let meta = std::fs::metadata(&text).unwrap();
        let missing = dir.path().join("gone.xyz");
        assert!(detect_plain_text(&missing, &meta).await.is_err());
    }

    /// 预持有唯一 permit -> Busy, job 不被调用; 释放后可正常执行.
    #[tokio::test]
    async fn preheld_permit_yields_busy_without_calling_job() {
        let gate = Arc::new(Semaphore::new(1));
        let held = gate.clone().try_acquire_owned().expect("preheld permit");
        let called = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&called);
        let result = run_blocking_job(gate.clone(), move || {
            flag.store(true, Ordering::SeqCst);
            1
        })
        .await;
        assert!(matches!(result, Err(BlockingJobError::Busy)));
        assert!(!called.load(Ordering::SeqCst), "job must not run on Busy");
        drop(held);
        let result = run_blocking_job(gate, || 2).await;
        assert_eq!(result.expect("after release"), 2);
    }

    /// 并发生命周期 + handler 取消: 第一个 job 启动后, abort 等待中的 async
    /// task (客户端断开), permit 必须仍由 blocking closure 持有 -> 第二次调用
    /// Busy; 释放后不用 sleep, 同步 real closure 结束 (permit 恢复), 第三次成功.
    /// 全用 oneshot channel 同步.
    #[tokio::test]
    async fn running_job_blocks_second_then_release_allows_third() {
        let gate = Arc::new(Semaphore::new(1));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();

        let first = tokio::spawn({
            let gate = Arc::clone(&gate);
            async move {
                run_blocking_job(gate, move || {
                    let _ = started_tx.send(());
                    // 阻塞直到测试释放; permit 由该 blocking closure 持有
                    let _ = release_rx.blocking_recv();
                    "first"
                })
                .await
            }
        });

        // 真实 job 已启动 => permit 已被 blocking task 持有
        started_rx.await.expect("first job must start");

        // 客户端断开: abort 等待中的 handler (spawn_blocking 任务不受影响, 继续运行)
        first.abort();
        let join = first.await.expect_err("aborted handler must not join");
        assert!(join.is_cancelled(), "abort must cancel the awaiting task");

        // 取消后 permit 仍在 blocking closure 中: 第二次调用必须 Busy
        let second = run_blocking_job(gate.clone(), || "second").await;
        assert!(
            matches!(second, Err(BlockingJobError::Busy)),
            "second must be Busy while first blocking job continues after cancellation"
        );

        // 释放阻塞 job; 不用 sleep: 轮询信号量直到 blocking closure 真实返回
        // (permit 在 closure 结束时释放 — real closure completion)
        let _ = release_tx.send(());
        let recovered = loop {
            match gate.clone().try_acquire_owned() {
                Ok(permit) => break permit,
                Err(_) => tokio::task::yield_now().await,
            }
        };
        drop(recovered);

        let third = run_blocking_job(gate, || "third").await;
        assert_eq!(third.expect("third ok"), "third");
    }

    /// job panic -> Task(JoinError), permit 随 unwind 释放, 之后可恢复.
    #[tokio::test]
    async fn panic_maps_to_task_error_and_permit_recovers() {
        let gate = Arc::new(Semaphore::new(1));
        let result = run_blocking_job(gate.clone(), || -> i32 { panic!("boom") }).await;
        assert!(
            matches!(result, Err(BlockingJobError::Task(_))),
            "panic must map to Task"
        );
        let again = run_blocking_job(gate, || 7).await;
        assert_eq!(again.expect("permit must recover"), 7);
    }

    /// HTTP 429 映射 (私有装配/私有 gate): 预持有 permit -> Busy -> 429 +
    /// Retry-After: 1; 空白查询绕过并发门; 释放 permit 后恢复 200.
    /// 原先的公开 app_with_state/AppState 集成测试依赖已移除 — 此测试用
    /// 私有 AppState 直接驱动 serve_search.
    #[tokio::test]
    async fn search_handler_busy_maps_to_429_and_recovers() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "1").unwrap();
        let gate = Arc::new(Semaphore::new(1));
        let held = gate.clone().try_acquire_owned().expect("preheld permit");
        let state = AppState {
            root: dir.path().to_path_buf(),
            search_gate: gate.clone(),
            document_gate: Arc::new(Semaphore::new(1)),
            page_gate: Arc::new(Semaphore::new(2)),
            token: "test-token".to_string(),
            opener: Arc::new(RecordingOpener::new()),
            verify: None,
        };

        // 忙 -> 429 + Retry-After: 1
        let mut query = HashMap::new();
        query.insert("q".to_string(), "1.txt".to_string());
        let res = serve_search(
            State(state.clone()),
            Query(query),
            connect_info_missing().await,
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            res.headers()
                .get(header::RETRY_AFTER)
                .expect("Retry-After")
                .to_str()
                .unwrap(),
            "1"
        );

        // 空白查询不经过并发门
        let mut query = HashMap::new();
        query.insert("q".to_string(), "   ".to_string());
        let res = serve_search(
            State(state.clone()),
            Query(query),
            connect_info_missing().await,
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(body_to_string(res).await.contains("没有找到匹配的文件。"));

        // 释放 permit 后恢复
        drop(held);
        let mut query = HashMap::new();
        query.insert("q".to_string(), "1.txt".to_string());
        let res = serve_search(
            State(state),
            Query(query),
            connect_info_missing().await,
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(
            body_to_string(res).await.contains("/1.txt"),
            "recovery search must list the match"
        );
    }

    /// 响应头取文本值 (缺省空串), 供状态/类型/安全头断言.
    fn header_str(res: &Response, name: axum::http::HeaderName) -> String {
        res.headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string()
    }

    /// 搜索片段忙: 429 + Retry-After: 1 + nosniff + 安全占位 HTML (无 token/裸字节);
    /// 释放 permit 后片段恢复正常结果, 与完整页同一数据出口.
    #[tokio::test]
    async fn search_fragment_busy_429_with_retry_after_and_safe_html() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "1").unwrap();
        let gate = Arc::new(Semaphore::new(1));
        let held = gate.clone().try_acquire_owned().expect("preheld permit");
        let state = AppState {
            root: dir.path().to_path_buf(),
            search_gate: gate.clone(),
            document_gate: Arc::new(Semaphore::new(1)),
            page_gate: Arc::new(Semaphore::new(2)),
            token: "test-token".to_string(),
            opener: Arc::new(RecordingOpener::new()),
            verify: None,
        };

        let fragment_query = || {
            let mut query = HashMap::new();
            query.insert("q".to_string(), "1.txt".to_string());
            query.insert("fragment".to_string(), "1".to_string());
            query
        };

        let res = serve_search(
            State(state.clone()),
            Query(fragment_query()),
            connect_info_missing().await,
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(header_str(&res, header::RETRY_AFTER), "1");
        assert_eq!(
            header_str(&res, header::CONTENT_TYPE),
            "text/html; charset=utf-8"
        );
        assert_eq!(header_str(&res, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        let body = body_to_string(res).await;
        assert!(
            body.contains(r#"data-cb-content-state="placeholder""#),
            "{body}"
        );
        assert!(!body.contains("cb-native-open-token"), "{body}");

        drop(held);
        let res = serve_search(
            State(state),
            Query(fragment_query()),
            connect_info_missing().await,
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(header_str(&res, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        let recovered = body_to_string(res).await;
        assert!(recovered.contains("/1.txt"), "释放后片段必须展示同一匹配");
    }

    /// 搜索片段经真实路由: 与完整页同一匹配集合; 片段永不携带 native token,
    /// 完整搜索页在 loopback 门禁允许时仍携带 (既有能力保持).
    #[tokio::test]
    async fn search_fragment_router_shares_result_without_token() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "1").unwrap();
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::new(RecordingOpener::new()),
            None,
        );

        let res = app
            .clone()
            .oneshot(page_request(
                Some(loopback_peer()),
                "localhost",
                "/__/search?q=1.txt&fragment=1",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            header_str(&res, header::CONTENT_TYPE),
            "text/html; charset=utf-8"
        );
        assert_eq!(header_str(&res, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        let fragment_body = body_to_string(res).await;
        let fragment_has_token = fragment_body.contains("cb-native-open-token");
        assert!(!fragment_has_token, "片段不得携带 token: {fragment_body}");
        assert!(
            fragment_body.contains("/1.txt"),
            "片段与完整页共享同一匹配: {fragment_body}"
        );
        assert!(
            !fragment_body.contains("<html"),
            "片段不得是完整文档: {fragment_body}"
        );

        let res = app
            .clone()
            .oneshot(page_request(
                Some(loopback_peer()),
                "localhost",
                "/__/search?q=1.txt",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let full_body = body_to_string(res).await;
        assert!(
            full_body.contains("cb-native-open-token"),
            "完整搜索页保持 native 能力"
        );
        assert!(full_body.contains("/1.txt"));

        // 空查询片段: 不遍历, 200 安全 HTML + nosniff
        let res = app
            .oneshot(page_request(
                Some(loopback_peer()),
                "localhost",
                "/__/search?q=&fragment=1",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(header_str(&res, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        let body = body_to_string(res).await;
        assert!(!body.contains("cb-native-open-token"), "{body}");
    }

    /// 最终 Fragment 模式下参数 / Path 提取 / 越界 / metadata 失败的错误出口:
    /// 状态保留, 内容恒为 CB HTML + nosniff + placeholder 标记;
    /// 非 fragment 保留既有裸样式; download/raw 优先级不被 fragment 键绕过.
    #[tokio::test]
    async fn fragment_mode_early_errors_are_safe_html_with_preserved_status() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "hello").unwrap();
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::new(RecordingOpener::new()),
            None,
        );

        // 非法 sort / hidden -> 404 安全 HTML
        for uri in ["/?fragment=1&sort=bogus", "/?fragment=1&hidden=2"] {
            let res = app
                .clone()
                .oneshot(page_request(None, "localhost", uri))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{uri}");
            let content_type = header_str(&res, header::CONTENT_TYPE);
            assert_eq!(content_type, "text/html; charset=utf-8", "{uri}");
            assert_eq!(
                header_str(&res, header::X_CONTENT_TYPE_OPTIONS),
                "nosniff",
                "{uri}"
            );
            let body = body_to_string(res).await;
            assert!(
                body.contains(r#"data-cb-content-state="placeholder""#),
                "{uri}: {body}"
            );
        }

        // 越界 -> 403 安全 HTML; 缺失目标 -> 404 安全 HTML
        for (uri, status) in [
            ("/%2e%2e/secret?fragment=1", StatusCode::FORBIDDEN),
            ("/nope.txt?fragment=1", StatusCode::NOT_FOUND),
        ] {
            let res = app
                .clone()
                .oneshot(page_request(None, "localhost", uri))
                .await
                .unwrap();
            assert_eq!(res.status(), status, "{uri}");
            assert_eq!(
                header_str(&res, header::X_CONTENT_TYPE_OPTIONS),
                "nosniff",
                "{uri}"
            );
            assert!(
                body_to_string(res)
                    .await
                    .contains(r#"data-cb-content-state="placeholder""#),
                "{uri}"
            );
        }

        // 非法 UTF-8 Path 提取: fragment -> 400 安全 HTML; 其余 -> 既有 400 text/plain
        let res = app
            .clone()
            .oneshot(page_request(None, "localhost", "/%FF.txt?fragment=1"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            header_str(&res, header::CONTENT_TYPE),
            "text/html; charset=utf-8"
        );
        assert_eq!(header_str(&res, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        assert!(
            body_to_string(res)
                .await
                .contains(r#"data-cb-content-state="placeholder""#)
        );

        let res = app
            .clone()
            .oneshot(page_request(None, "localhost", "/%FF.txt"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            header_str(&res, header::CONTENT_TYPE),
            "text/plain; charset=utf-8",
            "非 fragment 保留框架 rejection 样式"
        );

        // 非 fragment 非法 sort: 既有裸 404 (无内容类型)
        let res = app
            .clone()
            .oneshot(page_request(None, "localhost", "/?sort=bogus"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(res.headers().get(header::CONTENT_TYPE).is_none());

        // download > raw > fragment: 键混用时按最终优先级选择字节出口
        let res = app
            .clone()
            .oneshot(page_request(None, "localhost", "/1.txt?raw=1&fragment=1"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            header_str(&res, header::CONTENT_TYPE),
            "text/plain; charset=utf-8"
        );
        assert_eq!(body_to_string(res).await, "hello");

        let res = app
            .oneshot(page_request(
                None,
                "localhost",
                "/1.txt?download=1&fragment=1",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(header_str(&res, header::CONTENT_DISPOSITION).starts_with("attachment"));
        assert_eq!(body_to_string(res).await, "hello");
    }

    /// 树 JSON 接受统一 sort/hidden (不再固定目录优先/名称升序的旧排序);
    /// 非法值沿用既有 JSON 错误体 404.
    #[tokio::test]
    async fn tree_json_honors_shared_sort_and_hidden() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.txt", "b.txt", ".secret.txt"] {
            std::fs::write(dir.path().join(name), "x").unwrap();
        }
        std::fs::create_dir(dir.path().join("zdir")).unwrap();
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::new(RecordingOpener::new()),
            None,
        );

        fn names(body: &str) -> Vec<String> {
            let value: serde_json::Value = serde_json::from_str(body).expect("tree json");
            value["entries"]
                .as_array()
                .expect("entries array")
                .iter()
                .map(|entry| entry["name"].as_str().expect("name").to_string())
                .collect()
        }

        let body = body_to_string(
            app.clone()
                .oneshot(page_request(None, "localhost", "/__/tree"))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(names(&body), ["zdir", "a.txt", "b.txt"], "默认过滤+排序");

        let body = body_to_string(
            app.clone()
                .oneshot(page_request(
                    None,
                    "localhost",
                    "/__/tree?sort=Name:Desc&hidden=1",
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(
            names(&body),
            ["zdir", "b.txt", "a.txt", ".secret.txt"],
            "显式 hidden=1 与 Name:Desc 实际生效"
        );

        for uri in ["/__/tree?sort=bogus", "/__/tree?hidden=2"] {
            let res = app
                .clone()
                .oneshot(page_request(None, "localhost", uri))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{uri}");
            assert_eq!(
                header_str(&res, header::CONTENT_TYPE),
                "application/json",
                "{uri}"
            );
            let body = body_to_string(res).await;
            assert!(
                serde_json::from_str::<serde_json::Value>(&body)
                    .expect("json error body")
                    .get("error")
                    .is_some(),
                "{uri}: {body}"
            );
        }
    }

    /// 转换门由调用方预持有, 使 Office / 书籍的繁忙路径可确定地验证.
    fn document_test_state(dir: &Path, gate: Arc<Semaphore>) -> AppState {
        AppState {
            root: dir.to_path_buf(),
            search_gate: Arc::new(Semaphore::new(1)),
            document_gate: gate,
            page_gate: Arc::new(Semaphore::new(2)),
            token: "test-token".to_string(),
            opener: Arc::new(RecordingOpener::new()),
            verify: None,
        }
    }

    #[tokio::test]
    async fn book_conversion_busy_keeps_safe_fragment_and_recovers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("book.fb2");
        std::fs::write(
            &path,
            "<FictionBook><body><section><p>Readable book</p></section></body></FictionBook>",
        )
        .unwrap();
        let metadata = std::fs::metadata(&path).unwrap();
        let gate = Arc::new(Semaphore::new(1));
        let held = gate.clone().try_acquire_owned().unwrap();
        let state = document_test_state(dir.path(), gate);
        let fragment = serve_fragment(
            &state,
            &path,
            &metadata,
            FragmentKind::Book(books::Format::Fb2),
            ListingOptions::default(),
        )
        .await;
        assert_eq!(fragment.status(), StatusCode::OK);
        assert_eq!(
            fragment.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        assert_eq!(
            fragment.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        let body = body_to_string(fragment).await;
        assert!(body.contains("data-cb-content-state=\"placeholder\""));
        assert!(!body.contains("Readable book"));
        let full = serve_book(
            &state,
            &path,
            books::Format::Fb2,
            &metadata,
            HeaderMap::new(),
            Some("book.fb2".into()),
            ListingOptions::default(),
        )
        .await;
        assert_eq!(full.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(full.headers()[header::RETRY_AFTER], "1");
        drop(held);
        let full = serve_book(
            &state,
            &path,
            books::Format::Fb2,
            &metadata,
            HeaderMap::new(),
            Some("book.fb2".into()),
            ListingOptions::default(),
        )
        .await;
        assert_eq!(full.status(), StatusCode::OK);
        assert!(body_to_string(full).await.contains("Readable book"));
    }

    /// 预持有 office permit -> fragment Busy -> 200 安全占位 HTML (绝不裸字节);
    /// 完整页 Busy -> 503 + Retry-After: 1; 释放后两条路径都恢复成功渲染.
    #[tokio::test]
    async fn office_gate_busy_fragment_placeholder_and_full_page_503_then_recovers() {
        let dir = tempfile::tempdir().unwrap();
        let csv_path = dir.path().join("data.csv");
        std::fs::write(&csv_path, "name,age\nAlice,30\n").unwrap();
        let metadata = std::fs::metadata(&csv_path).unwrap();
        let gate = Arc::new(Semaphore::new(1));
        let held = gate.clone().try_acquire_owned().expect("preheld permit");
        let state = document_test_state(dir.path(), gate.clone());

        // fragment 忙 -> 200 安全占位 (wrapper + no_preview, 无任何原始内容)
        let res = serve_fragment(
            &state,
            &csv_path,
            &metadata,
            FragmentKind::Office(office::Format::Csv),
            ListingOptions::default(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(header::CONTENT_TYPE)
                .unwrap()
                .to_str()
                .unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            res.headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .unwrap()
                .to_str()
                .unwrap(),
            "nosniff"
        );
        let body = body_to_string(res).await;
        assert!(
            body.contains(r#"data-cb-content-state="placeholder""#),
            "busy placeholder must be identifiable without wording: {body}"
        );
        assert!(
            body.contains(r#"data-cb-surface="reading""#),
            "file fragment wrapper must carry reading surface metadata: {body}"
        );
        assert!(
            body.contains(r#"data-cb-sort="Name:Asc""#) && body.contains(r#"data-cb-hidden="0""#),
            "file fragment wrapper must carry effective display rules: {body}"
        );
        assert!(
            !body.contains("Alice"),
            "busy placeholder must not leak raw content: {body}"
        );

        // 完整页忙 -> 503 + Retry-After: 1
        let res = serve_office(
            &state,
            &csv_path,
            office::Format::Csv,
            &metadata,
            HeaderMap::new(),
            None,
            ListingOptions::default(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            res.headers()
                .get(header::RETRY_AFTER)
                .expect("Retry-After")
                .to_str()
                .unwrap(),
            "1"
        );

        // 释放 permit 后: fragment 恢复表格, 完整页恢复文档页
        drop(held);
        let res = serve_fragment(
            &state,
            &csv_path,
            &metadata,
            FragmentKind::Office(office::Format::Csv),
            ListingOptions::default(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = body_to_string(res).await;
        assert!(body.contains("<table>"), "fragment recovery: {body}");
        assert!(body.contains("Alice"), "fragment recovery: {body}");

        let res = serve_office(
            &state,
            &csv_path,
            office::Format::Csv,
            &metadata,
            HeaderMap::new(),
            None,
            ListingOptions::default(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(header::CONTENT_TYPE)
                .unwrap()
                .to_str()
                .unwrap(),
            "text/html; charset=utf-8"
        );
        let body = body_to_string(res).await;
        assert!(body.contains("Alice"), "full page recovery: {body}");
        assert!(body.contains("chapbook-doc"), "full page recovery: {body}");
    }

    /// 阻塞 job 的类型化结果三态: 成功 markdown / 转换失败 / 读取失败.
    #[test]
    fn office_convert_job_typed_results() {
        let dir = tempfile::tempdir().unwrap();
        let csv_path = dir.path().join("data.csv");
        std::fs::write(&csv_path, "name,age\nAlice,30\n").unwrap();
        match convert_office_document(&csv_path, office::Format::Csv) {
            OfficeConvert::Markdown(md) => assert!(md.contains("Alice"), "csv must convert: {md}"),
            other => panic!("csv must convert, got {other:?}"),
        }

        let garbage_path = dir.path().join("broken.docx");
        std::fs::write(&garbage_path, b"not a docx").unwrap();
        assert!(
            matches!(
                convert_office_document(&garbage_path, office::Format::Docx),
                OfficeConvert::ConvertFailed(_)
            ),
            "garbage docx must fail conversion"
        );

        assert!(
            matches!(
                convert_office_document(&dir.path().join("missing.csv"), office::Format::Csv),
                OfficeConvert::ReadFailed(_)
            ),
            "missing file must be ReadFailed"
        );
    }

    /// 可见标题 codec (md/org/office/code 全文页与 fragment 文档标题共用
    /// file_name_text): bidi / default-ignorable / 非法 UTF-8 字节 / 多空白
    /// 必须经 escape_os_name 转义, 绝不 lossy 透传原始字符.
    #[test]
    fn file_name_text_uses_safe_display_codec() {
        assert_eq!(
            file_name_text(Path::new("\u{202E}evil.md")),
            "\\u{202E}evil.md"
        );
        assert_eq!(file_name_text(Path::new("a\u{200B}b.md")), "a\\u{200B}b.md");
        assert_eq!(file_name_text(Path::new("a  b.md")), "a\\x20\\x20b.md");
        assert_eq!(file_name_text(Path::new("My File.md")), "My File.md");
        assert_eq!(file_name_text(Path::new("x.md")), "x.md");
        assert_eq!(file_name_text(Path::new("")), "");
        #[cfg(unix)]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;
            assert_eq!(
                file_name_text(Path::new(OsStr::from_bytes(b"bad\xFF.md"))),
                "bad\\xFF.md"
            );
        }
    }

    /// Markdown 全文页与 Office 转换页共用 render_markdown_response:
    /// 无 front matter 时 <title> 回退文件名, 必须输出转义形式而非原始
    /// bidi/ignorable 字符.
    #[tokio::test]
    async fn markdown_and_office_title_escapes_unsafe_filename() {
        let path = Path::new("\u{202E}evil\u{200B}name.md");
        let res =
            render_markdown_response("# hello\nbody", path, None, ListingOptions::default()).await;
        let html = body_to_string(res).await;
        assert!(
            html.contains("\\u{202E}evil\\u{200B}name.md"),
            "escaped fallback title missing: {html}"
        );
        assert!(
            !html.contains('\u{202E}'),
            "raw bidi control leaked: {html}"
        );
        assert!(!html.contains('\u{200B}'), "raw ZWSP leaked: {html}");
    }

    /// Org 全文页: 无 #+TITLE 时 <title> 回退文件名, 必须输出转义形式.
    #[tokio::test]
    async fn org_page_title_escapes_unsafe_filename() {
        let dir = tempfile::tempdir().unwrap();
        let name = "\u{202E}evil\u{200B}report.org";
        std::fs::write(dir.path().join(name), "* Head\nbody").unwrap();
        let res = serve_org(
            &dir.path().join(name),
            HeaderMap::new(),
            None,
            ListingOptions::default(),
        )
        .await;
        let html = body_to_string(res).await;
        assert!(
            html.contains("\\u{202E}evil\\u{200B}report.org"),
            "escaped fallback title missing: {html}"
        );
        assert!(
            !html.contains('\u{202E}'),
            "raw bidi control leaked: {html}"
        );
        assert!(!html.contains('\u{200B}'), "raw ZWSP leaked: {html}");
    }

    /// 代码全文页: <title> 回退文件名必须转义.
    #[tokio::test]
    async fn code_page_title_escapes_unsafe_filename() {
        let dir = tempfile::tempdir().unwrap();
        let name = "\u{202E}evil\u{200B}main.rs";
        std::fs::write(dir.path().join(name), "fn main() {}\n").unwrap();
        let metadata = std::fs::metadata(dir.path().join(name)).unwrap();
        let res = serve_code(
            &dir.path().join(name),
            "rust",
            &metadata,
            HeaderMap::new(),
            None,
            ListingOptions::default(),
        )
        .await;
        let html = body_to_string(res).await;
        assert!(
            html.contains("\\u{202E}evil\\u{200B}main.rs"),
            "escaped fallback title missing: {html}"
        );
        assert!(
            !html.contains('\u{202E}'),
            "raw bidi control leaked: {html}"
        );
        assert!(!html.contains('\u{200B}'), "raw ZWSP leaked: {html}");
    }

    // ---- Task 6: native-open 安全链 / token 生命周期 / opener reaping ----

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    fn loopback_peer() -> SocketAddr {
        "127.0.0.1:34567".parse().expect("loopback addr")
    }

    fn nonloopback_peer() -> SocketAddr {
        "192.168.1.99:34567".parse().expect("nonloopback addr")
    }

    /// 提取失败的 ConnectInfo (无 extension): 通过真实 extractor 获取 rejection,
    /// 因为 rejection 的内部字段私有, 无法直接构造.
    async fn connect_info_missing() -> Result<ConnectInfo<SocketAddr>, ExtensionRejection> {
        use axum::extract::FromRequestParts;
        let (mut parts, _) = axum::http::Request::new(()).into_parts();
        ConnectInfo::<SocketAddr>::from_request_parts(&mut parts, &()).await
    }

    fn page_request(peer: Option<SocketAddr>, host: &str, uri: &str) -> Request<Body> {
        let mut builder = Request::builder().uri(uri).header(header::HOST, host);
        if let Some(peer) = peer {
            builder = builder.extension(ConnectInfo(peer));
        }
        builder.body(Body::empty()).expect("page request")
    }

    fn native_request(
        body: &str,
        peer: Option<SocketAddr>,
        host: &str,
        origin: Option<&str>,
    ) -> Request<Body> {
        native_request_with_ct(
            Body::from(body.to_string()),
            Some("application/x-www-form-urlencoded"),
            peer,
            host,
            origin,
        )
    }

    /// 同 native_request, 但 Content-Type 可缺失 (None) 或任意给定 —
    /// 用于证明 body 解析严格晚于校验链 1–3 (peer/Host/Origin).
    fn native_request_with_ct(
        body: Body,
        content_type: Option<&str>,
        peer: Option<SocketAddr>,
        host: &str,
        origin: Option<&str>,
    ) -> Request<Body> {
        let mut builder = Request::builder()
            .method("POST")
            .uri("/__/native-open")
            .header(header::HOST, host);
        if let Some(content_type) = content_type {
            builder = builder.header(header::CONTENT_TYPE, content_type);
        }
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        if let Some(peer) = peer {
            builder = builder.extension(ConnectInfo(peer));
        }
        builder.body(body).expect("native request")
    }

    /// 模拟浏览器 URLSearchParams 的 application/x-www-form-urlencoded 编码:
    /// alphanumeric + `*` `-` `.` `_` 保留, 空格 -> `+`, 其余 %XX (UTF-8 字节).
    fn form_encode(value: &str) -> String {
        let mut out = String::with_capacity(value.len());
        for &byte in value.as_bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                    out.push(byte as char)
                }
                b' ' => out.push('+'),
                _ => out.push_str(&format!("%{byte:02X}")),
            }
        }
        out
    }

    /// Form identity round-trip 矩阵: 中文 / + % # ? \ / 字面 %2e%2e 与 %2F /
    /// 原始 bidi/default-ignorable / CR LF CRLF / 24 个非 U+0020 White_Space /
    /// U+0020 单双内部与前导尾随变体.
    fn identity_matrix_names() -> Vec<String> {
        let mut names: Vec<String> = vec![
            "中文.txt".into(),
            "a+b.txt".into(),
            "a%b.txt".into(),
            "a#b.txt".into(),
            "a?b.txt".into(),
            "a\\b.txt".into(),
            "%2e%2e".into(),
            "%2F".into(),
            "%2F.txt".into(),
            "report%0D.command".into(),
            "\u{202E}evil.md".into(),
            "a\u{200B}b.md".into(),
            "\u{2060}x.txt".into(),
            "x\u{FEFF}.txt".into(),
            "report\u{000D}.command".into(),
            "report\u{000A}.command".into(),
            "report\u{000D}\u{000A}.command".into(),
            "a b.txt".into(),
            "a  b.txt".into(),
            " leading.txt".into(),
            "trailing .txt".into(),
        ];
        let whitespace = "\u{0009}\u{000A}\u{000B}\u{000C}\u{000D}\u{0085}\u{00A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}";
        assert_eq!(
            whitespace.chars().count(),
            24,
            "必须恰好 24 个非 U+0020 White_Space 字符"
        );
        assert!(
            whitespace.chars().all(|c| c.is_whitespace() && c != ' '),
            "矩阵字符必须是 White_Space 且非 U+0020"
        );
        names.extend(whitespace.chars().map(|c| c.to_string()));
        // Windows 文件系统不能创建控制字符及这些保留字符的文件名.
        #[cfg(windows)]
        names.retain(|name| {
            !name.chars().any(|c| {
                c < ' ' || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            })
        });
        names
    }

    /// 测试 opener: 记录每次收到的完整 PathBuf (exact identity, 禁止 lossy 比较).
    #[derive(Default)]
    struct RecordingOpener {
        opened: Mutex<Vec<PathBuf>>,
    }

    impl RecordingOpener {
        fn new() -> Self {
            Self::default()
        }
        fn opened(&self) -> Vec<PathBuf> {
            self.opened.lock().expect("opener lock").clone()
        }
    }

    impl OpenWith for RecordingOpener {
        fn open(&self, path: &Path) -> io::Result<()> {
            self.opened
                .lock()
                .expect("opener lock")
                .push(path.to_path_buf());
            Ok(())
        }
    }

    /// 测试 opener: spawn 恒失败 (对应 500 分支).
    struct FailingOpener;

    impl OpenWith for FailingOpener {
        fn open(&self, _path: &Path) -> io::Result<()> {
            Err(io::Error::other("intentional spawn failure"))
        }
    }

    /// Host 字面 loopback 判定表: localhost (大小写不敏感) / 127.0.0.1 / [::1],
    /// 各可带任意端口; 其余一律拒绝 (fail closed).
    #[test]
    fn host_is_loopback_table() {
        for host in [
            "localhost",
            "LOCALHOST",
            "LocalHost",
            "localhost:8888",
            "localhost:abc",
            "127.0.0.1",
            "127.0.0.1:8888",
            "[::1]",
            "[::1]:8888",
            "[::1]:https",
        ] {
            assert!(host_is_loopback(host), "host 必须通过: {host:?}");
        }
        for host in [
            "",
            "example.com",
            "example.com:8080",
            "localhost.evil.com",
            "127.0.0.2",
            "127.0.0.1.5",
            "::1",
            "::1:8888",
            "[::2]",
            "[::1]x",
            "[::1]:",
            "localhost:",
            "127.0.0.1:8888:9",
            " localhost",
            "[::1",
        ] {
            assert!(!host_is_loopback(host), "host 必须拒绝: {host:?}");
        }
    }

    /// 真实 app 的系统随机 token 必须恰好嵌入一次, 并用于同一 Router 的授权链.
    /// 只提交不存在的路径: 有效 token 到达 404, 无效 token 在此前被拒绝, 不调用系统 opener.
    #[tokio::test]
    async fn real_app_token_round_trips_through_native_open_authorization() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path().to_path_buf()).expect("app initialization");
        let res = app
            .clone()
            .oneshot(page_request(Some(loopback_peer()), "localhost", "/"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = body_to_string(res).await;
        let token_metas: Vec<_> = body
            .split("<meta ")
            .skip(1)
            .map(|tag| tag.split('>').next().unwrap())
            .filter(|tag| tag.contains(r#"name="cb-native-open-token""#))
            .collect();
        assert_eq!(token_metas.len(), 1, "exactly one token meta");
        let token = token_metas[0]
            .split(r#"content=""#)
            .nth(1)
            .and_then(|value| value.split('"').next())
            .expect("token meta content");
        assert_eq!(token.len(), 32);
        assert!(
            token
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "token must be lowercase hex"
        );
        assert_eq!(
            body.matches(token).count(),
            1,
            "token embedded exactly once"
        );

        let incorrect_first = if token.starts_with('0') { '1' } else { '0' };
        let incorrect = format!("{incorrect_first}{}", &token[1..]);
        for (provided, expected) in [
            (token, StatusCode::NOT_FOUND),
            (incorrect.as_str(), StatusCode::FORBIDDEN),
        ] {
            let res = app
                .clone()
                .oneshot(native_request(
                    &format!("path=missing.txt&token={provided}"),
                    Some(loopback_peer()),
                    "localhost",
                    Some("http://localhost"),
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), expected);
        }
    }

    /// token 嵌入: 目录页与搜索页仅在 peer loopback + Host 字面 loopback 时
    /// 嵌入 token 与 native 控制; 其余 fail closed (无 meta, 无按钮).
    #[tokio::test]
    async fn token_embedded_only_for_loopback_peer_and_literal_loopback_host() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::new(RecordingOpener::new()),
            None,
        );

        // 目录页正向: 各种字面 loopback Host
        for host in [
            "localhost",
            "LOCALHOST",
            "127.0.0.1",
            "localhost:8888",
            "[::1]:8888",
        ] {
            let res = app
                .clone()
                .oneshot(page_request(Some(loopback_peer()), host, "/"))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "host {host:?}");
            let body = body_to_string(res).await;
            assert!(body.contains("cb-native-open-token"), "host {host:?}");
            assert!(
                body.contains(&format!(r#"content="{TOKEN}""#)),
                "host {host:?}: token meta 缺失"
            );
            assert!(
                body.contains(r#"data-cb-action="native""#),
                "host {host:?}: native 控制缺失"
            );
        }

        // 目录页负向: 无 peer / 非 loopback peer / 非字面 Host
        for (peer, host) in [
            (None, "localhost"),
            (Some(nonloopback_peer()), "localhost"),
            (Some(loopback_peer()), "evil.com"),
            (Some(loopback_peer()), "localhost.evil.com"),
        ] {
            let res = app
                .clone()
                .oneshot(page_request(peer, host, "/"))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "peer {peer:?} host {host:?}");
            let body = body_to_string(res).await;
            assert!(
                !body.contains("cb-native-open-token"),
                "peer {peer:?} host {host:?}: 不得嵌入 token"
            );
            assert!(
                !body.contains(r#"data-cb-action="native""#),
                "peer {peer:?} host {host:?}: 不得渲染 native 控制"
            );
        }

        // 搜索页: 正向 / 负向
        let res = app
            .clone()
            .oneshot(page_request(
                Some(loopback_peer()),
                "localhost",
                "/__/search?q=1.txt",
            ))
            .await
            .unwrap();
        assert!(body_to_string(res).await.contains("cb-native-open-token"));
        let res = app
            .clone()
            .oneshot(page_request(
                Some(loopback_peer()),
                "evil.com",
                "/__/search?q=1.txt",
            ))
            .await
            .unwrap();
        assert!(!body_to_string(res).await.contains("cb-native-open-token"));
    }

    /// native-open 校验链: peer/Host/Origin/token 任一失败 -> 403, opener 绝不调用.
    #[tokio::test]
    async fn native_open_validation_chain_403_without_opener_call() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        let body_ok = format!("path=1.txt&token={TOKEN}");
        let cases: Vec<ValidationCase<'_>> = vec![
            (
                None,
                "localhost",
                Some("http://localhost"),
                body_ok.clone(),
                "无 peer (ConnectInfo 缺失)",
            ),
            (
                Some(nonloopback_peer()),
                "localhost",
                Some("http://localhost"),
                body_ok.clone(),
                "非 loopback peer",
            ),
            (
                Some(loopback_peer()),
                "evil.com",
                Some("http://localhost"),
                body_ok.clone(),
                "Host 非字面 loopback",
            ),
            (
                Some(loopback_peer()),
                "localhost",
                None,
                body_ok.clone(),
                "Origin 缺失",
            ),
            (
                Some(loopback_peer()),
                "localhost",
                Some("http://evil.com"),
                body_ok.clone(),
                "Origin 不匹配",
            ),
            (
                Some(loopback_peer()),
                "localhost",
                Some("null"),
                body_ok.clone(),
                "Origin 为 null",
            ),
            (
                Some(loopback_peer()),
                "localhost",
                Some("http://localhost"),
                "path=1.txt&token=wrong-token".to_string(),
                "token 错误",
            ),
            (
                Some(loopback_peer()),
                "localhost",
                Some("http://localhost"),
                format!("token={TOKEN}"),
                "path 字段缺失",
            ),
        ];
        for (peer, host, origin, body, label) in cases {
            let res = app
                .clone()
                .oneshot(native_request(&body, peer, host, origin))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{label}");
        }
        assert!(
            opener.opened().is_empty(),
            "opener 不得被调用: {:?}",
            opener.opened()
        );
    }

    /// Task-6 复审修复 (security review finding): form body 解析必须严格晚于
    /// 校验链 1–3 (peer / Host / Origin). 缺失 Content-Type 的 body 在链前失败
    /// 的组合 (无 peer / 非 loopback / 坏 Host / 坏 Origin) 一律 403 — 绝不允许
    /// axum extractor 阶段的 415 抢先; opener 绝不调用.
    #[tokio::test]
    async fn native_open_missing_content_type_chain_403_no_opener() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        let body = format!("path=1.txt&token={TOKEN}");
        let cases: Vec<(Option<SocketAddr>, &str, Option<&str>, &str)> = vec![
            (
                None,
                "localhost",
                Some("http://localhost"),
                "无 peer (ConnectInfo 缺失)",
            ),
            (
                Some(nonloopback_peer()),
                "localhost",
                Some("http://localhost"),
                "非 loopback peer",
            ),
            (
                Some(loopback_peer()),
                "evil.com",
                Some("http://localhost"),
                "Host 非字面 loopback",
            ),
            (
                Some(loopback_peer()),
                "localhost",
                Some("http://evil.com"),
                "Origin 不匹配",
            ),
        ];
        for (peer, host, origin, label) in cases {
            let res = app
                .clone()
                .oneshot(native_request_with_ct(
                    Body::from(body.clone()),
                    None,
                    peer,
                    host,
                    origin,
                ))
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "{label}: 缺失 Content-Type 的 body 不得在链前产生非 403 状态"
            );
        }
        assert!(
            opener.opened().is_empty(),
            "opener 不得被调用: {:?}",
            opener.opened()
        );
    }

    /// 同上, 但 Content-Type 存在却错误 (text/plain / application/json):
    /// Form extractor 同样在链前拒绝 -> 415; 修复后必须由链的 403 接管.
    #[tokio::test]
    async fn native_open_wrong_content_type_chain_403_no_opener() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        let body = format!("path=1.txt&token={TOKEN}");
        for content_type in ["text/plain", "application/json"] {
            let cases: Vec<(Option<SocketAddr>, &str, Option<&str>, &str)> = vec![
                (
                    None,
                    "localhost",
                    Some("http://localhost"),
                    "无 peer (ConnectInfo 缺失)",
                ),
                (
                    Some(nonloopback_peer()),
                    "localhost",
                    Some("http://localhost"),
                    "非 loopback peer",
                ),
                (
                    Some(loopback_peer()),
                    "evil.com",
                    Some("http://localhost"),
                    "Host 非字面 loopback",
                ),
                (
                    Some(loopback_peer()),
                    "localhost",
                    Some("http://evil.com"),
                    "Origin 不匹配",
                ),
            ];
            for (peer, host, origin, label) in cases {
                let res = app
                    .clone()
                    .oneshot(native_request_with_ct(
                        Body::from(body.clone()),
                        Some(content_type),
                        peer,
                        host,
                        origin,
                    ))
                    .await
                    .unwrap();
                assert_eq!(
                    res.status(),
                    StatusCode::FORBIDDEN,
                    "Content-Type {content_type:?} {label}: 链前失败必须 403"
                );
            }
        }
        assert!(
            opener.opened().is_empty(),
            "opener 不得被调用: {:?}",
            opener.opened()
        );
    }

    /// 授权边界 (peer/Host/Origin 全部通过) 下, 缺失/错误 Content-Type 与畸形
    /// body (非法 UTF-8 字节) 仍 fail closed (403) 且 opener 绝不调用 —
    /// form 解析/拒绝发生在链 1–3 之后, 任何 body 问题都不得绕过校验链.
    #[tokio::test]
    async fn native_open_authorized_bad_form_fails_closed_403_no_opener() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        let form = format!("path=1.txt&token={TOKEN}");
        let variants: Vec<(Body, Option<&str>, &str)> = vec![
            (Body::from(form.clone()), None, "缺失 Content-Type"),
            (
                Body::from(form.clone()),
                Some("text/plain"),
                "错误 Content-Type",
            ),
            (
                Body::from(vec![0xffu8, 0xfe]),
                Some("application/x-www-form-urlencoded"),
                "畸形 body (非法 UTF-8 字节)",
            ),
        ];
        for (body, content_type, label) in variants {
            let res = app
                .clone()
                .oneshot(native_request_with_ct(
                    body,
                    content_type,
                    Some(loopback_peer()),
                    "localhost",
                    Some("http://localhost"),
                ))
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "{label}: 授权边界畸形 form 必须 fail closed 403"
            );
        }
        assert!(
            opener.opened().is_empty(),
            "opener 不得被调用: {:?}",
            opener.opened()
        );
    }

    /// 越界 403 / 不存在 404 只在完整校验链通过后判定.
    #[tokio::test]
    async fn native_open_traversal_403_and_missing_404_after_chain() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        // 链 (peer/Host/Origin/token) 全部通过后: 越界 -> 403
        let body = format!("path={}&token={TOKEN}", form_encode("../../etc/passwd"));
        let res = app
            .clone()
            .oneshot(native_request(
                &body,
                Some(loopback_peer()),
                "localhost",
                Some("http://localhost"),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // 链全部通过后: 目标不存在 -> 404
        let body = format!("path=nope.txt&token={TOKEN}");
        let res = app
            .clone()
            .oneshot(native_request(
                &body,
                Some(loopback_peer()),
                "localhost",
                Some("http://localhost"),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        assert!(opener.opened().is_empty());
    }

    /// 正向: Host/Origin 大小写不敏感, 204, RecordingOpener 恰好一次收到
    /// resolve_within_root 后的绝对完整 PathBuf.
    #[tokio::test]
    async fn native_open_valid_204_exact_absolute_path_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        let body = format!("path=1.txt&token={TOKEN}");
        let res = app
            .clone()
            .oneshot(native_request(
                &body,
                Some(loopback_peer()),
                "LOCALHOST",
                Some("HTTP://LOCALHOST"),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        let opened = opener.opened();
        assert_eq!(opened, vec![dir.path().join("1.txt")], "exact 绝对 PathBuf");
    }

    /// opener spawn 失败 -> 500.
    #[tokio::test]
    async fn native_open_spawn_failure_is_500() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("1.txt"), "x").unwrap();
        let app = app_with(
            dir.path().to_path_buf(),
            TOKEN.to_string(),
            Arc::new(FailingOpener),
            None,
        );
        let body = format!("path=1.txt&token={TOKEN}");
        let res = app
            .clone()
            .oneshot(native_request(
                &body,
                Some(loopback_peer()),
                "localhost",
                Some("http://localhost"),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    /// Form identity round-trip: 全部矩阵名 (含 CR/LF/CRLF, 24 个非 U+0020
    /// White_Space, bidi/default-ignorable, 字面 percent) 单次 form decode 后
    /// 精确到达完整 PathBuf; 无显示转义进入 identity; 每个恰被打开一次.
    #[tokio::test]
    async fn native_open_form_identity_round_trip_exact_pathbuf() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let names = identity_matrix_names();
        for name in &names {
            std::fs::write(root.join(name), b"x").unwrap();
        }
        let opener = Arc::new(RecordingOpener::new());
        let app = app_with(
            root.clone(),
            TOKEN.to_string(),
            Arc::clone(&opener) as Arc<dyn OpenWith>,
            None,
        );

        for name in &names {
            let body = format!("path={}&token={TOKEN}", form_encode(name));
            let res = app
                .clone()
                .oneshot(native_request(
                    &body,
                    Some(loopback_peer()),
                    "localhost",
                    Some("http://localhost"),
                ))
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::NO_CONTENT,
                "name {name:?} wire {:?}",
                form_encode(name)
            );
        }

        let opened = opener.opened();
        assert_eq!(
            opened.len(),
            names.len(),
            "每个矩阵名必须恰好打开一次: {opened:?}"
        );
        for (index, name) in names.iter().enumerate() {
            assert_eq!(
                opened[index],
                root.join(name),
                "exact PathBuf identity (无显示转义)"
            );
        }
    }

    /// 子进程 helper 模式 (当前 test executable, 零外部依赖):
    /// CHAPBOOK_REAPER_MODE=long -> 长时间运行不退出; 其余 -> 立即退出.
    #[test]
    fn reaper_process_helper() {
        if let Some("long") = std::env::var("CHAPBOOK_REAPER_MODE").ok().as_deref() {
            loop {
                std::thread::sleep(std::time::Duration::from_secs(3600));
            }
        }
    }

    /// reaper 正常路径: 立即退出的 child 被异步 wait 回收, JoinHandle 快速完成.
    #[tokio::test]
    async fn reaper_immediate_child_completes() {
        let child = tokio::process::Command::new(std::env::current_exe().expect("test exe"))
            .arg("reaper_process_helper")
            .arg("--nocapture")
            .env("CHAPBOOK_REAPER_MODE", "exit")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn helper");
        let start = std::time::Instant::now();
        spawn_reaper(child).await.expect("reaper join");
        assert!(
            start.elapsed() < std::time::Duration::from_secs(5),
            "reaper 必须在 child 退出后快速完成"
        );
    }

    /// runtime shutdown 不挂起 + kill-on-drop: 长运行 helper 放入独立 runtime,
    /// drop runtime 在固定短超时内返回 (证明不存在 spawn_blocking(wait) 挂起),
    /// 且 child 被 kill-on-drop 终止 (stdout pipe EOF — 通道同步, 无 sleep race).
    #[test]
    fn reaper_runtime_drop_returns_quickly_and_kills_long_child() {
        let mut cmd = tokio::process::Command::new(std::env::current_exe().expect("test exe"));
        cmd.arg("reaper_process_helper")
            .arg("--nocapture")
            .env("CHAPBOOK_REAPER_MODE", "long")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("standalone runtime");
        let mut child = rt
            .block_on(async { cmd.spawn() })
            .expect("spawn long helper");
        let pid = child.id().expect("child pid");
        let mut stdout = child.stdout.take().expect("piped stdout");

        // reaper 在独立 runtime 内运行; 观察线程等待 child stdout EOF (进程死亡)
        let reaper = {
            let _guard = rt.enter();
            spawn_reaper(child)
        };
        drop(reaper);
        let (eof_tx, eof_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            use tokio::io::AsyncReadExt;
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("observer runtime");
            rt.block_on(async {
                let mut buf = [0u8; 1];
                loop {
                    match stdout.read(&mut buf).await {
                        Ok(0) | Err(_) => break, // EOF: 子进程已终止
                        Ok(_) => {}
                    }
                }
            });
            let _ = eof_tx.send(());
        });

        let start = std::time::Instant::now();
        drop(rt);
        assert!(
            start.elapsed() < std::time::Duration::from_secs(5),
            "runtime shutdown 不得在 pending wait 上挂起"
        );
        eof_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap_or_else(|_| panic!("kill-on-drop 必须终止长运行 child (pid {pid})"));
    }
}
