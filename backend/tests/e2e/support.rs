//! Shared bootstrap for the e2e suites: the real server on an ephemeral port against
//! `DATABASE_URL_TEST` (fixtures from `giapha-backend seed-test`). Suites share that database, so
//! they run one at a time (`App` holds a process-wide lock) and clean up what they create.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use giapha_backend::config::Config;
use giapha_backend::http::{AppState, Inner, TrustProxy};
use giapha_backend::login_audit::{EventWriter, LoginAudit};
use giapha_backend::util::{b64url, hmac_sha256};
use giapha_backend::{db, tokens, users};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

pub const ADMIN: &str = "00000000-0000-4000-8000-000000000001";
pub const EDITOR: &str = "00000000-0000-4000-8000-000000000002";
pub const MEMBER: &str = "00000000-0000-4000-8000-000000000003";
pub const PRINCIPALS: [&str; 4] = ["anon", "member", "editor", "admin"];
pub const AI_KEY: &str = "e2e-ai-snapshot-service-key";
pub const OTP_SALT: &str = "giapha-test-otp-salt";

static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Process environment for the suites, prepared once: `.env` is loaded and the notification
/// channels the API reads at request time (Telegram, approval SMS) are switched off.
pub fn env(name: &str) -> Option<String> {
    static READY: std::sync::Once = std::sync::Once::new();
    READY.call_once(|| {
        let _ = dotenvy::dotenv();
        for (key, value) in
            [("TELEGRAM_BOT_TOKEN", ""), ("TELEGRAM_CHAT_ID", ""), ("APPROVAL_SMS_ENABLED", "false"), ("ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE", "")]
        {
            // SAFETY: runs once, before any suite starts its server; every suite reads the
            // environment through this function, which blocks until the block has finished.
            unsafe { std::env::set_var(key, value) };
        }
    });
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

pub fn test_database_url() -> Option<String> {
    if env("SKIP_DB_TESTS").as_deref() == Some("1") {
        return None;
    }
    env("DATABASE_URL_TEST")
}

pub struct Res {
    pub status: u16,
    pub headers: reqwest::header::HeaderMap,
    pub text: String,
    /// Parsed JSON body (`Null` when the body is not JSON).
    pub body: Value,
}

impl Res {
    pub async fn of(res: reqwest::Response) -> Res {
        let status = res.status().as_u16();
        let headers = res.headers().clone();
        let text = res.text().await.expect("response body");
        let body = serde_json::from_str(&text).unwrap_or(Value::Null);
        Res { status, headers, text, body }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }

    pub fn set_cookies(&self) -> Vec<String> {
        self.headers.get_all("set-cookie").iter().filter_map(|v| v.to_str().ok()).map(str::to_string).collect()
    }

    /// Value of a cookie set by this response.
    pub fn cookie(&self, name: &str) -> Option<String> {
        self.set_cookies().iter().find_map(|c| c.split(';').next()?.strip_prefix(&format!("{name}=")).map(str::to_string))
    }
}

pub struct App {
    pub base: String,
    pub st: AppState,
    pub db: PgPool,
    pub http: reqwest::Client,
    /// POSTs received by the fake AI service at `/admin/reload` (only with `boot_spy`).
    reloads: Arc<AtomicUsize>,
    sids: std::sync::Mutex<Vec<Uuid>>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    _serial: Option<tokio::sync::MutexGuard<'static, ()>>,
}

impl Drop for App {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
    }
}

impl App {
    /// `None` (suite skipped) when `DATABASE_URL_TEST` is not set or `SKIP_DB_TESTS=1`.
    pub async fn boot() -> Option<App> {
        App::boot_with(&[], false).await
    }

    /// Like `boot`, with a fake AI service counting the reload pushes (no debounce).
    pub async fn boot_spy() -> Option<App> {
        App::boot_with(&[], true).await
    }

    pub async fn boot_with(overrides: &[(&str, &str)], spy: bool) -> Option<App> {
        let Some(url) = test_database_url() else {
            eprintln!("skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)");
            return None;
        };
        let serial = LOCK.lock().await;
        let mut tasks = Vec::new();
        let reloads = Arc::new(AtomicUsize::new(0));
        let mut vars: HashMap<String, String> = [
            ("DATABASE_URL", url.as_str()),
            ("JWT_ACCESS_SECRET", "e2e-jwt-access-secret-0123456789abcdef0123"),
            ("CHAT_GRANT_SECRET", "e2e-chat-grant-secret-0123456789abcdef0123"),
            ("OTP_CODE_SALT", OTP_SALT),
            ("OTP_GATEWAY_MODE", "stub"),
            ("AI_RELOAD_ENABLED", "false"),
            ("AI_SNAPSHOT_SERVICE_KEY", AI_KEY),
            ("COOKIE_SECURE", "false"),
            ("MEDIA_DRIVER", "fake"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        if spy {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind fake AI service");
            let counter = reloads.clone();
            let ai = axum::Router::new().route(
                "/admin/reload",
                axum::routing::post(move || {
                    counter.fetch_add(1, Ordering::SeqCst);
                    async { "{}" }
                }),
            );
            vars.insert("AI_SERVICE_URL".into(), format!("http://{}", listener.local_addr().expect("addr")));
            vars.insert("AI_ADMIN_API_KEY".into(), "e2e-admin-key".into());
            vars.insert("AI_RELOAD_ENABLED".into(), "true".into());
            vars.insert("AI_RELOAD_DEBOUNCE_MS".into(), "0".into());
            tasks.push(tokio::spawn(async move {
                let _ = axum::serve(listener, ai).await;
            }));
        }
        for (k, v) in overrides {
            vars.insert(k.to_string(), v.to_string());
        }
        let st = giapha_backend::build_state(Config::from_map(&vars).expect("test config")).expect("state");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let served = st.clone();
        tasks.push(tokio::spawn(async move {
            let _ = giapha_backend::serve(listener, served, std::future::pending()).await;
        }));
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().expect("client");
        let app = App { base, db: st.db.clone(), st, http, reloads, sids: Default::default(), tasks, _serial: Some(serial) };
        if spy {
            // the startup push
            app.wait_reloads(1).await;
            app.reloads.store(0, Ordering::SeqCst);
        }
        Some(app)
    }

    /// A second server on the same database whose login-audit queue writes through `writer`.
    pub async fn sibling_with_audit_writer(&self, writer: Box<dyn EventWriter>) -> App {
        let st = AppState(Arc::new(Inner {
            db: self.db.clone(),
            cfg: self.cfg().clone(),
            http: self.st.http.clone(),
            audit: LoginAudit::new(writer),
            reload: self.st.reload.clone(),
            trust: TrustProxy::parse(&self.cfg().trust_proxy).expect("trust proxy"),
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let served = st.clone();
        let task = tokio::spawn(async move {
            let _ = giapha_backend::serve(listener, served, std::future::pending()).await;
        });
        App { base, db: st.db.clone(), st, http: self.http.clone(), reloads: Default::default(), sids: Default::default(), tasks: vec![task], _serial: None }
    }

    pub fn cfg(&self) -> &Config {
        &self.st.cfg
    }

    async fn wait_reloads(&self, at_least: usize) {
        for _ in 0..100 {
            if self.reloads.load(Ordering::SeqCst) >= at_least {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Reload pushes received since the last call (waits for in-flight pushes first).
    pub async fn take_reloads(&self) -> usize {
        tokio::time::sleep(Duration::from_millis(250)).await;
        self.reloads.swap(0, Ordering::SeqCst)
    }

    /// Cookie header for a fresh session of any user id (same steps as a login).
    pub async fn cookie_for(&self, user_id: &str) -> String {
        let id = Uuid::parse_str(user_id).expect("user id");
        let profile = users::find_profile(&self.db, id).await.expect("profile query").expect("profile");
        let meta = tokens::Meta { user_agent: None, ip: Some("127.0.0.1".into()) };
        let refresh = tokens::issue_refresh(&self.db, self.cfg(), id, &meta).await.expect("refresh token");
        self.sids.lock().expect("sids").push(refresh.family_id);
        let access = tokens::sign_access(
            self.cfg(),
            user_id,
            profile["role"].as_str().expect("role"),
            users::profile_complete_claim(&profile),
            &refresh.family_id.to_string(),
        );
        format!("gp_at={access}")
    }

    /// Cookie header for a fresh session of a fixture principal ('' for anon).
    pub async fn cookie(&self, who: &str) -> String {
        match who {
            "anon" | "" => String::new(),
            "member" => self.cookie_for(MEMBER).await,
            "editor" => self.cookie_for(EDITOR).await,
            "admin" => self.cookie_for(ADMIN).await,
            other => panic!("unknown principal {other}"),
        }
    }

    /// Deletes only the refresh-token families this suite minted.
    pub async fn cleanup_sessions(&self) {
        let sids: Vec<Uuid> = std::mem::take(&mut *self.sids.lock().expect("sids"));
        sqlx::query("DELETE FROM public.refresh_tokens WHERE family_id = ANY($1)").bind(sids).execute(&self.db).await.expect("cleanup sessions");
    }

    pub fn request(&self, method: &str, path: &str) -> reqwest::RequestBuilder {
        self.http.request(method.parse().expect("method"), format!("{}{path}", self.base))
    }

    /// Sends `method path` with an optional JSON body as `who`: a fixture principal (a fresh
    /// session per request) or a raw Cookie header.
    pub async fn send(&self, method: &str, path: &str, who: &str, body: Option<Value>) -> Res {
        let cookie = if who.is_empty() || PRINCIPALS.contains(&who) { self.cookie(who).await } else { who.to_string() };
        let mut req = self.request(method, path);
        if !cookie.is_empty() {
            req = req.header("Cookie", cookie);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        Res::of(req.send().await.expect("request")).await
    }

    pub async fn get(&self, path: &str, who: &str) -> Res {
        self.send("GET", path, who, None).await
    }

    /// Runs one statement (test-controlled SQL text).
    pub async fn exec(&self, sql: &str) {
        db::dynamic(sql.to_string()).execute(&self.db).await.unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    /// Rows as JSON objects (same column mapping as the API).
    pub async fn rows(&self, sql: &str) -> Vec<Value> {
        db::all(db::dynamic(sql.to_string()), &self.db).await.unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    /// First column of the first row.
    pub async fn scalar(&self, sql: &str) -> Value {
        let rows = self.rows(sql).await;
        rows.first().and_then(|r| r.as_object()).and_then(|o| o.values().next().cloned()).unwrap_or(Value::Null)
    }

    /// Copies `public.<table>` for each table into a scratch schema.
    pub async fn snapshot(&self, schema: &str, tables: &[&str]) {
        self.exec(&format!("DROP SCHEMA IF EXISTS {schema} CASCADE")).await;
        self.exec(&format!("CREATE SCHEMA {schema}")).await;
        for table in tables {
            self.exec(&format!("CREATE TABLE {schema}.{table} AS SELECT * FROM public.{table}")).await;
        }
    }

    /// Replaces the tables with their `snapshot` (emptied last to first, refilled first to last).
    pub async fn restore(&self, schema: &str, tables: &[&str]) {
        for table in tables.iter().rev() {
            self.exec(&format!("DELETE FROM public.{table}")).await;
        }
        for table in tables {
            let columns = self
                .scalar(&format!(
                    "SELECT string_agg(quote_ident(column_name), ', ') FROM information_schema.columns
                      WHERE table_schema = 'public' AND table_name = '{table}' AND is_generated = 'NEVER'"
                ))
                .await;
            let columns = columns.as_str().expect("columns");
            self.exec(&format!("INSERT INTO public.{table} ({columns}) SELECT {columns} FROM {schema}.{table}")).await;
        }
        self.exec(&format!("DROP SCHEMA {schema} CASCADE")).await;
    }

    pub async fn count(&self, sql: &str) -> i64 {
        self.scalar(sql).await.as_i64().unwrap_or_else(|| panic!("{sql}: not a number"))
    }
}

/// Jest's `toMatchObject`: every key of `expected` is present in `actual` with a matching value.
pub fn matches(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Object(a), Value::Object(e)) => e.iter().all(|(k, v)| a.get(k).is_some_and(|x| matches(x, v))),
        (Value::Array(a), Value::Array(e)) => a.len() == e.len() && a.iter().zip(e).all(|(x, y)| matches(x, y)),
        _ => actual == expected,
    }
}

#[track_caller]
pub fn assert_matches(actual: &Value, expected: Value) {
    assert!(matches(actual, &expected), "expected {actual} to match {expected}");
}

/// Sorted keys of a JSON object.
pub fn keys(v: &Value) -> Vec<String> {
    let mut keys: Vec<String> = v.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    keys.sort();
    keys
}

/// The `field` of every element of a JSON array, as strings.
pub fn pluck(v: &Value, field: &str) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|x| x[field].as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// One-part `multipart/form-data` file upload body.
pub fn file_part(bytes: Vec<u8>, filename: &str, content_type: &str) -> reqwest::multipart::Part {
    reqwest::multipart::Part::bytes(bytes).file_name(filename.to_string()).mime_str(content_type).expect("mime")
}

pub const PNG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

pub struct Route {
    pub method: &'static str,
    /// Path under /v1 in Nest notation (`/persons/:id`).
    pub path: String,
    /// Registered with `hr` (notifies the AI reload on success).
    pub notifies: bool,
}

impl Route {
    pub fn label(&self) -> String {
        format!("{} {}", self.method, self.path)
    }
}

/// Method/path pairs that only exist because Express matched a literal segment against a
/// `:param` route registered for other methods (they answer that route's 400/404).
const EXPRESS_ALIASES: [&str; 21] = [
    "DELETE /users/phone",
    "PATCH /persons/search",
    "DELETE /persons/search",
    "PATCH /persons/lookup",
    "DELETE /persons/lookup",
    "GET /persons/bulk",
    "DELETE /persons/bulk",
    "PUT /blog/categories",
    "DELETE /blog/categories",
    "PUT /blog/tags",
    "DELETE /blog/tags",
    "PUT /blog/related",
    "DELETE /blog/related",
    "PUT /blog/admin",
    "DELETE /blog/admin",
    "POST /blog/slug/:slug",
    "POST /blog/admin/:id",
    "GET /data-requests/sms-test",
    "GET /chat-sessions/grant",
    "PATCH /chat-sessions/grant",
    "DELETE /chat-sessions/grant",
];

/// The route table of `src/lib.rs` (the Nest suites enumerated controllers by reflection).
pub fn routes() -> Vec<Route> {
    let src = include_str!("../../src/lib.rs");
    let table = src.split("fn routes()").nth(1).and_then(|s| s.split("fn blog_id_methods").next()).expect("route table");
    let path_re = regex::Regex::new(r#"^\s*"([^"]+)""#).expect("regex");
    let method_re = regex::Regex::new(r"\b(get|post|put|patch|delete)\(\s*(hr?)\(").expect("regex");
    let mut routes = Vec::new();
    for chunk in table.split(".route(").skip(1) {
        let path = path_re.captures(chunk).expect("route path")[1].replace('{', ":").replace('}', "");
        let mut found: Vec<(&'static str, bool)> = method_re
            .captures_iter(chunk)
            .map(|c| {
                let method = match &c[1] {
                    "get" => "GET",
                    "post" => "POST",
                    "put" => "PUT",
                    "patch" => "PATCH",
                    _ => "DELETE",
                };
                (method, &c[2] == "hr")
            })
            .collect();
        if chunk.contains("blog_id_methods(") {
            found.extend([("PUT", true), ("DELETE", true)]);
        }
        assert!(!found.is_empty(), "no handlers parsed for {path}");
        for (method, notifies) in found {
            let route = Route { method, path: path.clone(), notifies };
            if !EXPRESS_ALIASES.contains(&route.label().as_str()) {
                routes.push(route);
            }
        }
    }
    routes
}

/// An HS256 JWT over `claims` (grants and tokens the API itself would not issue).
pub fn sign_jwt(secret: &str, claims: &Value) -> String {
    let head = b64url(br#"{"alg":"HS256","typ":"JWT"}"#);
    let body = b64url(claims.to_string().as_bytes());
    let signature = b64url(&hmac_sha256(secret.as_bytes(), format!("{head}.{body}").as_bytes()));
    format!("{head}.{body}.{signature}")
}

/// The (unverified) claims of a JWT, optionally prefixed with `gp_at=`.
pub fn jwt_claims(token: &str) -> Value {
    use base64::Engine;
    let payload = token.trim_start_matches("gp_at=").split('.').nth(1).expect("jwt payload");
    serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).expect("base64url")).expect("claims")
}

/// The `sid` (refresh-token family) claim of a `gp_at=<jwt>` cookie or a bare access token.
pub fn sid_of(cookie: &str) -> String {
    jwt_claims(cookie)["sid"].as_str().expect("sid").to_string()
}

/// A JSON fixture under `test/fixtures`.
pub fn fixture(path: &str) -> Value {
    let dir = env("FIXTURES_DIR").unwrap_or_else(|| "test/fixtures".into());
    let file = std::path::Path::new(&dir).join(path);
    serde_json::from_str(&std::fs::read_to_string(&file).unwrap_or_else(|e| panic!("{}: {e}", file.display()))).expect("fixture json")
}

/// A JSON scalar as plain text (ids may be numbers or strings).
pub fn text(v: &Value) -> String {
    v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())
}
