//! 客户端验证集成测试：关闭零变化、门禁、验证页三态、提交、会话与限速.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, Response, StatusCode, header};
use tempfile::TempDir;
use tower::ServiceExt;

use chapbook::routes::{self, AppOptions};

const FORM_TYPE: &str = "application/x-www-form-urlencoded";

fn non_loopback() -> SocketAddr {
    "192.168.1.24:51000".parse().unwrap()
}

fn other_non_loopback() -> SocketAddr {
    "192.168.1.25:51000".parse().unwrap()
}

fn loopback() -> SocketAddr {
    "127.0.0.1:51000".parse().unwrap()
}

fn fixture() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("1.txt"), "text 1").unwrap();
    std::fs::create_dir(dir.path().join("deep")).unwrap();
    std::fs::write(dir.path().join("deep/a.txt"), "deep text").unwrap();
    dir
}

fn enabled(root: &Path) -> (Router, String) {
    let (app, code) = routes::app_with_options(root.to_path_buf(), AppOptions { verify: true })
        .expect("app with verify");
    (app, code.expect("verify code"))
}

async fn req(
    app: &Router,
    method: Method,
    uri: &str,
    peer: Option<SocketAddr>,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Response<Body> {
    let mut builder = Request::builder().method(method).uri(uri);
    for (key, value) in headers {
        builder = builder.header(*key, *value);
    }
    let mut request = builder
        .body(Body::from(body.to_vec()))
        .expect("build request");
    if let Some(peer) = peer {
        request.extensions_mut().insert(ConnectInfo(peer));
    }
    app.clone().oneshot(request).await.expect("oneshot")
}

async fn get(app: &Router, uri: &str, peer: Option<SocketAddr>) -> Response<Body> {
    req(app, Method::GET, uri, peer, &[], b"").await
}

async fn get_with(
    app: &Router,
    uri: &str,
    peer: Option<SocketAddr>,
    headers: &[(&str, &str)],
) -> Response<Body> {
    req(app, Method::GET, uri, peer, headers, b"").await
}

async fn body_bytes(res: Response<Body>) -> Vec<u8> {
    to_bytes(res.into_body(), usize::MAX)
        .await
        .expect("read body")
        .to_vec()
}

async fn body_string(res: Response<Body>) -> String {
    String::from_utf8(body_bytes(res).await).expect("utf-8 body")
}

fn header_value(res: &Response<Body>, name: impl header::AsHeaderName) -> Option<&str> {
    res.headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
}

fn form_encode(input: &str) -> String {
    let mut out = String::new();
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn verify_form(code: &str, next: Option<&str>) -> Vec<u8> {
    match next {
        Some(next) => format!("code={}&next={}", form_encode(code), form_encode(next)).into_bytes(),
        None => format!("code={}", form_encode(code)).into_bytes(),
    }
}

async fn post_form(
    app: &Router,
    peer: Option<SocketAddr>,
    content_type: Option<&str>,
    body: &[u8],
) -> Response<Body> {
    let mut headers = Vec::new();
    if let Some(content_type) = content_type {
        headers.push(("content-type", content_type));
    }
    req(app, Method::POST, "/__/verify", peer, &headers, body).await
}

fn assert_verify_text_error(res: &Response<Body>, status: StatusCode) {
    assert_eq!(res.status(), status);
    assert_eq!(
        header_value(res, header::CONTENT_TYPE),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(header_value(res, header::CACHE_CONTROL), Some("no-store"));
    assert_eq!(
        header_value(res, header::X_CONTENT_TYPE_OPTIONS),
        Some("nosniff")
    );
}

fn assert_verify_page_headers(res: &Response<Body>) {
    assert_eq!(
        header_value(res, header::CONTENT_TYPE),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        header_value(res, header::CONTENT_SECURITY_POLICY),
        Some("frame-ancestors 'none'; script-src 'self'")
    );
    assert_eq!(header_value(res, header::X_FRAME_OPTIONS), Some("DENY"));
    assert_eq!(
        header_value(res, header::X_CONTENT_TYPE_OPTIONS),
        Some("nosniff")
    );
    assert_eq!(header_value(res, header::CACHE_CONTROL), Some("no-store"));
}

fn cookie_token(res: &Response<Body>) -> Option<String> {
    let value = header_value(res, header::SET_COOKIE)?;
    let rest = value.strip_prefix("cb_verify=")?;
    Some(rest.split(';').next()?.to_owned())
}

fn wrong_code(code: &str) -> String {
    if code == "00000000" {
        "00000001".to_owned()
    } else {
        "00000000".to_owned()
    }
}

#[tokio::test]
async fn disabled_by_default_has_no_verify_route_or_extra_headers() {
    let dir = fixture();
    let app = routes::app(dir.path().to_path_buf()).expect("app");
    let res = get(&app, "/__/verify", Some(loopback())).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    assert!(header_value(&res, header::CACHE_CONTROL).is_none());
    let res = req(&app, Method::POST, "/__/verify", Some(loopback()), &[], b"").await;
    assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);
    // 关闭时非回环也不被门禁改写（落到既有路由：不存在 → 404）。
    let res = get(&app, "/__/verify", Some(non_loopback())).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    let res = get(&app, "/", Some(non_loopback())).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(header_value(&res, header::CACHE_CONTROL).is_none());
    assert!(header_value(&res, header::X_CONTENT_TYPE_OPTIONS).is_none());
    let (_, code) =
        routes::app_with_options(dir.path().to_path_buf(), AppOptions { verify: false })
            .expect("app options off");
    assert!(code.is_none());
}

#[tokio::test]
async fn disabled_serves_existing_root_entry_for_verify_path() {
    // 关闭时 `/__/verify` 只是普通 URL：根目录存在 `__/verify` 条目时按基线服务。
    let dir = fixture();
    std::fs::create_dir(dir.path().join("__")).unwrap();
    std::fs::write(dir.path().join("__/verify"), "file named verify").unwrap();
    let app = routes::app(dir.path().to_path_buf()).expect("app");
    let res = get(&app, "/__/verify", Some(loopback())).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_string(res).await, "file named verify");
    let res = req(&app, Method::POST, "/__/verify", Some(loopback()), &[], b"").await;
    assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);
}

#[tokio::test]
async fn enabled_loopback_passes_without_verification() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    assert_eq!(code.len(), 8);
    assert!(code.bytes().all(|b| b.is_ascii_digit()));

    let res = get(&app, "/", Some(loopback())).await;
    assert_eq!(res.status(), StatusCode::OK);
    let listing = body_string(res).await;
    assert!(listing.contains("1.txt"), "{listing}");
    assert!(listing.contains("deep"), "{listing}");

    // 开启验证不改变回环页面带本机打开入口的既有行为（回环 peer + 字面回环 Host）。
    let res = get_with(&app, "/", Some(loopback()), &[("host", "127.0.0.1:51000")]).await;
    assert_eq!(res.status(), StatusCode::OK);
    let listing = body_string(res).await;
    assert!(
        listing.contains(r#"name="cb-native-open-token""#),
        "{listing}"
    );
    assert!(listing.contains(r#"data-cb-action="native""#), "{listing}");

    let res = get(&app, "/deep/a.txt?x=1", Some(loopback())).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_string(res).await, "deep text");

    let res = get(&app, "/__/verify", Some(loopback())).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_verify_page_headers(&res);
    let body = body_string(res).await;
    assert!(body.contains("<title>客户端验证 · Chapbook</title>"));
    assert!(!body.contains("cb-native-open-token"));
    assert!(!body.contains("<script"));
}

#[tokio::test]
async fn non_loopback_get_family_redirects_to_verify_and_allowed_paths_pass() {
    let dir = fixture();
    let (app, _) = enabled(dir.path());
    let peer = Some(non_loopback());

    let cases = [
        ("/", "/__/verify?next=/"),
        (
            "/deep/a.txt?x=1&y=2",
            "/__/verify?next=/deep/a.txt%3Fx%3D1%26y%3D2",
        ),
        ("/1.txt?raw=1", "/__/verify?next=/1.txt%3Fraw%3D1"),
        ("/1.txt?download=1", "/__/verify?next=/1.txt%3Fdownload%3D1"),
        ("/1.txt?fragment=1", "/__/verify?next=/1.txt%3Ffragment%3D1"),
        ("/__/tree", "/__/verify?next=/__/tree"),
        ("/__/search?q=1", "/__/verify?next=/__/search%3Fq%3D1"),
        ("/__/book-page/x", "/__/verify?next=/__/book-page/x"),
        ("/__/native-open", "/__/verify?next=/__/native-open"),
        ("/missing", "/__/verify?next=/missing"),
        ("/__/verify/", "/__/verify?next=/"),
    ];
    for (uri, location) in cases {
        let res = get(&app, uri, peer).await;
        assert_eq!(res.status(), StatusCode::SEE_OTHER, "{uri}");
        assert_eq!(
            header_value(&res, header::LOCATION),
            Some(location),
            "{uri}"
        );
        assert_eq!(
            header_value(&res, header::CACHE_CONTROL),
            Some("no-store"),
            "{uri}"
        );
        assert_eq!(header_value(&res, header::SET_COOKIE), None, "{uri}");
        assert!(body_bytes(res).await.is_empty(), "{uri}");
    }

    // 缺失 ConnectInfo 视同非回环（fail closed）。
    let res = get(&app, "/", None).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        header_value(&res, header::LOCATION),
        Some("/__/verify?next=/")
    );

    // 未验证的 HEAD 同样被门禁 303 挡在验证页，不泄露目标。
    let res = req(&app, Method::HEAD, "/deep/a.txt?x=1", peer, &[], b"").await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        header_value(&res, header::LOCATION),
        Some("/__/verify?next=/deep/a.txt%3Fx%3D1")
    );
    assert_eq!(header_value(&res, header::CACHE_CONTROL), Some("no-store"));
    assert!(body_bytes(res).await.is_empty());

    // 放行集：验证页、静态资源（含 HEAD）。
    let res = get(&app, "/__/verify", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_verify_page_headers(&res);
    let res = req(&app, Method::HEAD, "/__/verify", peer, &[], b"").await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(body_bytes(res).await.is_empty());
    let res = get(&app, "/__/static/css/chapbook-theme.css", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(body_string(res).await.contains(".cb-verify"));
    let res = get(&app, "/__/static/brand/mark.svg", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = get(&app, "/__/static/nope", peer).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    let res = get(&app, "/__/verify?next=%2Fdeep%2Fa.txt%3Fx%3D1", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(
        body_string(res)
            .await
            .contains(r#"name="next" value="/deep/a.txt?x=1""#)
    );
}

#[tokio::test]
async fn non_get_methods_are_forbidden_with_fixed_plain_text() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let peer = Some(non_loopback());
    for (method, uri) in [
        (Method::POST, "/__/native-open"),
        (Method::POST, "/foo"),
        (Method::POST, "/__/static/x"),
        (Method::POST, "/__/status"),
        (Method::DELETE, "/"),
        (Method::PUT, "/1.txt"),
        (Method::PATCH, "/__/verify"),
        (Method::OPTIONS, "/__/status"),
    ] {
        let res = req(&app, method.clone(), uri, peer, &[], b"").await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "{method} {uri}");
        assert_eq!(
            header_value(&res, header::CONTENT_TYPE),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(header_value(&res, header::CACHE_CONTROL), Some("no-store"));
        assert_eq!(
            header_value(&res, header::X_CONTENT_TYPE_OPTIONS),
            Some("nosniff")
        );
        assert_eq!(body_string(res).await, "需要客户端验证。\n");
    }
    // 403 不泄露路径、验证码或 token。
    let res = req(&app, Method::DELETE, "/deep/a.txt", peer, &[], b"").await;
    let body = body_string(res).await;
    assert_eq!(body, "需要客户端验证。\n");
    assert!(!body.contains(&code));
    assert!(!body.contains("deep"));
}

#[tokio::test]
async fn verify_page_initial_structure_headers_and_escaping() {
    let dir = fixture();
    let (app, _) = enabled(dir.path());
    let peer = Some(non_loopback());
    let res = get(&app, "/__/verify?next=%2Fdeep%2Fa.txt%3Fx%3D1", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_verify_page_headers(&res);
    let body = body_string(res).await;
    assert!(body.contains("<title>客户端验证 · Chapbook</title>"));
    assert!(body.contains("<h1>客户端验证</h1>"));
    assert!(body.contains(r#"<body class="cb-verify">"#));
    assert!(body.contains(r#"<form method="post" action="/__/verify" enctype="application/x-www-form-urlencoded" autocomplete="off">"#));
    assert!(body.contains(r#"<input type="hidden" name="next" value="/deep/a.txt?x=1">"#));
    assert!(body.contains(r#"<label for="code">验证码</label>"#));
    assert!(body.contains(r#"<p id="format">可含空格或连字符</p>"#));
    for needle in [
        r#"id="code""#,
        r#"name="code""#,
        r#"type="text""#,
        r#"inputmode="numeric""#,
        r#"enterkeyhint="go""#,
        r#"autocomplete="off""#,
        r#"autocapitalize="none""#,
        r#"spellcheck="false""#,
        " required",
        r#"placeholder="8 位数字""#,
        r#"aria-describedby="intro format source""#,
    ] {
        assert!(body.contains(needle), "missing {needle}");
    }
    assert!(!body.contains("aria-invalid"));
    assert!(!body.contains("autofocus"));
    assert!(!body.contains("maxlength"));
    assert!(!body.contains("<script"));
    assert!(!body.contains("cb-native-open-token"));
    assert!(!body.contains("chapbook-browser.js"));
    assert!(body.contains(r#"<button type="submit">验证并继续</button>"#));
    assert!(body.contains(r#"<p id="source">验证码可在主机的启动器或终端中查看。</p>"#));

    // 隐藏 next 只做 HTML 转义，不进入可见文案/标题。
    let res = get(&app, "/__/verify?next=%2Fa%22%3E%3Cb%3E", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = body_string(res).await;
    assert!(body.contains(r#"value="/a&quot;&gt;&lt;b&gt;""#));
    assert!(!body.contains("<b>"));
    assert!(!body.contains("/a\"><b>"));
    assert_eq!(body.matches("&quot;&gt;&lt;b&gt;").count(), 1);

    // 畸形查询串不让 GET 500/400：按缺省 next 渲染。
    let res = get(&app, "/__/verify?next=%ZZ", peer).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(
        body_string(res)
            .await
            .contains(r#"<input type="hidden" name="next" value="/">"#)
    );
}

#[tokio::test]
async fn submit_success_sets_cookie_rotates_session_and_redirects() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let peer = Some(non_loopback());

    let body = verify_form(
        &format!("{} {}", &code[..4], &code[4..]),
        Some("/deep/a.txt?x=1&y=2"),
    );
    let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        header_value(&res, header::LOCATION),
        Some("/deep/a.txt?x=1&y=2")
    );
    assert_eq!(header_value(&res, header::CACHE_CONTROL), Some("no-store"));
    let set_cookie = header_value(&res, header::SET_COOKIE)
        .expect("set-cookie")
        .to_owned();
    let token = cookie_token(&res).expect("token");
    assert!(body_bytes(res).await.is_empty());
    assert_eq!(token.len(), 32);
    assert!(
        token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    );
    assert_eq!(
        set_cookie,
        format!("cb_verify={token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400")
    );
    assert!(!set_cookie.contains("Secure"));
    assert!(!set_cookie.contains("Domain"));

    let cookie = format!("cb_verify={token}");
    let res = get_with(&app, "/deep/a.txt?x=1&y=2", peer, &[("cookie", &cookie)]).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_string(res).await, "deep text");
    // 已验证的非回环客户端即使伪造回环 Host，也不嵌入本机打开 token/入口。
    let res = get_with(
        &app,
        "/",
        peer,
        &[("cookie", &cookie), ("host", "127.0.0.1:51000")],
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let listing = body_string(res).await;
    assert!(listing.contains("1.txt"), "{listing}");
    assert!(!listing.contains("cb-native-open-token"), "{listing}");
    assert!(!listing.contains(r#"data-cb-action="native""#), "{listing}");
    // 有效会话访问验证页直接 303 到清洗后的 next。
    let res = get_with(
        &app,
        "/__/verify?next=%2Fdeep%2Fa.txt%3Fx%3D1",
        peer,
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        header_value(&res, header::LOCATION),
        Some("/deep/a.txt?x=1")
    );
    assert_eq!(header_value(&res, header::CACHE_CONTROL), Some("no-store"));

    // 未知 cookie 视同未验证。
    let res = get_with(&app, "/", peer, &[("cookie", "cb_verify=deadbeef")]).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        header_value(&res, header::LOCATION),
        Some("/__/verify?next=/")
    );

    // 成功时若携带有效旧 cookie：旧 token 被移除，只发新 cookie；新 token 有效。
    let body = verify_form(&code, Some("/deep/a.txt"));
    let res = req(
        &app,
        Method::POST,
        "/__/verify",
        peer,
        &[("content-type", FORM_TYPE), ("cookie", &cookie)],
        &body,
    )
    .await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    let new_token = cookie_token(&res).expect("new token");
    assert_ne!(new_token, token);
    let old_cookie = format!("cb_verify={token}");
    let res = get_with(&app, "/deep/a.txt", peer, &[("cookie", &old_cookie)]).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    let new_cookie = format!("cb_verify={new_token}");
    let res = get_with(&app, "/deep/a.txt", peer, &[("cookie", &new_cookie)]).await;
    assert_eq!(res.status(), StatusCode::OK);

    // `Content-Type` 允许带参数。
    let body = verify_form(&code, Some("/"));
    let res = post_form(
        &app,
        peer,
        Some("application/x-www-form-urlencoded; charset=utf-8"),
        &body,
    )
    .await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(header_value(&res, header::LOCATION), Some("/"));

    // 连续输错不会影响下一次正确提交从新 IP 的额度；成功清零该 IP 失败计数。
    let fail_peer = Some(other_non_loopback());
    let wrong = wrong_code(&code);
    for _ in 0..2 {
        let res = post_form(&app, fail_peer, Some(FORM_TYPE), &verify_form(&wrong, None)).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
    let res = post_form(&app, fail_peer, Some(FORM_TYPE), &verify_form(&code, None)).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    // 计数已清零：同一 IP 再失败 5 次仍是 401（第 6 次才 429）。
    for _ in 0..5 {
        let res = post_form(&app, fail_peer, Some(FORM_TYPE), &verify_form(&wrong, None)).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
    let res = post_form(&app, fail_peer, Some(FORM_TYPE), &verify_form(&code, None)).await;
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn submit_failure_401_and_rate_limit_429_sequence() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let peer = Some(non_loopback());
    let wrong = wrong_code(&code);

    for attempt in 0..5 {
        let next = if attempt == 0 {
            "//evil"
        } else {
            "/deep/a.txt?x=1"
        };
        let body = verify_form(&wrong, Some(next));
        let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "attempt {attempt}");
        assert_verify_page_headers(&res);
        assert_eq!(header_value(&res, header::SET_COOKIE), None);
        let page = body_string(res).await;
        assert!(page.contains("<title>验证未通过 · Chapbook</title>"));
        assert!(page.contains(r#"aria-describedby="notice intro format source""#));
        assert!(page.contains(r#"aria-invalid="true""#));
        assert!(
            page.contains(r#"<p id="notice" role="alert">验证未通过，请核对验证码后重试。</p>"#)
        );
        assert!(!page.contains(&wrong), "input must not be echoed");
        assert!(!page.contains("autofocus"));
        if attempt == 0 {
            assert!(page.contains(r#"<input type="hidden" name="next" value="/">"#));
        } else {
            assert!(page.contains(r#"<input type="hidden" name="next" value="/deep/a.txt?x=1">"#));
        }
    }

    // 第 6 次提交：即使验证码正确也 429；页面秒数与 Retry-After 一致，保留清洗后的 next。
    let body = verify_form(&code, Some("/deep/a.txt?x=1"));
    let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_verify_page_headers(&res);
    let retry = header_value(&res, header::RETRY_AFTER)
        .expect("Retry-After")
        .to_owned();
    let retry: u64 = retry.parse().expect("integer seconds");
    assert!((1..=60).contains(&retry), "retry {retry}");
    assert_eq!(header_value(&res, header::SET_COOKIE), None);
    let page = body_string(res).await;
    assert!(page.contains("<title>请稍后重试 · Chapbook</title>"));
    assert!(page.contains(r#"aria-describedby="notice intro format source""#));
    assert!(!page.contains("aria-invalid"));
    assert!(page.contains(&format!(
        r#"<p id="notice" role="status">尝试次数过多，请等 {retry} 秒再试。</p>"#
    )));
    assert!(page.contains(r#"<input type="hidden" name="next" value="/deep/a.txt?x=1">"#));

    // 429 页的隐藏 next 同样经过清洗：非法 next 回落 `/`，且不延长窗口。
    let body = verify_form(&code, Some("//evil"));
    let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    let retry_again = header_value(&res, header::RETRY_AFTER)
        .expect("Retry-After")
        .parse::<u64>()
        .expect("integer seconds");
    assert!(retry_again <= retry, "retry {retry_again} > {retry}");
    let page = body_string(res).await;
    assert!(
        page.contains(r#"<input type="hidden" name="next" value="/">"#),
        "{page}"
    );

    // 顺序：限速期间，非表单 Content-Type 仍先进 415、畸形表单仍先进 400。
    let res = post_form(&app, peer, Some("text/plain"), &body).await;
    assert_eq!(res.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(body_string(res).await, "仅接受表单提交。\n");
    let res = post_form(&app, peer, Some(FORM_TYPE), b"code=%ZZ").await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(body_string(res).await, "表单内容无法解析。\n");
    let res = post_form(&app, peer, None, &body).await;
    assert_eq!(res.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // 另一个 IP 不受影响，正确码仍可成功。
    let res = post_form(&app, Some(other_non_loopback()), Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
}

#[tokio::test]
async fn submit_form_errors_415_400_are_fixed_text_and_not_counted() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let peer = Some(non_loopback());
    let valid = verify_form(&code, Some("/"));

    for (content_type, body, status, text) in [
        (
            None,
            b"code=1".as_slice(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "仅接受表单提交。\n",
        ),
        (
            Some("application/json"),
            b"{\"code\":\"1\"}".as_slice(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "仅接受表单提交。\n",
        ),
        (
            Some(FORM_TYPE),
            b"code=%ZZ".as_slice(),
            StatusCode::BAD_REQUEST,
            "表单内容无法解析。\n",
        ),
        (
            Some(FORM_TYPE),
            b"code=%2".as_slice(),
            StatusCode::BAD_REQUEST,
            "表单内容无法解析。\n",
        ),
        (
            Some(FORM_TYPE),
            b"code=%FF".as_slice(),
            StatusCode::BAD_REQUEST,
            "表单内容无法解析。\n",
        ),
    ] {
        let res = post_form(&app, peer, content_type, body).await;
        assert_verify_text_error(&res, status);
        assert_eq!(body_string(res).await, text, "{content_type:?}");
    }
    // 上述 5 次都没有计入失败：正确码仍直接成功。
    let res = post_form(&app, peer, Some(FORM_TYPE), &valid).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
}

#[tokio::test]
async fn submit_next_sanitization_fallbacks_and_no_double_decode() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let peer = Some(non_loopback());

    let cases: &[(&str, &str)] = &[
        ("//evil", "/"),
        ("http://example.com/a", "/"),
        ("/__/verify", "/"),
        ("/__/verify/next", "/"),
        ("/__/verifyfoo", "/"),
        ("/a#b", "/"),
        ("/a\\b", "/"),
        ("/中文", "/"),
        ("/a b", "/"),
        ("", "/"),
    ];
    for (next, expected) in cases {
        let body = verify_form(&code, Some(next));
        let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
        assert_eq!(res.status(), StatusCode::SEE_OTHER, "{next:?}");
        assert_eq!(
            header_value(&res, header::LOCATION),
            Some(*expected),
            "{next:?}"
        );
    }
    // 缺省 next → `/`。
    let body = verify_form(&code, None);
    let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(header_value(&res, header::LOCATION), Some("/"));

    // 只解表单编码一次：`%2520` → `%20`，Location 保留不二次解码。
    let body = verify_form(&code, Some("/a%20b"));
    let res = post_form(&app, peer, Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(header_value(&res, header::LOCATION), Some("/a%20b"));
}

#[tokio::test]
async fn rate_limit_is_per_ip_and_does_not_extend_window() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let peer_a = Some(non_loopback());
    let peer_b = Some(other_non_loopback());
    let wrong = wrong_code(&code);

    for _ in 0..5 {
        let res = post_form(&app, peer_a, Some(FORM_TYPE), &verify_form(&wrong, None)).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
    let res = post_form(&app, peer_a, Some(FORM_TYPE), &verify_form(&code, None)).await;
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    let res = post_form(&app, peer_b, Some(FORM_TYPE), &verify_form(&code, None)).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
}

#[tokio::test]
async fn loopback_can_submit_and_receive_session_without_gate() {
    let dir = fixture();
    let (app, code) = enabled(dir.path());
    let body = verify_form(&code, Some("/deep/a.txt"));
    let res = post_form(&app, Some(loopback()), Some(FORM_TYPE), &body).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(header_value(&res, header::LOCATION), Some("/deep/a.txt"));
    let token = cookie_token(&res).expect("token");
    let cookie = format!("cb_verify={token}");
    // 回环始终放行；带有效 cookie 访问验证页时 303 到 next。
    let res = get_with(
        &app,
        "/__/verify?next=%2F",
        Some(loopback()),
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(header_value(&res, header::LOCATION), Some("/"));
}

struct LoggedChild {
    child: Child,
    lines: Arc<Mutex<Vec<String>>>,
}

impl LoggedChild {
    fn spawn(args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_chapbook"))
            .args(args)
            .env("NO_COLOR", "1")
            .env("RUST_LOG", "info")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn chapbook");
        let stdout = child.stdout.take().expect("stdout");
        let lines = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&lines);
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                sink.lock().unwrap().push(line);
            }
        });
        Self { child, lines }
    }

    fn text(&self) -> String {
        self.lines.lock().unwrap().join("\n")
    }

    fn wait_for(&self, predicate: impl Fn(&str) -> bool, timeout: Duration) -> Option<String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some(line) = self
                .lines
                .lock()
                .unwrap()
                .iter()
                .find(|line| predicate(line))
                .cloned()
            {
                return Some(line);
            }
            thread::sleep(Duration::from_millis(20));
        }
        None
    }

    fn finish(mut self) -> String {
        let _ = self.child.kill();
        let _ = self.child.wait();
        thread::sleep(Duration::from_millis(50));
        self.text()
    }
}

/// CLI 启动测试会先探测再绑定端口；同一测试进程内串行，避免探测与 bind 之间被
/// 并行测试抢占。
static CLI_PORT_LOCK: Mutex<()> = Mutex::new(());

fn free_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .expect("bind ephemeral")
        .local_addr()
        .unwrap()
        .port()
}

fn extract_code(line: &str) -> String {
    let rest = line.split("验证码：").nth(1).expect("code label");
    let digits: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ' ')
        .filter(|c| c.is_ascii_digit())
        .collect();
    assert_eq!(digits.len(), 8, "startup line code: {line}");
    assert!(
        rest.starts_with(&format!("{} {}", &digits[..4], &digits[4..])),
        "{line}"
    );
    digits
}

fn post_verify_raw(port: u16, body: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let request = format!(
        "POST /__/verify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let status = response
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    (status, response)
}

#[test]
fn cli_help_lists_verify_with_fixed_help_text() {
    let out = Command::new(env!("CARGO_BIN_EXE_chapbook"))
        .arg("--help")
        .output()
        .expect("run --help");
    assert!(out.status.success());
    let stdout = String::from_utf8(out.stdout).expect("utf-8 help");
    assert!(stdout.contains("--verify"), "{stdout}");
    assert!(
        stdout.contains("启用客户端验证（回环连接免验证）"),
        "{stdout}"
    );
    assert!(stdout.contains("-h, --host <HOST>"), "{stdout}");
}

#[test]
fn cli_startup_log_loopback_wording_prints_code_once() {
    let _port_guard = CLI_PORT_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = fixture();
    let port = free_port();
    let port_s = port.to_string();
    let root = dir.path().to_string_lossy().to_string();
    let child = LoggedChild::spawn(&["--host", "127.0.0.1", "--port", &port_s, "--verify", &root]);
    let line = child
        .wait_for(
            |line| line.contains("客户端验证已开启。验证码："),
            Duration::from_secs(10),
        )
        .unwrap_or_else(|| panic!("startup log not found: {}", child.text()));
    let code = extract_code(&line);
    assert!(
        line.contains(&format!(
            "客户端验证已开启。验证码：{} {}。当前仅限本机，无需输入验证码。",
            &code[..4],
            &code[4..]
        )),
        "{line}"
    );
    let logs = child.finish();
    assert_eq!(logs.matches("验证码：").count(), 1, "{logs}");
    assert_eq!(
        logs.matches(&format!("{} {}", &code[..4], &code[4..]))
            .count(),
        1,
        "{logs}"
    );
    assert!(
        !logs.contains(&code),
        "continuous code must not be logged: {logs}"
    );
}

#[test]
fn cli_startup_log_non_loopback_wording_prints_code_once() {
    let _port_guard = CLI_PORT_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = fixture();
    let port = free_port();
    let port_s = port.to_string();
    let root = dir.path().to_string_lossy().to_string();
    let child = LoggedChild::spawn(&["--host", "0.0.0.0", "--port", &port_s, "--verify", &root]);
    let line = child
        .wait_for(
            |line| line.contains("客户端验证已开启。验证码："),
            Duration::from_secs(10),
        )
        .unwrap_or_else(|| panic!("startup log not found: {}", child.text()));
    let code = extract_code(&line);
    assert!(
        line.contains(&format!(
            "客户端验证已开启。验证码：{} {}。回环连接免验证。连接未加密，请只在可信网络中使用。",
            &code[..4],
            &code[4..]
        )),
        "{line}"
    );
    let logs = child.finish();
    assert_eq!(logs.matches("验证码：").count(), 1, "{logs}");
    assert!(
        !logs.contains(&code),
        "continuous code must not be logged: {logs}"
    );
}

#[test]
fn cli_failure_and_rate_limit_logs_only_peer_ip_and_fixed_text() {
    let _port_guard = CLI_PORT_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = fixture();
    let port = free_port();
    let port_s = port.to_string();
    let root = dir.path().to_string_lossy().to_string();
    let child = LoggedChild::spawn(&["--host", "127.0.0.1", "--port", &port_s, "--verify", &root]);
    let line = child
        .wait_for(
            |line| line.contains("客户端验证已开启。验证码："),
            Duration::from_secs(10),
        )
        .unwrap_or_else(|| panic!("startup log not found: {}", child.text()));
    let code = extract_code(&line);
    let wrong = if code == "13572468" {
        "24681357"
    } else {
        "13572468"
    };
    for i in 0..5 {
        let (status, _) = post_verify_raw(port, &format!("code={wrong}&next=%2Fdeep%2Fa.txt"));
        assert_eq!(status, 401, "failure {i}");
    }
    let (status, response) = post_verify_raw(port, &format!("code={wrong}&next=%2Fdeep%2Fa.txt"));
    assert_eq!(status, 429, "{response}");
    assert!(
        child
            .wait_for(|line| line.contains("被限速"), Duration::from_secs(5))
            .is_some(),
        "rate limit log not found: {}",
        child.text()
    );
    let logs = child.finish();
    let failures: Vec<_> = logs
        .lines()
        .filter(|line| line.contains("验证失败"))
        .collect();
    let limited: Vec<_> = logs
        .lines()
        .filter(|line| line.contains("被限速"))
        .collect();
    assert_eq!(failures.len(), 5, "{logs}");
    assert_eq!(limited.len(), 1, "{logs}");
    for line in failures.iter().chain(limited.iter()) {
        assert!(line.contains("127.0.0.1"), "peer IP missing: {line}");
        assert!(!line.contains(wrong), "submitted code leaked: {line}");
        assert!(!line.contains(&code), "verification code leaked: {line}");
        assert!(!line.contains("/deep/a.txt"), "next path leaked: {line}");
    }
    assert_eq!(
        logs.matches(&format!("{} {}", &code[..4], &code[4..]))
            .count(),
        1
    );
    assert!(!logs.contains(wrong));
}
