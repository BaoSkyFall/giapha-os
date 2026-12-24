//! Request pipeline shared by every route, in the order the NestJS app ran it:
//! body parsing (errors answer before auth) -> access-token guard -> role guard -> route-local
//! guard -> handler -> AI reload notification.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, RawPathParams, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use sqlx::PgPool;

use crate::config::Config;
use crate::error::{ApiError, ApiResult};
use crate::util;

pub const UNAUTHENTICATED_MESSAGE: &str = "Ban chua dang nhap.";
pub const ACCESS_COOKIE: &str = "gp_at";
pub const REFRESH_COOKIE: &str = "gp_rt";

pub struct Inner {
    pub db: PgPool,
    pub cfg: Config,
    pub http: reqwest::Client,
    pub audit: crate::login_audit::LoginAudit,
    pub reload: crate::reload::ReloadNotifier,
    pub trust: TrustProxy,
}

#[derive(Clone)]
pub struct AppState(pub Arc<Inner>);

impl std::ops::Deref for AppState {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}

pub const ADMIN: &str = "admin";
pub const EDITOR: &str = "editor";
pub const MEMBER: &str = "member";
pub const SIGNED_IN: &[&str] = &[MEMBER, EDITOR, ADMIN];
pub const EDITORS: &[&str] = &[EDITOR, ADMIN];
pub const ADMINS: &[&str] = &[ADMIN];

/// Who may call a route.
#[derive(Clone, Copy)]
pub enum Policy {
    /// No session required; a valid access token is still attached (claims only, no DB check).
    Public,
    /// Any live session.
    Authed,
    /// A live session whose profile role is listed.
    Roles(&'static [&'static str]),
    /// `X-AI-Service-Key` must equal `AI_SNAPSHOT_SERVICE_KEY`.
    AiKey,
    /// `Authorization: Bearer <chat grant>` only.
    ChatGrant,
}

#[derive(Clone, Debug)]
pub struct AuthUser {
    pub id: String,
    pub role: String,
    /// refresh-token family id of the session
    pub sid: String,
    /// profile complete
    pub pc: Value,
}

pub struct Rq {
    pub st: AppState,
    pub user: Option<AuthUser>,
    pub params: HashMap<String, String>,
    pub query: Vec<(String, String)>,
    /// Parsed JSON / urlencoded body; `None` when the request carried none.
    pub body: Option<Value>,
    pub headers: HeaderMap,
    pub cookies: HashMap<String, String>,
    pub ip: String,
    pub grant: Option<crate::tokens::GrantClaims>,
    /// Unread request body (multipart uploads).
    pub raw: std::sync::Mutex<Option<Body>>,
}

impl Rq {
    /// The signed-in user; guarded routes always have one.
    pub fn user(&self) -> &AuthUser {
        self.user.as_ref().expect("route policy guarantees an authenticated user")
    }

    pub fn param(&self, name: &str) -> &str {
        self.params.get(name).map(String::as_str).unwrap_or("")
    }

    pub fn q(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }

    pub fn cookie(&self, name: &str) -> Option<&str> {
        self.cookies.get(name).map(String::as_str).filter(|v| !v.is_empty())
    }

    /// `body ?? {}`
    pub fn body_or_empty(&self) -> Value {
        self.body.clone().unwrap_or_else(|| json!({}))
    }
}

pub enum ReplyBody {
    Json(Value),
    Raw { bytes: Bytes, content_type: String },
    Empty,
}

pub struct Reply {
    pub status: u16,
    pub body: ReplyBody,
    pub headers: Vec<(HeaderName, String)>,
    pub cookies: Vec<String>,
}

impl Reply {
    pub fn ok(v: Value) -> Reply {
        Reply { status: 200, body: ReplyBody::Json(v), headers: vec![], cookies: vec![] }
    }

    pub fn created(v: Value) -> Reply {
        Reply { status: 201, body: ReplyBody::Json(v), headers: vec![], cookies: vec![] }
    }

    /// A handler that returned `undefined`: the status with an empty body.
    pub fn empty(status: u16) -> Reply {
        Reply { status, body: ReplyBody::Empty, headers: vec![], cookies: vec![] }
    }

    pub fn raw(bytes: impl Into<Bytes>, content_type: &str) -> Reply {
        Reply { status: 200, body: ReplyBody::Raw { bytes: bytes.into(), content_type: content_type.to_string() }, headers: vec![], cookies: vec![] }
    }

    pub fn header(mut self, name: HeaderName, value: impl Into<String>) -> Reply {
        self.headers.push((name, value.into()));
        self
    }

    pub fn cookies(mut self, cookies: Vec<String>) -> Reply {
        self.cookies = cookies;
        self
    }
}

impl IntoResponse for Reply {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::OK);
        let mut res = match self.body {
            ReplyBody::Json(v) => {
                let mut r = (status, json_body(&v)).into_response();
                r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
                r
            }
            ReplyBody::Raw { bytes, content_type } => {
                let mut r = (status, bytes).into_response();
                if let Ok(v) = HeaderValue::from_str(&content_type) {
                    r.headers_mut().insert(header::CONTENT_TYPE, v);
                }
                r
            }
            ReplyBody::Empty => {
                let mut r = status.into_response();
                r.headers_mut().remove(header::CONTENT_TYPE);
                r
            }
        };
        for (name, value) in self.headers {
            if let Ok(v) = HeaderValue::from_str(&value) {
                res.headers_mut().insert(name, v);
            }
        }
        for c in self.cookies {
            if let Ok(v) = HeaderValue::from_str(&c) {
                res.headers_mut().append(header::SET_COOKIE, v);
            }
        }
        res
    }
}

/// `JSON.stringify`: compact, key order preserved, integral doubles printed without a fraction.
pub fn json_body(v: &Value) -> String {
    let mut out = String::new();
    write_json(v, &mut out);
    out
}

fn write_json(v: &Value, out: &mut String) {
    match v {
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.fract() == 0.0 && f.abs() < 1e21 {
                out.push_str(&format!("{f:.0}"));
            } else {
                out.push_str(&n.to_string());
            }
        }
        Value::Array(a) => {
            out.push('[');
            for (i, item) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(item, out);
            }
            out.push(']');
        }
        Value::Object(o) => {
            out.push('{');
            for (i, (k, item)) in o.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&util::json_string(&Value::String(k.clone())));
                out.push(':');
                write_json(item, out);
            }
            out.push('}');
        }
        other => out.push_str(&util::json_string(other)),
    }
}

// ---------------------------------------------------------------- cookies

fn cookie_base(secure: bool) -> &'static str {
    if secure { "; HttpOnly; Secure; SameSite=Lax" } else { "; HttpOnly; SameSite=Lax" }
}

fn http_date(t: chrono::DateTime<chrono::Utc>) -> String {
    t.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

/// `res.cookie(name, value, { httpOnly, secure, sameSite: 'lax', path: '/', maxAge })`
pub fn set_cookie(name: &str, value: &str, max_age_seconds: i64, secure: bool) -> String {
    let encoded: String = percent_encoding::utf8_percent_encode(value, URI_COMPONENT).to_string();
    let expires = chrono::Utc::now() + chrono::Duration::seconds(max_age_seconds);
    format!("{name}={encoded}; Max-Age={max_age_seconds}; Path=/; Expires={}{}", http_date(expires), cookie_base(secure))
}

/// `encodeURIComponent` leaves `A-Z a-z 0-9 - _ . ! ~ * ' ( )` unescaped.
const URI_COMPONENT: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~').remove(b'*').remove(b'\'').remove(b'(').remove(b')');

pub fn auth_cookies(access: &str, refresh: &str, cfg: &Config) -> Vec<String> {
    vec![
        set_cookie(ACCESS_COOKIE, access, cfg.jwt_access_ttl_seconds, cfg.cookie_secure),
        set_cookie(REFRESH_COOKIE, refresh, cfg.refresh_ttl_days * 24 * 60 * 60, cfg.cookie_secure),
    ]
}

pub fn clear_auth_cookies(secure: bool) -> Vec<String> {
    [ACCESS_COOKIE, REFRESH_COOKIE].iter().map(|n| format!("{n}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT{}", cookie_base(secure))).collect()
}

/// cookie-parser: first occurrence wins, values are URI-decoded, `j:` JSON cookies are not strings.
fn parse_cookies(headers: &HeaderMap) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Some(raw) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else { return out };
    for pair in raw.split(';') {
        let Some((k, v)) = pair.split_once('=') else { continue };
        let (k, mut v) = (k.trim(), v.trim());
        if k.is_empty() || out.contains_key(k) {
            continue;
        }
        if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
            v = &v[1..v.len() - 1];
        }
        let decoded = if v.contains('%') {
            percent_encoding::percent_decode_str(v).decode_utf8().map(|c| c.into_owned()).unwrap_or_else(|_| v.to_string())
        } else {
            v.to_string()
        };
        if let Some(j) = decoded.strip_prefix("j:")
            && serde_json::from_str::<Value>(j).is_ok()
        {
            continue;
        }
        out.insert(k.to_string(), decoded);
    }
    out
}

/// `Authorization: Bearer <token>` (case-insensitive scheme, at least one whitespace).
pub fn bearer(headers: &HeaderMap) -> Option<String> {
    let h = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    if h.len() < 7 || !h[..6].eq_ignore_ascii_case("bearer") {
        return None;
    }
    let rest = &h[6..];
    let trimmed = rest.trim_start_matches(util::JS_WHITESPACE);
    if trimmed.len() == rest.len() {
        return None;
    }
    Some(util::js_trim(trimmed).to_string())
}

/// Bearer header first (an empty Bearer token does not fall back to the cookie), then `gp_at`.
fn read_access_token(headers: &HeaderMap, cookies: &HashMap<String, String>) -> Option<String> {
    if let Some(t) = bearer(headers) {
        return Some(t).filter(|t| !t.is_empty());
    }
    cookies.get(ACCESS_COOKIE).filter(|v| !v.is_empty()).cloned()
}

// ---------------------------------------------------------------- client ip

/// Express `trust proxy` compiled from a comma separated list of names / addresses / CIDRs.
#[derive(Clone, Debug, Default)]
pub struct TrustProxy(Vec<(IpAddr, u8)>);

impl TrustProxy {
    pub fn parse(spec: &str) -> Result<TrustProxy, String> {
        let mut nets = vec![];
        for item in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let named: &[&str] = match item {
                "loopback" => &["127.0.0.1/8", "::1/128"],
                "linklocal" => &["169.254.0.0/16", "fe80::/10"],
                "uniquelocal" => &["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
                other => {
                    nets.push(parse_cidr(other).ok_or_else(|| format!("invalid IP address: {other}"))?);
                    continue;
                }
            };
            nets.extend(named.iter().filter_map(|n| parse_cidr(n)));
        }
        Ok(TrustProxy(nets))
    }

    fn trusts(&self, addr: IpAddr) -> bool {
        let addr = addr.to_canonical();
        self.0.iter().any(|(net, bits)| match (net, addr) {
            (IpAddr::V4(n), IpAddr::V4(a)) => prefix_eq(&n.octets(), &a.octets(), *bits),
            (IpAddr::V6(n), IpAddr::V6(a)) => prefix_eq(&n.octets(), &a.octets(), *bits),
            _ => false,
        })
    }

    /// `req.ip`: the first address (socket, then X-Forwarded-For right to left) that is not a
    /// trusted proxy; the left-most one when all are trusted.
    fn request_ip(&self, remote: IpAddr, headers: &HeaderMap) -> String {
        let remote = remote.to_canonical();
        let forwarded: Vec<&str> = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if forwarded.is_empty() || !self.trusts(remote) {
            return remote.to_string();
        }
        for (i, candidate) in forwarded.iter().rev().enumerate() {
            let last = i == forwarded.len() - 1;
            let trusted = candidate.parse::<IpAddr>().map(|a| self.trusts(a)).unwrap_or(false);
            if last || !trusted {
                return candidate.to_string();
            }
        }
        remote.to_string()
    }
}

fn parse_cidr(s: &str) -> Option<(IpAddr, u8)> {
    let (ip, bits) = match s.split_once('/') {
        Some((ip, bits)) => (ip.parse::<IpAddr>().ok()?, Some(bits.parse::<u8>().ok()?)),
        None => (s.parse::<IpAddr>().ok()?, None),
    };
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let bits = bits.unwrap_or(max);
    (bits <= max).then_some((ip, bits))
}

fn prefix_eq(a: &[u8], b: &[u8], bits: u8) -> bool {
    let (full, rem) = (bits as usize / 8, bits % 8);
    a[..full] == b[..full] && (rem == 0 || (a[full] >> (8 - rem)) == (b[full] >> (8 - rem)))
}

/// `::ffff:1.2.3.4` -> `1.2.3.4`
fn strip_v4_mapped(ip: &str) -> String {
    if ip.len() > 7 && ip[..7].eq_ignore_ascii_case("::ffff:") {
        let rest = &ip[7..];
        if rest.parse::<std::net::Ipv4Addr>().is_ok() {
            return rest.to_string();
        }
    }
    ip.to_string()
}

/// Client IP for rate limits and session records: `x-giapha-client-ip` only when
/// `x-giapha-edge-secret` equals `EDGE_SHARED_SECRET` (constant time), otherwise `req.ip`.
fn client_ip(st: &AppState, headers: &HeaderMap, remote: Option<IpAddr>) -> String {
    let first = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(util::js_trim).filter(|v| !v.is_empty());
    if let Some(secret) = st.cfg.edge_shared_secret.as_deref().filter(|s| !s.is_empty())
        && first("x-giapha-edge-secret").is_some_and(|given| util::timing_safe_eq(given.as_bytes(), secret.as_bytes()))
        && let Some(forwarded) = first("x-giapha-client-ip").and_then(|v| v.split(',').next()).map(util::js_trim).filter(|v| !v.is_empty())
    {
        return strip_v4_mapped(forwarded);
    }
    match remote {
        Some(remote) => strip_v4_mapped(&st.trust.request_ip(remote, headers)),
        None => "unknown".into(),
    }
}

// ---------------------------------------------------------------- body parsing

/// Parsed request body stored in the request extensions by [`body_middleware`].
#[derive(Clone)]
struct ParsedBody(Option<Value>);

/// The request target as received (before trailing-slash normalisation), for 404 messages.
#[derive(Clone)]
pub struct OriginalUri(pub Uri);

const DEFAULT_BODY_LIMIT: u64 = 100 * 1024;

/// JSON body limit by path prefix (Express `app.use(path, json({ limit }))`).
fn json_limit(cfg: &Config, path: &str) -> Option<u64> {
    let under = |prefix: &str| {
        path.len() >= prefix.len() && path[..prefix.len()].eq_ignore_ascii_case(prefix) && matches!(path.as_bytes().get(prefix.len()), None | Some(b'/'))
    };
    if under("/v1/ai/documents") {
        cfg.ai_documents_body_limit
    } else if under("/v1/data-transfer/import") {
        Some(50 * 1024 * 1024)
    } else if under("/v1/internal/chat-sessions") || under("/v1/chat-sessions") {
        Some(5 * 1024 * 1024)
    } else {
        Some(DEFAULT_BODY_LIMIT)
    }
}

fn media_type(headers: &HeaderMap) -> Option<(String, Option<String>)> {
    let raw = headers.get(header::CONTENT_TYPE)?.to_str().ok()?;
    let mut parts = raw.split(';');
    let mime = parts.next()?.trim().to_ascii_lowercase();
    let charset = parts.find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim().eq_ignore_ascii_case("charset").then(|| v.trim().trim_matches('"').to_ascii_lowercase())
    });
    Some((mime, charset))
}

/// Set by [`mark_body`] on requests that carry a body.
#[derive(Clone, Copy)]
struct HadBody;

/// Runs outside request decompression (which drops `Content-Length`) and records whether the
/// request declared a body, the test the Express body parsers applied.
pub async fn mark_body(mut req: Request, next: Next) -> Response {
    if has_body(req.headers()) {
        req.extensions_mut().insert(HadBody);
    }
    next.run(req).await
}

fn has_body(headers: &HeaderMap) -> bool {
    headers.contains_key(header::TRANSFER_ENCODING)
        || headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok()).is_some_and(|n| n > 0)
}

fn too_large() -> ApiError {
    ApiError::body(413, json!({ "statusCode": 413, "message": "request entity too large" }))
}

async fn read_limited(body: Body, limit: Option<u64>) -> Result<Bytes, ApiError> {
    let collected = match limit {
        Some(limit) => Limited::new(body, usize::try_from(limit).unwrap_or(usize::MAX)).collect().await,
        None => body.collect().await.map_err(Into::into),
    };
    match collected {
        Ok(c) => Ok(c.to_bytes()),
        Err(e) if e.downcast_ref::<LengthLimitError>().is_some() => Err(too_large()),
        Err(_) => Err(ApiError::nest(400, json!("request aborted"))),
    }
}

/// body-parser `json()` in strict mode: only objects and arrays; an empty body is `{}`.
fn parse_json(bytes: &[u8]) -> Result<Value, ApiError> {
    let bad = |m: String| ApiError::nest(400, Value::String(m));
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.is_empty() {
        return Ok(json!({}));
    }
    if !matches!(text.trim_start_matches([' ', '\t', '\n', '\r']).chars().next(), Some('{') | Some('[')) {
        return Err(bad(crate::json_error::strict_violation(text)));
    }
    serde_json::from_str(text).map_err(|e| bad(crate::json_error::syntax_error(text).unwrap_or_else(|| e.to_string())))
}

/// body-parser `urlencoded()`: flat keys, repeated keys become arrays.
fn parse_urlencoded(bytes: &[u8]) -> Value {
    let mut out = Map::new();
    for (k, v) in form_urlencoded::parse(bytes) {
        let v = Value::String(v.into_owned());
        match out.get_mut(k.as_ref()) {
            Some(Value::Array(a)) => a.push(v),
            Some(existing) => *existing = Value::Array(vec![existing.take(), v]),
            None => {
                out.insert(k.into_owned(), v);
            }
        }
    }
    Value::Object(out)
}

fn weak_etag(body: &[u8]) -> String {
    use base64::Engine;
    let hash = base64::engine::general_purpose::STANDARD.encode(Sha1::digest(body));
    format!("W/\"{:x}-{}\"", body.len(), &hash[..27])
}

/// Express `req.fresh` for the ETag validator only (no Last-Modified is ever sent).
fn is_fresh(req_headers: &HeaderMap, etag: &str) -> bool {
    let Some(inm) = req_headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) else { return false };
    if req_headers.get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()).is_some_and(|c| c.contains("no-cache")) {
        return false;
    }
    let weak = |s: &str| s.trim().trim_start_matches("W/").to_string();
    inm.trim() == "*" || inm.split(',').any(|candidate| weak(candidate) == weak(etag))
}

pub fn compressible(content_type: &str) -> bool {
    let mime = content_type.split(';').next().unwrap_or("").trim();
    mime.starts_with("text/") || mime.ends_with("json") || mime.ends_with("+xml") || mime == "application/xml"
}

/// Outermost application middleware: parses JSON / urlencoded bodies for every request (also
/// unknown routes, like the Express body parsers did), then adds the weak ETag, answers `304` for
/// a fresh GET/HEAD and sets `Vary: Accept-Encoding` on compressible responses.
pub async fn body_middleware(State(st): State<AppState>, mut req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let req_headers = req.headers().clone();

    if req.extensions().get::<HadBody>().is_some()
        && let Some((mime, charset)) = media_type(&req_headers)
    {
        let is_json = mime == "application/json";
        if is_json || mime == "application/x-www-form-urlencoded" {
            if let Some(cs) = charset.filter(|c| if is_json { !c.starts_with("utf-") } else { c != "utf-8" }) {
                let message = format!("unsupported charset \"{}\"", cs.to_ascii_uppercase());
                return finish(&method, &req_headers, ApiError::body(415, json!({ "statusCode": 415, "message": message })).into_response()).await;
            }
            let limit = if is_json { json_limit(&st.cfg, req.uri().path()) } else { Some(DEFAULT_BODY_LIMIT) };
            let declared = req_headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
            let body = std::mem::take(req.body_mut());
            let parsed = match (declared, limit) {
                (Some(n), Some(max)) if n > max => Err(too_large()),
                _ => read_limited(body, limit).await,
            }
            .and_then(|bytes| if is_json { parse_json(&bytes) } else { Ok(parse_urlencoded(&bytes)) });
            match parsed {
                Ok(v) => {
                    req.extensions_mut().insert(ParsedBody(Some(v)));
                }
                Err(e) => return finish(&method, &req_headers, e.into_response()).await,
            }
        }
    }
    let res = next.run(req).await;
    finish(&method, &req_headers, res).await
}

async fn finish(method: &Method, req_headers: &HeaderMap, res: Response) -> Response {
    let (mut parts, body) = res.into_parts();
    let bytes = match axum::body::to_bytes(body, usize::MAX).await {
        Ok(b) => b,
        Err(e) => return ApiError::internal(e).into_response(),
    };
    let content_type = parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if !parts.headers.contains_key(header::ETAG) && parts.status != StatusCode::NO_CONTENT {
        let etag = weak_etag(&bytes);
        if let Ok(v) = HeaderValue::from_str(&etag) {
            parts.headers.insert(header::ETAG, v);
        }
        if (method == Method::GET || method == Method::HEAD) && parts.status.is_success() && is_fresh(req_headers, &etag) {
            parts.status = StatusCode::NOT_MODIFIED;
            parts.headers.remove(header::CONTENT_TYPE);
            parts.headers.remove(header::CONTENT_LENGTH);
            return Response::from_parts(parts, Body::empty());
        }
    }
    // the compression middleware only touched responses that were actually sent with a body
    if compressible(&content_type) {
        parts.headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    Response::from_parts(parts, Body::from(bytes))
}

/// Unknown route or method: `{"message":"Cannot GET /v1/x","error":"Not Found","statusCode":404}`.
pub async fn not_found(req: Request) -> Response {
    let target = req.extensions().get::<OriginalUri>().map(|o| o.0.clone()).unwrap_or_else(|| req.uri().clone());
    let shown = target.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| target.path().to_string());
    ApiError::nest(404, Value::String(format!("Cannot {} {}", req.method(), shown))).into_response()
}

/// The router adds `Allow` to its method-not-allowed fallback; Express sent a plain 404.
pub async fn strip_allow(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    if res.status() == StatusCode::NOT_FOUND {
        res.headers_mut().remove(header::ALLOW);
    }
    res
}

// ---------------------------------------------------------------- guards + dispatch

fn unauthenticated() -> ApiError {
    ApiError::new(401, UNAUTHENTICATED_MESSAGE)
}

async fn authorize(st: &AppState, policy: Policy, rq: &mut Rq) -> Result<(), ApiError> {
    let claims = read_access_token(&rq.headers, &rq.cookies).and_then(|t| crate::tokens::verify_access(&st.cfg, &t));
    let roles: &[&str] = match policy {
        Policy::Public | Policy::AiKey | Policy::ChatGrant => {
            rq.user = claims.map(|c| AuthUser { id: c.sub, role: c.role, sid: c.sid, pc: c.pc });
            match policy {
                Policy::AiKey => {
                    let expected = st.cfg.ai_snapshot_service_key.as_deref().filter(|k| !k.is_empty());
                    let provided = rq.headers.get("x-ai-service-key").and_then(|v| v.to_str().ok());
                    match (expected, provided) {
                        (Some(e), Some(p)) if util::timing_safe_eq(p.as_bytes(), e.as_bytes()) => {}
                        _ => return Err(ApiError::nest_bare(401)),
                    }
                }
                Policy::ChatGrant => {
                    let grant = bearer(&rq.headers).filter(|t| !t.is_empty()).and_then(|t| crate::tokens::verify_grant(&st.cfg, &t));
                    rq.grant = Some(grant.ok_or_else(|| ApiError::new(401, "Invalid chat grant"))?);
                }
                _ => {}
            }
            return Ok(());
        }
        Policy::Authed => &[],
        Policy::Roles(roles) => roles,
    };
    let claims = claims.ok_or_else(unauthenticated)?;
    let cleared = || unauthenticated().with_cookies(clear_auth_cookies(st.cfg.cookie_secure));
    let profile = match crate::db::parse_uuid(&claims.sub) {
        Some(id) => crate::users::find_profile(&st.db, id).await?,
        None => None,
    };
    let Some(profile) = profile.filter(|p| p["is_active"] == json!(true)) else { return Err(cleared()) };
    if !crate::tokens::is_family_live(&st.db, &claims.sid).await? {
        return Err(cleared());
    }
    let user = AuthUser {
        id: profile["id"].as_str().unwrap_or_default().to_string(),
        role: profile["role"].as_str().unwrap_or_default().to_string(),
        sid: claims.sid,
        pc: Value::Bool(crate::users::profile_complete_claim(&profile)),
    };
    if !roles.is_empty() && !roles.contains(&user.role.as_str()) {
        return Err(ApiError::new(403, "Access denied."));
    }
    rq.user = Some(user);
    Ok(())
}

fn decode_query(uri: &Uri) -> Vec<(String, String)> {
    form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}

async fn run<F, Fut>(st: AppState, policy: Policy, reload: bool, params: RawPathParams, req: Request, f: F) -> Response
where
    F: Fn(Rq) -> Fut,
    Fut: Future<Output = ApiResult>,
{
    let (parts, body) = req.into_parts();
    let mut path_params = HashMap::new();
    for (k, v) in &params {
        match percent_encoding::percent_decode_str(v).decode_utf8() {
            Ok(decoded) => path_params.insert(k.to_string(), decoded.into_owned()),
            Err(_) => return ApiError::nest(400, json!(format!("Failed to decode param '{v}'"))).into_response(),
        };
    }
    let remote = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
    let mut rq = Rq {
        user: None,
        params: path_params,
        query: decode_query(&parts.uri),
        body: parts.extensions.get::<ParsedBody>().and_then(|b| b.0.clone()),
        cookies: parse_cookies(&parts.headers),
        ip: client_ip(&st, &parts.headers, remote),
        headers: parts.headers,
        grant: None,
        raw: std::sync::Mutex::new(Some(body)),
        st: st.clone(),
    };
    if let Err(e) = authorize(&st, policy, &mut rq).await {
        return e.into_response();
    }
    match f(rq).await {
        Ok(reply) => {
            if reload {
                st.reload.notify();
            }
            reply.into_response()
        }
        Err(e) => e.into_response(),
    }
}

type BoxFut = std::pin::Pin<Box<dyn Future<Output = Response> + Send>>;

/// Wraps a handler with its route policy.
pub fn h<F, Fut>(policy: Policy, f: F) -> impl Fn(State<AppState>, RawPathParams, Request) -> BoxFut + Clone + Send + Sync + 'static
where
    F: Fn(Rq) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = ApiResult> + Send + 'static,
{
    wrap(policy, false, f)
}

/// Like [`h`], and tells the AI service to reload after the handler succeeds.
pub fn hr<F, Fut>(policy: Policy, f: F) -> impl Fn(State<AppState>, RawPathParams, Request) -> BoxFut + Clone + Send + Sync + 'static
where
    F: Fn(Rq) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = ApiResult> + Send + 'static,
{
    wrap(policy, true, f)
}

fn wrap<F, Fut>(policy: Policy, reload: bool, f: F) -> impl Fn(State<AppState>, RawPathParams, Request) -> BoxFut + Clone + Send + Sync + 'static
where
    F: Fn(Rq) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = ApiResult> + Send + 'static,
{
    move |State(st): State<AppState>, params: RawPathParams, req: Request| {
        let f = f.clone();
        Box::pin(async move { run(st, policy, reload, params, req, f).await })
    }
}

/// Non-negative integer query param in [min, max]; absent -> `fallback`, anything else -> 400.
pub fn int_query(raw: Option<&str>, fallback: i64, min: i64, max: i64, name: &str) -> Result<i64, ApiError> {
    let Some(raw) = raw.filter(|r| !r.is_empty()) else { return Ok(fallback) };
    let n = if raw.bytes().all(|b| b.is_ascii_digit()) { raw.parse::<i64>().ok() } else { None };
    match n {
        Some(n) if n <= 9_007_199_254_740_991 && n >= min && n <= max => Ok(n),
        _ => Err(ApiError::bad_request(format!("Tham số {name} không hợp lệ."))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etag_matches_express() {
        assert_eq!(weak_etag(br#"{"status":"ok"}"#), "W/\"f-VaSQ4oDUiZblZNAEkkN+sX+q3Sg\"");
        assert_eq!(weak_etag(br#"{"ok":true}"#), "W/\"b-Ai2R8hgEarLmHKwesT1qcY913ys\"");
    }

    #[test]
    fn json_numbers_print_like_javascript() {
        assert_eq!(json_body(&json!({ "a": 1.0, "b": 1.5, "c": [2, 3.0], "d": "x\"y" })), r#"{"a":1,"b":1.5,"c":[2,3],"d":"x\"y"}"#);
    }

    #[test]
    fn cookie_strings_match_express() {
        assert_eq!(clear_auth_cookies(false)[0], "gp_at=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax");
        assert_eq!(clear_auth_cookies(true)[1], "gp_rt=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax");
        let c = set_cookie("gp_at", "a.b-c_d", 900, false);
        assert!(c.starts_with("gp_at=a.b-c_d; Max-Age=900; Path=/; Expires="));
        assert!(c.ends_with(" GMT; HttpOnly; SameSite=Lax"));
    }

    #[test]
    fn cookie_parsing_follows_cookie_parser() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("gp_at=one; gp_at=two; x=\"q\"; y=a%20b; z=j:{\"a\":1}"));
        let c = parse_cookies(&h);
        assert_eq!(c["gp_at"], "one");
        assert_eq!(c["x"], "q");
        assert_eq!(c["y"], "a b");
        assert!(!c.contains_key("z"));
    }

    #[test]
    fn bearer_header_rules() {
        let with = |v: &'static str| {
            let mut h = HeaderMap::new();
            h.insert(header::AUTHORIZATION, HeaderValue::from_static(v));
            h
        };
        assert_eq!(bearer(&with("Bearer abc")).as_deref(), Some("abc"));
        assert_eq!(bearer(&with("bearer   abc ")).as_deref(), Some("abc"));
        assert_eq!(bearer(&with("Bearer ")).as_deref(), Some(""));
        assert_eq!(bearer(&with("Bearerabc")), None);
        assert_eq!(bearer(&with("Basic abc")), None);
        // an empty Bearer token never falls back to the cookie
        let mut cookies = HashMap::new();
        cookies.insert(ACCESS_COOKIE.to_string(), "cookie-token".to_string());
        assert_eq!(read_access_token(&with("Bearer "), &cookies), None);
        assert_eq!(read_access_token(&HeaderMap::new(), &cookies).as_deref(), Some("cookie-token"));
    }

    #[test]
    fn trust_proxy_walks_forwarded_chain() {
        let trust = TrustProxy::parse("loopback, 172.16.0.0/12").unwrap();
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9, 172.18.0.1"));
        assert_eq!(trust.request_ip("127.0.0.1".parse().unwrap(), &h), "203.0.113.9");
        assert_eq!(trust.request_ip("::ffff:127.0.0.1".parse().unwrap(), &h), "203.0.113.9");
        // an untrusted socket address ignores the header
        assert_eq!(trust.request_ip("198.51.100.7".parse().unwrap(), &h), "198.51.100.7");
        assert!(TrustProxy::parse("not-an-ip").is_err());
    }

    #[tokio::test]
    async fn client_ip_is_edge_secret_gated() {
        let secret = "s".repeat(40);
        let st = crate::test_state(&[("EDGE_SHARED_SECRET", &secret)]);
        let remote: Option<IpAddr> = Some("172.18.0.1".parse().unwrap());
        let headers = |pairs: &[(&'static str, &str)]| {
            let mut h = HeaderMap::new();
            for (name, value) in pairs {
                h.insert(*name, HeaderValue::from_str(value).unwrap());
            }
            h
        };
        // trusted when the edge secret matches; only the first entry of a list
        let h = headers(&[("x-giapha-edge-secret", &secret), ("x-giapha-client-ip", "203.0.113.7")]);
        assert_eq!(client_ip(&st, &h, remote), "203.0.113.7");
        let h = headers(&[("x-giapha-edge-secret", &secret), ("x-giapha-client-ip", "203.0.113.7, 10.0.0.1")]);
        assert_eq!(client_ip(&st, &h, remote), "203.0.113.7");
        // wrong or missing secret: the remote address
        let h = headers(&[("x-giapha-edge-secret", &"x".repeat(40)), ("x-giapha-client-ip", "203.0.113.7")]);
        assert_eq!(client_ip(&st, &h, remote), "172.18.0.1");
        assert_eq!(client_ip(&st, &headers(&[("x-giapha-client-ip", "203.0.113.7")]), remote), "172.18.0.1");
        // no EDGE_SHARED_SECRET configured: the header is ignored
        let open = crate::test_state(&[]);
        let h = headers(&[("x-giapha-edge-secret", ""), ("x-giapha-client-ip", "203.0.113.7")]);
        assert_eq!(client_ip(&open, &h, remote), "172.18.0.1");
        // spoofed vendor headers are ignored (the socket address is not a trusted proxy by default)
        let h = headers(&[
            ("cf-connecting-ip", "198.51.100.1"),
            ("x-vercel-forwarded-for", "198.51.100.2"),
            ("fly-client-ip", "198.51.100.3"),
            ("x-real-ip", "198.51.100.4"),
            ("x-forwarded-for", "198.51.100.5"),
        ]);
        assert_eq!(client_ip(&st, &h, remote), "172.18.0.1");
        assert_eq!(client_ip(&st, &HeaderMap::new(), Some("::ffff:127.0.0.1".parse().unwrap())), "127.0.0.1");
        assert_eq!(client_ip(&st, &HeaderMap::new(), None), "unknown");
    }

    #[test]
    fn strict_json_bodies() {
        assert_eq!(parse_json(b"").unwrap(), json!({}));
        assert_eq!(parse_json(b" {\"a\":1}").unwrap(), json!({ "a": 1 }));
        let err = parse_json(b"\"str\"").unwrap_err();
        assert_eq!(err.body["message"], json!("Unexpected token '\"', \"\"str\"\" is not valid JSON"));
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn int_query_rules() {
        assert_eq!(int_query(None, 7, 1, 10, "x").unwrap(), 7);
        assert_eq!(int_query(Some(""), 7, 1, 10, "x").unwrap(), 7);
        assert_eq!(int_query(Some("3"), 7, 1, 10, "x").unwrap(), 3);
        assert!(int_query(Some("11"), 7, 1, 10, "x").is_err());
        assert!(int_query(Some("-1"), 7, 1, 10, "x").is_err());
        assert!(int_query(Some("1.5"), 7, 1, 10, "x").is_err());
    }
}
