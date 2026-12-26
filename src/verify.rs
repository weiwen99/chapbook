//! 可选客户端验证：验证码、会话与限速的内存状态。
//!
//! 所有状态仅在进程内存；验证码与会话 token 不写盘。方法显式接收 `now: Instant`
//! 以便单元测试注入时间，生产包装在路由层使用 `Instant::now()`。

use std::collections::HashMap;
use std::io;
use std::net::IpAddr;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// 会话有效期 24 小时（与 cookie `Max-Age=86400` 一致）。
pub const SESSION_TTL: Duration = Duration::from_secs(86_400);
/// 会话表上限；插入前先清理过期项，仍满则淘汰到期最早的一项。
pub const MAX_SESSIONS: usize = 64;
/// 失败计数窗口长度（秒）。
pub const RATE_WINDOW: Duration = Duration::from_secs(60);
/// 同一窗口内允许的失败次数；达到后下一次提交返回 429。
pub const MAX_FAILURES: u8 = 5;

pub struct VerifyState {
    code: String,
    sessions: Mutex<HashMap<String, Instant>>,
    failures: Mutex<HashMap<Option<IpAddr>, FailureWindow>>,
}

#[derive(Clone, Copy)]
struct FailureWindow {
    window_start: Instant,
    failures: u8,
}

/// 限速判定结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RateCheck {
    Allowed,
    Limited { retry_after: u64 },
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl VerifyState {
    /// 生成一次启动验证码并建立空会话表/限速表。随机源失败返回 `Err`，不降级。
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            code: generate_code()?,
            sessions: Mutex::new(HashMap::new()),
            failures: Mutex::new(HashMap::new()),
        })
    }

    /// 8 位连续数字（保留前导零）。
    pub fn code(&self) -> &str {
        &self.code
    }

    /// 归一化并做常量时间比较；格式不合法直接判失败。
    pub fn verify_code(&self, input: &str) -> bool {
        match normalize_code(input) {
            Some(normalized) => constant_time_eq(normalized.as_bytes(), self.code.as_bytes()),
            None => false,
        }
    }

    /// 请求携带的 `cb_verify` 值是否为有效会话；过期项顺手移除。
    pub fn session_valid(&self, token: &str, now: Instant) -> bool {
        let mut sessions = lock(&self.sessions);
        match sessions.get(token).copied() {
            Some(expiry) if now < expiry => true,
            Some(_) => {
                sessions.remove(token);
                false
            }
            None => false,
        }
    }

    /// 成功验证后的状态更新：若请求携带的旧 token 有效则移除、清该 IP 失败计数、
    /// 插入新会话（先清除过期项；仍 >= 64 时淘汰到期最早的一项）。
    pub fn complete_success(
        &self,
        old_token: Option<&str>,
        bucket: Option<IpAddr>,
        new_token: &str,
        now: Instant,
    ) {
        // 顺序按设计：移除旧有效 token → 清该 IP 失败计数 → 插入新会话。
        {
            let mut sessions = lock(&self.sessions);
            if let Some(old) = old_token
                && sessions.get(old).is_some_and(|&expiry| now < expiry)
            {
                sessions.remove(old);
            }
        }
        lock(&self.failures).remove(&bucket);
        let mut sessions = lock(&self.sessions);
        sessions.retain(|_, expiry| *expiry > now);
        if sessions.len() >= MAX_SESSIONS
            && let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, expiry)| **expiry)
                .map(|(token, _)| token.clone())
        {
            sessions.remove(&oldest);
        }
        sessions.insert(new_token.to_owned(), now + SESSION_TTL);
    }

    /// 限速检查：顺手清除所有已过期窗口；命中返回 `Limited { retry_after }`。
    pub fn check_rate(&self, bucket: Option<IpAddr>, now: Instant) -> RateCheck {
        let mut failures = lock(&self.failures);
        failures.retain(|_, window| now < window.window_start + RATE_WINDOW);
        match failures.get(&bucket) {
            Some(window) if window.failures >= MAX_FAILURES => RateCheck::Limited {
                retry_after: retry_after_secs(window.window_start, now),
            },
            _ => RateCheck::Allowed,
        }
    }

    /// 记一次失败：无窗口或窗口已过期则新建 `{ now, 1 }`，否则 `failures += 1`。
    pub fn record_failure(&self, bucket: Option<IpAddr>, now: Instant) {
        let mut failures = lock(&self.failures);
        match failures.get_mut(&bucket) {
            Some(window) if now < window.window_start + RATE_WINDOW => {
                window.failures = window.failures.saturating_add(1);
            }
            _ => {
                failures.insert(
                    bucket,
                    FailureWindow {
                        window_start: now,
                        failures: 1,
                    },
                );
            }
        }
    }
}

/// `Retry-After` 秒数：窗口结束时间减 `now` 向上取整，最小 1。
fn retry_after_secs(window_start: Instant, now: Instant) -> u64 {
    let remaining = (window_start + RATE_WINDOW).saturating_duration_since(now);
    let secs = remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0);
    secs.max(1)
}

/// 8 位数字验证码：从 `getrandom` 读 u32，拒绝 >= 4_000_000_000 的样本
/// （4e9 是 1e8 的整数倍），取 `value % 100_000_000`，补足前导零。
fn generate_code() -> io::Result<String> {
    loop {
        let mut bytes = [0u8; 4];
        getrandom::fill(&mut bytes).map_err(io::Error::other)?;
        let value = u32::from_le_bytes(bytes);
        if value < 4_000_000_000 {
            return Ok(format_code(value % 100_000_000));
        }
    }
}

fn format_code(value: u32) -> String {
    format!("{value:08}")
}

/// 删除 ASCII 空白与 `-` 后要求恰为 8 个 ASCII 数字；其余字符（含全角数字、
/// 下划线、其它 Unicode 空白）一律判格式失败。
pub fn normalize_code(input: &str) -> Option<String> {
    let mut out = String::with_capacity(8);
    for ch in input.chars() {
        match ch {
            ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c' | '-' => {}
            '0'..='9' => {
                if out.len() == 8 {
                    return None;
                }
                out.push(ch);
            }
            _ => return None,
        }
    }
    (out.len() == 8).then_some(out)
}

/// 常量时间比较；长度不符先判失败，任意输入不提前返回。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 会话 token：16 字节系统随机数的 32 位小写 hex（与既有 native token 同写法）。
pub fn generate_session_token() -> io::Result<String> {
    crate::routes::random_hex_token()
}

/// `next` 清洗：只接受本站相对路径（可见 ASCII、单个前导 `/`、不含 `\` 与 `#`、
/// 路径部分不以 `/__/verify` 开头、1–2048 字节）；不合法或空一律回退 `/`。
pub fn sanitize_next(raw: &str) -> String {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 2048 {
        return "/".to_owned();
    }
    if !bytes.iter().all(|b| (0x21..=0x7e).contains(b)) {
        return "/".to_owned();
    }
    if bytes[0] != b'/' || (bytes.len() > 1 && bytes[1] == b'/') {
        return "/".to_owned();
    }
    if bytes.contains(&b'\\') || bytes.contains(&b'#') {
        return "/".to_owned();
    }
    let path = match bytes.iter().position(|&b| b == b'?') {
        Some(at) => &raw[..at],
        None => raw,
    };
    if path.starts_with("/__/verify") {
        return "/".to_owned();
    }
    raw.to_owned()
}

/// 把等待秒数写入 `Location` 的 `next` 查询值：保留 `A-Z a-z 0-9 - . _ ~ /`，
/// 其余每字节编码为 `%HH`（大写十六进制，空格 `%20`，不用 `+`）。
pub fn encode_next_query(next: &str) -> String {
    use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
    const SET: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'.')
        .remove(b'_')
        .remove(b'~')
        .remove(b'/');
    utf8_percent_encode(next, SET).to_string()
}

/// 严格解析 `application/x-www-form-urlencoded` 表单体：`+` 为空格，`%HH`
/// 解码一次，未转义字节保留；畸形 `%` 或解码后非 UTF-8 返回 `None`。
pub fn parse_form(body: &[u8]) -> Option<Vec<(String, String)>> {
    let mut fields = Vec::new();
    if body.is_empty() {
        return Some(fields);
    }
    for pair in body.split(|&b| b == b'&') {
        if pair.is_empty() {
            continue;
        }
        let (name_raw, value_raw) = match pair.iter().position(|&b| b == b'=') {
            Some(at) => (&pair[..at], &pair[at + 1..]),
            None => (pair, &[][..]),
        };
        let name = decode_component(name_raw)?;
        let value = decode_component(value_raw)?;
        fields.push((name, value));
    }
    Some(fields)
}

fn decode_component(raw: &[u8]) -> Option<String> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        match raw[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= raw.len() {
                    return None;
                }
                let hi = hex_val(raw[i + 1])?;
                let lo = hex_val(raw[i + 2])?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn code_generation_is_eight_digits_with_leading_zeros() {
        assert_eq!(format_code(0), "00000000");
        assert_eq!(format_code(42), "00000042");
        assert_eq!(format_code(12_345_678), "12345678");
        assert_eq!(format_code(99_999_999), "99999999");
        for _ in 0..64 {
            let state = VerifyState::new().expect("verify state");
            assert_eq!(state.code().len(), 8);
            assert!(state.code().bytes().all(|b| b.is_ascii_digit()));
        }
    }

    #[test]
    fn normalize_accepts_spaces_hyphens_and_ascii_whitespace() {
        for input in [
            "02461357",
            "0246 1357",
            "0246-1357",
            " 0 2 4 6\t1\n3\r5\x0b7\x0c ",
            "0246 - 1357",
        ] {
            assert_eq!(
                normalize_code(input).as_deref(),
                Some("02461357"),
                "{input:?}"
            );
        }
        for input in [
            "",
            "0246135",
            "024613579",
            "０２４６１３５７",
            "0246_1357",
            "0246.1357",
            "abcdefgh",
            "0246\u{00a0}1357",
            "0246\t13 57x",
        ] {
            assert_eq!(normalize_code(input), None, "{input:?}");
        }
    }

    #[test]
    fn constant_time_compare_matches_only_equal_bytes() {
        assert!(constant_time_eq(b"02461357", b"02461357"));
        assert!(!constant_time_eq(b"02461357", b"02461358"));
        assert!(!constant_time_eq(b"02461357", b"0246"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn verify_code_uses_normalized_constant_time_compare() {
        let state = VerifyState {
            code: "02461357".to_owned(),
            sessions: Mutex::new(HashMap::new()),
            failures: Mutex::new(HashMap::new()),
        };
        assert!(state.verify_code("0246 1357"));
        assert!(state.verify_code("0246-1357"));
        assert!(state.verify_code("02461357"));
        assert!(!state.verify_code("02461358"));
        assert!(!state.verify_code(""));
        assert!(!state.verify_code("2461357"));
    }

    #[test]
    fn sanitize_next_table() {
        for input in [
            "/",
            "/a?b=c",
            "/%E4%B8%AD%E6%96%87",
            "/a%20b",
            "/deep/a?x=1&y=2",
        ] {
            assert_eq!(sanitize_next(input), input, "{input:?}");
        }
        let too_long = format!("/{}", "a".repeat(2048));
        assert_eq!(sanitize_next(&too_long), "/");
        let max_len = format!("/{}", "a".repeat(2047));
        assert_eq!(max_len.len(), 2048);
        assert_eq!(sanitize_next(&max_len), max_len);

        for input in [
            "",
            "//evil",
            "http://example.com/a",
            "/中文",
            "/a\\b",
            "/a#b",
            "/a b",
            "/a\x01b",
            "/__/verify",
            "/__/verify/",
            "/__/verify/x",
            "/__/verifyfoo",
            "/__/verify?next=/",
            "relative",
            " /a",
        ] {
            assert_eq!(sanitize_next(input), "/", "{input:?}");
        }
    }

    #[test]
    fn encode_next_query_preserves_rfc3986_unreserved_and_slash() {
        assert_eq!(encode_next_query("/"), "/");
        assert_eq!(
            encode_next_query("/docs/a?x=1&y=2"),
            "/docs/a%3Fx%3D1%26y%3D2"
        );
        assert_eq!(encode_next_query("/a b"), "/a%20b");
        assert_eq!(encode_next_query("/~._-"), "/~._-");
        assert_eq!(encode_next_query("/中文"), "/%E4%B8%AD%E6%96%87");
    }

    #[test]
    fn parse_form_strict_urlencoded() {
        assert_eq!(parse_form(b""), Some(vec![]));
        assert_eq!(
            parse_form(b"code=0246+1357&next=%2Fa%3Fx%3D1&extra=1"),
            Some(vec![
                ("code".to_owned(), "0246 1357".to_owned()),
                ("next".to_owned(), "/a?x=1".to_owned()),
                ("extra".to_owned(), "1".to_owned()),
            ])
        );
        assert_eq!(
            parse_form(b"flag&a=1&a=2"),
            Some(vec![
                ("flag".to_owned(), String::new()),
                ("a".to_owned(), "1".to_owned()),
                ("a".to_owned(), "2".to_owned()),
            ])
        );
        assert_eq!(parse_form(b"code=%"), None);
        assert_eq!(parse_form(b"code=%2"), None);
        assert_eq!(parse_form(b"code=%GG"), None);
        assert_eq!(parse_form(b"code=%FF"), None);
    }

    #[test]
    fn session_ttl_24h_and_expired_entry_removed_on_lookup() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        state.complete_success(None, None, "token", t0);
        assert!(state.session_valid("token", t0));
        assert!(state.session_valid("token", t0 + Duration::from_secs(86_399)));
        assert!(!state.session_valid("token", t0 + SESSION_TTL));
        assert!(!lock(&state.sessions).contains_key("token"));
        assert!(!state.session_valid("missing", t0));
    }

    #[test]
    fn session_capacity_64_evicts_earliest_expiry() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        for i in 0..64u64 {
            state.complete_success(None, None, &format!("t{i}"), t0 + Duration::from_secs(i));
        }
        assert_eq!(lock(&state.sessions).len(), 64);
        state.complete_success(None, None, "t64", t0 + Duration::from_secs(64));
        assert_eq!(lock(&state.sessions).len(), 64);
        assert!(!state.session_valid("t0", t0 + Duration::from_secs(65)));
        assert!(state.session_valid("t1", t0 + Duration::from_secs(65)));
        assert!(state.session_valid("t64", t0 + Duration::from_secs(65)));
    }

    #[test]
    fn session_insertion_purges_expired_before_evicting() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        for i in 0..64u64 {
            state.complete_success(None, None, &format!("t{i}"), t0 + Duration::from_secs(i));
        }
        // 全部过期后再插入：先清除过期，不淘汰任何有效项（此处旧项全过期）。
        let later = t0 + SESSION_TTL + Duration::from_secs(100);
        state.complete_success(None, None, "fresh", later);
        assert_eq!(lock(&state.sessions).len(), 1);
        assert!(state.session_valid("fresh", later));
    }

    #[test]
    fn success_removes_valid_old_token_and_clears_failures() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        let ip = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 24)));
        state.complete_success(None, None, "old", t0);
        for _ in 0..MAX_FAILURES {
            state.record_failure(ip, t0);
        }
        assert!(matches!(
            state.check_rate(ip, t0),
            RateCheck::Limited { .. }
        ));

        state.complete_success(Some("old"), ip, "new", t0 + Duration::from_secs(1));
        assert!(!state.session_valid("old", t0 + Duration::from_secs(1)));
        assert!(state.session_valid("new", t0 + Duration::from_secs(1)));
        assert_eq!(
            state.check_rate(ip, t0 + Duration::from_secs(1)),
            RateCheck::Allowed
        );
        assert_eq!(lock(&state.sessions).len(), 1);
    }

    #[test]
    fn success_keeps_other_sessions() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        state.complete_success(None, None, "other", t0);
        state.complete_success(None, None, "mine", t0);
        state.complete_success(Some("mine"), None, "next", t0);
        assert!(state.session_valid("other", t0));
        assert!(!state.session_valid("mine", t0));
        assert!(state.session_valid("next", t0));
    }

    #[test]
    fn rate_limit_five_failures_then_429_without_extending_window() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        let ip = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 24)));
        for i in 0..5 {
            assert_eq!(state.check_rate(ip, t0), RateCheck::Allowed, "failure {i}");
            state.record_failure(ip, t0);
        }
        assert_eq!(
            state.check_rate(ip, t0),
            RateCheck::Limited { retry_after: 60 }
        );
        assert_eq!(
            state.check_rate(ip, t0 + Duration::from_secs(30)),
            RateCheck::Limited { retry_after: 30 }
        );
        assert_eq!(
            state.check_rate(ip, t0 + Duration::from_millis(59_500)),
            RateCheck::Limited { retry_after: 1 }
        );
        // 到期后新窗口允许再次尝试，且窗口不被前面的 429 延长。
        let end = t0 + RATE_WINDOW;
        assert_eq!(state.check_rate(ip, end), RateCheck::Allowed);
        state.record_failure(ip, end);
        assert_eq!(state.check_rate(ip, end), RateCheck::Allowed);
        for _ in 0..4 {
            state.record_failure(ip, end);
        }
        assert_eq!(
            state.check_rate(ip, end),
            RateCheck::Limited { retry_after: 60 }
        );
    }

    #[test]
    fn rate_limit_is_per_ip_and_cleared_on_success() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        let ip_a = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 24)));
        let ip_b = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 25)));
        for _ in 0..5 {
            state.record_failure(ip_a, t0);
        }
        assert!(matches!(
            state.check_rate(ip_a, t0),
            RateCheck::Limited { .. }
        ));
        assert_eq!(state.check_rate(ip_b, t0), RateCheck::Allowed);
        assert_eq!(state.check_rate(None, t0), RateCheck::Allowed);
        state.complete_success(None, ip_a, "token", t0);
        assert_eq!(state.check_rate(ip_a, t0), RateCheck::Allowed);
    }

    #[test]
    fn check_rate_prunes_expired_buckets() {
        let state = VerifyState::new().unwrap();
        let t0 = Instant::now();
        let ip_a = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 24)));
        state.record_failure(ip_a, t0);
        assert_eq!(lock(&state.failures).len(), 1);
        state.check_rate(None, t0 + RATE_WINDOW);
        assert!(lock(&state.failures).is_empty());
    }

    #[test]
    fn session_token_is_32_lowercase_hex_and_varies() {
        let a = generate_session_token().unwrap();
        let b = generate_session_token().unwrap();
        assert_eq!(a.len(), 32);
        assert!(
            a.bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        );
        assert_ne!(a, b);
    }
}
