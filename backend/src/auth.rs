//! `/v1/auth/**`: phone + PIN login, registration, OTP, password change/reset, profile completion,
//! refresh, logout and me. Tokens only travel in cookies, never in a body. Error bodies are
//! `{ error, ...extra, traceId }`.
//! No login path writes `users.password_hash`; only register / change / reset do.

use chrono::{DateTime, Duration, Utc};
use serde_json::{Map, Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{ACCESS_COOKIE, AppState, REFRESH_COOKIE, Reply, Rq, UNAUTHENTICATED_MESSAGE, auth_cookies, clear_auth_cookies, set_cookie};
use crate::login_audit::AuditCtx;
use crate::tokens::{self, Meta, Rotation};
use crate::users::{self, NewUser};
use crate::util::{self, all_ascii_digits, digits, js_trim, now_ms, sha256_hex};

pub const PHONE_PASSWORD_LENGTH: usize = 6;
const OTP_LENGTH: usize = 6;
const OTP_EXPIRES_SECONDS: i64 = 5 * 60;
const OTP_MAX_ATTEMPTS: i32 = 5;
const OTP_RESEND_COOLDOWN_SECONDS: i64 = 30;
const OTP_SEND_LIMIT_HOUR: i32 = 5;
const OTP_SEND_LIMIT_DAY: i32 = 10;
const RESET_GRANT_TTL_SECONDS: i64 = 10 * 60;

// ---------------------------------------------------------------- phone helpers

pub fn normalize_vietnam_phone(input: &str) -> Result<String, String> {
    let trimmed = js_trim(input);
    if trimmed.is_empty() {
        return Err("Vui lòng nhập số điện thoại.".into());
    }
    let digits_only = digits(trimmed);
    let national = if trimmed.starts_with('+') {
        if !trimmed.starts_with("+84") {
            return Err("Hiện tại chỉ hỗ trợ số điện thoại Việt Nam (+84).".into());
        }
        digits_only.get(2..).unwrap_or("")
    } else if let Some(rest) = digits_only.strip_prefix("84") {
        rest
    } else if let Some(rest) = digits_only.strip_prefix('0') {
        rest
    } else {
        digits_only.as_str()
    };
    if !(all_ascii_digits(national, 9) || all_ascii_digits(national, 10)) {
        return Err("Số điện thoại không hợp lệ.".into());
    }
    Ok(format!("+84{national}"))
}

pub fn mask_phone_number(phone: &str) -> String {
    let d = digits(phone);
    format!("+84 *** *** {}", &d[d.len().saturating_sub(3)..])
}

fn to_vietnam_domestic_phone(phone: &str) -> Result<String, String> {
    Ok(format!("0{}", normalize_vietnam_phone(phone)?.trim_start_matches("+84")))
}

pub fn otp_alias_email(phone: &str) -> String {
    format!("member-{}@otp.giapha.local", digits(phone))
}

pub fn is_valid_phone_password(value: &str) -> bool {
    all_ascii_digits(value, PHONE_PASSWORD_LENGTH)
}

// ---------------------------------------------------------------- request context + errors

struct Ctx {
    trace_id: String,
    ip: String,
    user_agent: Option<String>,
}

impl Ctx {
    fn of(rq: &Rq) -> Ctx {
        Ctx { trace_id: Uuid::new_v4().to_string(), ip: rq.ip.clone(), user_agent: rq.header("user-agent").map(str::to_string) }
    }

    fn audit(&self) -> AuditCtx<'_> {
        AuditCtx { ip: &self.ip, user_agent: self.user_agent.as_deref() }
    }

    fn meta(&self) -> Meta {
        Meta { user_agent: self.user_agent.clone(), ip: Some(self.ip.clone()) }
    }

    /// `{ error, ...extra, traceId }` with the given status.
    fn fail(&self, status: u16, error: &str, extra: Value) -> ApiError {
        let mut body = Map::new();
        body.insert("error".into(), json!(error));
        if let Value::Object(extra) = extra {
            body.extend(extra);
        }
        body.insert("traceId".into(), json!(self.trace_id));
        ApiError::body(status, Value::Object(body))
    }

    fn err(&self, status: u16, error: &str) -> ApiError {
        self.fail(status, error, Value::Null)
    }

    /// Invalid phone formats are client errors.
    fn phone(&self, raw: &str) -> Result<String, ApiError> {
        normalize_vietnam_phone(raw).map_err(|m| self.err(400, &m))
    }
}

fn pin_message(ascii: bool) -> String {
    if ascii {
        format!("Mat khau phai gom dung {PHONE_PASSWORD_LENGTH} chu so.")
    } else {
        format!("Mật khẩu phải gồm đúng {PHONE_PASSWORD_LENGTH} chữ số.")
    }
}

fn profile_id(profile: &Value) -> Option<Uuid> {
    db::uuid_of(profile.get("id"))
}

fn is_active(profile: &Value) -> bool {
    profile["is_active"] == json!(true)
}

// ---------------------------------------------------------------- rate limits (kept SQL functions)

struct Limit {
    allowed: bool,
    retry_after: i64,
}

async fn consume(db: &PgPool, key: String, limit: i32, window_seconds: i32) -> Result<Limit, ApiError> {
    let row = sqlx::query("SELECT allowed, retry_after_seconds FROM public.auth_consume_rate_limit('auth', $1, $2::int, $3::int)")
        .bind(key)
        .bind(limit)
        .bind(window_seconds)
        .fetch_optional(db)
        .await?;
    let allowed = row.as_ref().and_then(|r| r.try_get::<Option<bool>, _>("allowed").ok().flatten());
    let (Some(row), Some(allowed)) = (row, allowed) else {
        return Err(ApiError::internal("Rate limit RPC returned invalid payload."));
    };
    Ok(Limit { allowed, retry_after: row.try_get::<Option<i32>, _>("retry_after_seconds")?.unwrap_or(0) as i64 })
}

struct OtpAttempt {
    remaining: i64,
    locked: bool,
}

async fn consume_otp_attempt(db: &PgPool, request_id: Uuid, max_attempts: i32) -> Result<OtpAttempt, ApiError> {
    let row = sqlx::query("SELECT allowed, attempts, remaining_attempts, locked FROM public.auth_consume_otp_attempt($1::uuid, $2::int)")
        .bind(request_id)
        .bind(max_attempts)
        .fetch_optional(db)
        .await?;
    let Some(row) = row.filter(|r| r.try_get::<Option<bool>, _>("allowed").ok().flatten().is_some()) else {
        return Err(ApiError::internal("OTP attempt RPC returned invalid payload."));
    };
    Ok(OtpAttempt {
        remaining: row.try_get::<Option<i32>, _>("remaining_attempts")?.unwrap_or(0) as i64,
        locked: row.try_get::<Option<bool>, _>("locked")?.unwrap_or(false),
    })
}

// ---------------------------------------------------------------- OTP hashing + gateway

fn hash_otp_code(st: &AppState, phone: &str, code: &str) -> String {
    sha256_hex(&format!("{phone}:{code}:{}", st.cfg.otp_code_salt))
}

/// Reset-grant pepper: RESET_GRANT_PEPPER, else OTP_CODE_SALT.
fn hash_reset_grant(st: &AppState, grant: &str) -> String {
    let pepper = st.cfg.reset_grant_pepper.as_deref().filter(|p| !p.is_empty()).unwrap_or(&st.cfg.otp_code_salt);
    sha256_hex(&format!("{grant}:{pepper}"))
}

fn gateway_api_key(st: &AppState) -> Result<&str, String> {
    [&st.cfg.otp_gateway_api_key, &st.cfg.speedsms_access_token]
        .into_iter()
        .find_map(|k| k.as_deref().filter(|k| !k.is_empty()))
        .ok_or_else(|| "Missing OTP_GATEWAY_API_KEY.".to_string())
}

async fn gateway_post(st: &AppState, url: &str, body: Value) -> Result<(u16, String, Value), String> {
    let res = st
        .http
        .post(url)
        .header("Content-Type", "application/json")
        .header("X-API-Key", gateway_api_key(st)?)
        .body(util::json_string(&body))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let raw = res.text().await.map_err(|e| e.to_string())?;
    let parsed = serde_json::from_str::<Value>(&raw).ok().filter(|v| v.is_object() || v.is_array()).unwrap_or(Value::Null);
    Ok((status, raw, parsed))
}

fn gateway_succeeded(status: u16, body: &Value) -> bool {
    (200..300).contains(&status) && (body["success"] == json!(true) || body["status"] == json!("success"))
}

/// Stub mode (local/tests) never calls the network: a fake request id.
async fn gateway_send(st: &AppState, phone: &str, trace_id: &str) -> Result<String, String> {
    if st.cfg.otp_gateway_mode == crate::config::OtpGatewayMode::Stub {
        tracing::info!(target: "otp-auth", "{}", json!({ "event": "otp_provider.stub_send", "traceId": trace_id, "maskedPhone": mask_phone_number(phone) }));
        return Ok(format!("stub-{}", Uuid::new_v4()));
    }
    let (status, raw, body) = gateway_post(st, &st.cfg.otp_gateway_request_url, json!({ "phone": to_vietnam_domestic_phone(phone)? })).await?;
    if !gateway_succeeded(status, &body) {
        let msg = body["message"].as_str().unwrap_or(&raw);
        return Err(match status {
            401 => format!("OTP Gateway unauthorized: {msg}"),
            402 => format!("OTP Gateway insufficient balance: {msg}"),
            404 => format!("OTP Gateway not found: {msg}"),
            429 => format!("OTP Gateway rate limited: {msg}"),
            _ => format!("OTP Gateway send failed: HTTP {status}, body: {raw}"),
        });
    }
    [&body["request_id"], &body["requestId"], &body["data"]["request_id"], &body["data"]["requestId"]]
        .into_iter()
        .find_map(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| format!("OTP Gateway response missing request_id: HTTP {status}, body: {raw}"))
}

#[derive(PartialEq)]
enum GatewayVerify {
    Ok,
    InvalidOtp,
    RequestNotFound,
    ProviderError,
}

/// Stub mode accepts only OTP_STUB_CODE for `stub-` request ids.
async fn gateway_verify(st: &AppState, request_id: &str, otp: &str) -> Result<GatewayVerify, String> {
    if st.cfg.otp_gateway_mode == crate::config::OtpGatewayMode::Stub {
        return Ok(if !request_id.starts_with("stub-") {
            GatewayVerify::RequestNotFound
        } else if otp == st.cfg.otp_stub_code {
            GatewayVerify::Ok
        } else {
            GatewayVerify::InvalidOtp
        });
    }
    let (status, _, body) = gateway_post(st, &st.cfg.otp_gateway_verify_url, json!({ "request_id": request_id, "otp": otp })).await?;
    Ok(match status {
        _ if gateway_succeeded(status, &body) => GatewayVerify::Ok,
        400 => GatewayVerify::InvalidOtp,
        404 => GatewayVerify::RequestNotFound,
        _ => GatewayVerify::ProviderError,
    })
}

// ---------------------------------------------------------------- sessions

/// Auth cookies for a (new or rotated) session plus the access-token expiry (epoch seconds).
fn session_for(st: &AppState, profile: &Value, family_id: Uuid, refresh_token: &str) -> (Vec<String>, i64) {
    let access = tokens::sign_access(
        &st.cfg,
        profile["id"].as_str().unwrap_or_default(),
        profile["role"].as_str().unwrap_or_default(),
        users::profile_complete_claim(profile),
        &family_id.to_string(),
    );
    (auth_cookies(&access, refresh_token, &st.cfg), Utc::now().timestamp() + st.cfg.jwt_access_ttl_seconds)
}

async fn create_session(st: &AppState, profile: &Value, ctx: &Ctx, method: &'static str) -> Result<Vec<String>, ApiError> {
    let user_id = profile_id(profile).ok_or_else(|| ApiError::internal("profile without id"))?;
    let refresh = tokens::issue_refresh(&st.db, &st.cfg, user_id, &ctx.meta()).await?;
    // last_sign_in_at only, never password_hash
    sqlx::query("UPDATE public.users SET last_sign_in_at = $2 WHERE id = $1").bind(user_id).bind(now_ms()).execute(&st.db).await?;
    st.audit.success(user_id, method, refresh.family_id, profile["phone_number"].as_str().map(str::to_string), &ctx.audit());
    Ok(session_for(st, profile, refresh.family_id, &refresh.token).0)
}

async fn register_phone_user(st: &AppState, phone: &str, password: &str, ctx: &Ctx) -> Result<Uuid, ApiError> {
    users::create_user(
        &st.db,
        NewUser {
            email: otp_alias_email(phone),
            password: password.to_string(),
            email_confirmed: true,
            user_metadata: json!({ "phone_number": phone, "auth_method": "phone_password" }),
            is_active: Some(true),
            phone_number: Some(phone.to_string()),
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.or_conflict(|| ctx.err(409, "So dien thoai da ton tai.")))
}

// ---------------------------------------------------------------- phone check / login / register

pub async fn phone_check(rq: Rq) -> ApiResult {
    let (st, ctx, body) = (&rq.st, Ctx::of(&rq), rq.body_or_empty());
    let Some(raw) = body["phoneNumber"].as_str() else { return Err(ctx.err(400, "Số điện thoại không hợp lệ.")) };
    let phone = ctx.phone(raw)?;

    let limiter = consume(&st.db, format!("phone_check:{phone}"), 40, 10 * 60).await?;
    let ip_limiter = consume(&st.db, format!("phone_check_ip:{}:{phone}", ctx.ip), 80, 10 * 60).await?;
    if !limiter.allowed || !ip_limiter.allowed {
        let retry = [limiter.retry_after, ip_limiter.retry_after].into_iter().find(|r| *r != 0).unwrap_or(60);
        return Err(ctx.fail(429, "Bạn đã kiểm tra quá nhiều lần. Vui lòng thử lại sau.", json!({ "retryAfterSeconds": retry })));
    }
    let profile = users::find_profile_by_phone(&st.db, &phone).await?;
    let exists = profile.is_some();
    let can_login = profile.as_ref().is_some_and(is_active);
    Ok(Reply::ok(json!({ "ok": true, "exists": exists, "canLogin": can_login, "traceId": ctx.trace_id })))
}

pub async fn phone_login(rq: Rq) -> ApiResult {
    let (st, ctx, body) = (&rq.st, Ctx::of(&rq), rq.body_or_empty());
    let (Some(raw), Some(password)) = (body["phoneNumber"].as_str(), body["password"].as_str()) else {
        return Err(ctx.err(400, "Thông tin đăng nhập không hợp lệ."));
    };
    if !is_valid_phone_password(password) {
        return Err(ctx.err(400, &pin_message(false)));
    }
    let phone = ctx.phone(raw)?;

    let limiter = consume(&st.db, format!("phone_login:{phone}"), 10, 5 * 60).await?;
    let ip_limiter = consume(&st.db, format!("phone_login_ip:{}:{phone}", ctx.ip), 20, 5 * 60).await?;
    if let Some(l) = [limiter, ip_limiter].into_iter().find(|l| !l.allowed) {
        st.audit.failure("password", "rate_limited", &phone, None, &ctx.audit());
        return Err(ctx.fail(429, "Bạn đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau.", json!({ "retryAfterSeconds": l.retry_after })));
    }

    let invalid = "Số điện thoại hoặc mật khẩu không đúng.";
    let found = users::find_profile_by_phone(&st.db, &phone).await?;
    let Some(profile) = found.clone().filter(is_active) else {
        let reason = if found.is_some() { "account_inactive" } else { "account_not_found" };
        st.audit.failure("password", reason, &phone, found.as_ref().and_then(profile_id), &ctx.audit());
        return Err(ctx.err(401, invalid));
    };
    let user_id = profile_id(&profile).ok_or_else(|| ApiError::internal("profile without id"))?;

    let user = sqlx::query("SELECT password_hash, email_confirmed_at FROM public.users WHERE id = $1").bind(user_id).fetch_optional(&st.db).await?;
    let Some(user) = user else { return Err(ctx.err(500, "Không thể tải thông tin đăng nhập.")) };
    let hash: Option<String> = user.try_get("password_hash")?;
    let confirmed: Option<DateTime<Utc>> = user.try_get("email_confirmed_at")?;
    // one bcrypt call; email_confirmed_at only matters after the PIN passes
    let pin_ok = users::verify_password(password, hash.as_deref()).await;
    if !pin_ok || confirmed.is_none() {
        let reason = if !pin_ok { "wrong_password" } else { "email_unconfirmed" };
        st.audit.failure("password", reason, &phone, Some(user_id), &ctx.audit());
        return Err(ctx.err(401, invalid));
    }

    let cookies = create_session(st, &profile, &ctx, "password").await?;
    Ok(Reply::ok(json!({ "ok": true, "profile": { "id": profile["id"], "role": profile["role"] }, "traceId": ctx.trace_id })).cookies(cookies))
}

pub async fn phone_register(rq: Rq) -> ApiResult {
    let (st, ctx, body) = (&rq.st, Ctx::of(&rq), rq.body_or_empty());
    let (Some(raw), Some(password)) = (body["phoneNumber"].as_str(), body["password"].as_str()) else {
        return Err(ctx.err(400, "Thong tin dang ky khong hop le."));
    };
    if !is_valid_phone_password(password) {
        return Err(ctx.err(400, &pin_message(true)));
    }
    let phone = ctx.phone(raw)?;

    let limiter = consume(&st.db, format!("phone_register:{phone}"), 5, 10 * 60).await?;
    let ip_limiter = consume(&st.db, format!("phone_register_ip:{}:{phone}", ctx.ip), 10, 10 * 60).await?;
    if let Some(l) = [limiter, ip_limiter].into_iter().find(|l| !l.allowed) {
        st.audit.failure("register", "rate_limited", &phone, None, &ctx.audit());
        return Err(ctx.fail(429, "Ban da thu dang ky qua nhieu lan. Vui long thu lai sau.", json!({ "retryAfterSeconds": l.retry_after })));
    }
    if let Some(existing) = users::find_profile_by_phone(&st.db, &phone).await? {
        st.audit.failure("register", "account_exists", &phone, profile_id(&existing), &ctx.audit());
        return Err(ctx.err(409, "So dien thoai da ton tai."));
    }

    let created = register_phone_user(st, &phone, password, &ctx).await?;
    let profile = users::find_profile(&st.db, created).await?.ok_or_else(|| ApiError::internal("created profile not found"))?;
    let cookies = create_session(st, &profile, &ctx, "register").await?;
    Ok(Reply::ok(json!({ "ok": true, "profile": { "id": created.to_string(), "phoneNumber": phone }, "traceId": ctx.trace_id })).cookies(cookies))
}

// ---------------------------------------------------------------- OTP send / verify

const OPEN_CHALLENGE: &str = "phone_number = $1 AND verified_at IS NULL AND invalidated_at IS NULL";

pub async fn otp_send(rq: Rq) -> ApiResult {
    let (st, ctx, body) = (&rq.st, Ctx::of(&rq), rq.body_or_empty());
    let purpose = body["purpose"].as_str().filter(|p| matches!(*p, "register" | "forgot_password"));
    let Some(purpose) = purpose else { return Err(ctx.err(400, "OTP chi duoc su dung cho dang ky va quen mat khau.")) };
    let Some(raw) = body["phoneNumber"].as_str() else { return Err(ctx.err(400, "So dien thoai khong hop le.")) };
    let phone = ctx.phone(raw)?;
    let masked = mask_phone_number(&phone);

    let too_many = |l: &Limit, message: &str| ctx.fail(429, message, json!({ "resendAvailableIn": l.retry_after }));
    let generic = "Ban da yeu cau OTP qua nhieu lan. Vui long thu lai sau.";
    let ip_limiter = consume(&st.db, format!("otp_send:ip:{}", ctx.ip), 20, 10 * 60).await?;
    if !ip_limiter.allowed {
        return Err(too_many(&ip_limiter, generic));
    }
    let ip_phone = consume(&st.db, format!("otp_send:ip_phone:{}:{phone}", ctx.ip), 8, 10 * 60).await?;
    let hour = consume(&st.db, format!("otp_send:phone_hour:{phone}"), OTP_SEND_LIMIT_HOUR, 60 * 60).await?;
    let day = consume(&st.db, format!("otp_send:phone_day:{phone}"), OTP_SEND_LIMIT_DAY, 24 * 60 * 60).await?;
    if !ip_phone.allowed {
        return Err(too_many(&ip_phone, generic));
    }
    if !hour.allowed {
        return Err(too_many(&hour, &format!("Ban da vuot qua {OTP_SEND_LIMIT_HOUR} lan gui OTP trong 1 gio.")));
    }
    if !day.allowed {
        return Err(too_many(&day, &format!("Ban da vuot qua {OTP_SEND_LIMIT_DAY} lan gui OTP trong 1 ngay.")));
    }

    let profile = users::find_profile_by_phone(&st.db, &phone).await?;
    if purpose == "register" && profile.is_some() {
        return Err(ctx.err(409, "So dien thoai da duoc dang ky."));
    }
    if purpose == "forgot_password" && !profile.as_ref().is_some_and(is_active) {
        return Err(ctx.err(404, "Khong tim thay tai khoan dang hoat dong voi so dien thoai nay."));
    }

    let now = now_ms();
    let latest = db::dynamic(format!("SELECT resend_available_at FROM public.phone_otp_requests WHERE {OPEN_CHALLENGE} ORDER BY sent_at DESC LIMIT 1"))
        .bind(&phone)
        .fetch_optional(&st.db)
        .await?;
    if let Some(row) = latest {
        let resend_at: DateTime<Utc> = row.try_get("resend_available_at")?;
        let wait_ms = resend_at.timestamp_millis() - now.timestamp_millis();
        if wait_ms > 0 {
            return Err(ctx.fail(429, "Vui long cho truoc khi gui lai OTP.", json!({ "resendAvailableIn": (wait_ms + 999) / 1000 })));
        }
    }

    let provider_request_id = match gateway_send(st, &phone, &ctx.trace_id).await {
        Ok(id) => id,
        Err(e) => {
            tracing::error!(target: "otp-auth", "{}", json!({ "event": "otp_send.sms_failed", "traceId": ctx.trace_id, "maskedPhone": masked, "smsError": format!("Error: {e}") }));
            return Err(ctx.err(502, "Khong the gui OTP. Vui long thu lai sau."));
        }
    };

    db::dynamic(format!("UPDATE public.phone_otp_requests SET invalidated_at = $2 WHERE {OPEN_CHALLENGE}")).bind(&phone).bind(now).execute(&st.db).await?;
    sqlx::query(
        "INSERT INTO public.phone_otp_requests (phone_number, provider_request_id, otp_hash, sent_at, expires_at, resend_available_at, attempts, max_attempts)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7)",
    )
    .bind(&phone)
    .bind(&provider_request_id)
    .bind(hash_otp_code(st, &phone, &provider_request_id))
    .bind(now)
    .bind(now + Duration::seconds(OTP_EXPIRES_SECONDS))
    .bind(now + Duration::seconds(OTP_RESEND_COOLDOWN_SECONDS))
    .bind(OTP_MAX_ATTEMPTS)
    .execute(&st.db)
    .await?;

    Ok(Reply::ok(json!({
        "ok": true,
        "message": "Da gui ma OTP.",
        "maskedPhoneNumber": masked,
        "resendAvailableIn": OTP_RESEND_COOLDOWN_SECONDS,
        "expiresIn": OTP_EXPIRES_SECONDS,
        "traceId": ctx.trace_id,
    })))
}

async fn invalidate_challenge(db: &PgPool, id: Uuid, reason: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE public.phone_otp_requests SET invalidated_at = $2, failure_reason = $3 WHERE id = $1")
        .bind(id)
        .bind(now_ms())
        .bind(reason)
        .execute(db)
        .await
        .map(|_| ())
}

pub async fn otp_verify(rq: Rq) -> ApiResult {
    let (st, ctx, body) = (&rq.st, Ctx::of(&rq), rq.body_or_empty());
    let purpose = body["purpose"].as_str().filter(|p| matches!(*p, "register" | "forgot_password"));
    let password = body["password"].as_str();
    let (Some(raw), Some(code), Some(purpose)) = (body["phoneNumber"].as_str(), body["code"].as_str(), purpose) else {
        return Err(ctx.err(400, "Thong tin xac thuc khong hop le."));
    };
    let registering = purpose == "register";
    if registering && password.is_none() {
        return Err(ctx.err(400, "Thong tin xac thuc khong hop le."));
    }
    if !all_ascii_digits(code, OTP_LENGTH) {
        return Err(ctx.err(400, &format!("Ma OTP phai gom dung {OTP_LENGTH} chu so.")));
    }
    if !registering && password.is_some_and(|p| !p.is_empty()) {
        return Err(ctx.err(400, "Buoc xac thuc OTP khong nhan mat khau."));
    }
    if registering && !password.is_some_and(is_valid_phone_password) {
        return Err(ctx.err(400, &pin_message(true)));
    }
    let phone = ctx.phone(raw)?;

    let limiter = consume(&st.db, format!("otp_verify:phone:{phone}"), 15, 10 * 60).await?;
    let ip_limiter = consume(&st.db, format!("otp_verify:ip_phone:{}:{phone}", ctx.ip), 30, 10 * 60).await?;
    let method = if registering { "otp" } else { "password_reset" };
    let otp_failure = |reason: &'static str| st.audit.failure(method, reason, &phone, None, &ctx.audit());
    if let Some(l) = [limiter, ip_limiter].into_iter().find(|l| !l.allowed) {
        otp_failure("rate_limited");
        return Err(ctx.fail(429, "Ban da thu xac minh OTP qua nhieu lan. Vui long thu lai sau.", json!({ "retryAfterSeconds": l.retry_after })));
    }

    let challenge = db::dynamic(format!(
        "SELECT id, expires_at, attempts, max_attempts, provider_request_id FROM public.phone_otp_requests
          WHERE {OPEN_CHALLENGE} ORDER BY sent_at DESC LIMIT 1"
    ))
    .bind(&phone)
    .fetch_optional(&st.db)
    .await?;
    let Some(challenge) = challenge else {
        otp_failure("otp_not_found");
        return Err(ctx.err(400, "Khong tim thay yeu cau OTP hop le. Vui long gui lai ma."));
    };
    let challenge_id: Uuid = challenge.try_get("id")?;
    let expires_at: DateTime<Utc> = challenge.try_get("expires_at")?;
    let attempts: i32 = challenge.try_get("attempts")?;
    let max_attempts = Some(challenge.try_get::<i32, _>("max_attempts")?).filter(|m| *m != 0).unwrap_or(OTP_MAX_ATTEMPTS);
    let provider_request_id: Option<String> = challenge.try_get("provider_request_id")?;

    if expires_at.timestamp_millis() < now_ms().timestamp_millis() {
        invalidate_challenge(&st.db, challenge_id, "expired").await?;
        otp_failure("otp_expired");
        return Err(ctx.err(400, "Ma OTP da het han. Vui long gui lai ma moi."));
    }
    if attempts >= max_attempts {
        invalidate_challenge(&st.db, challenge_id, "attempt_limit_reached").await?;
        otp_failure("otp_attempts_exceeded");
        return Err(ctx.err(429, "Ban da nhap sai OTP qua so lan cho phep. Vui long gui lai ma."));
    }
    let Some(provider_request_id) = provider_request_id.filter(|p| !p.is_empty()) else {
        return Err(ctx.err(500, "Yeu cau OTP hien tai khong co request_id cua nha cung cap. Vui long gui lai OTP."));
    };

    let unavailable = "Khong the xac minh OTP. Vui long thu lai sau.";
    match gateway_verify(st, &provider_request_id, code).await {
        Ok(GatewayVerify::Ok) => {}
        Ok(GatewayVerify::InvalidOtp) => {
            let consumed = consume_otp_attempt(&st.db, challenge_id, max_attempts).await?;
            otp_failure(if consumed.locked { "otp_attempts_exceeded" } else { "otp_invalid" });
            let message = if consumed.locked { "Ban da nhap sai OTP qua so lan cho phep. Vui long gui lai ma." } else { "Ma OTP khong dung." };
            return Err(ctx.fail(400, message, json!({ "remainingAttempts": if consumed.locked { 0 } else { consumed.remaining } })));
        }
        Ok(GatewayVerify::RequestNotFound) => {
            invalidate_challenge(&st.db, challenge_id, "provider_request_not_found").await?;
            otp_failure("otp_not_found");
            return Err(ctx.err(400, "Yeu cau OTP khong con hop le. Vui long gui lai ma moi."));
        }
        Ok(GatewayVerify::ProviderError) | Err(_) => return Err(ctx.err(502, unavailable)),
    }

    if registering {
        if let Some(taken) = users::find_profile_by_phone(&st.db, &phone).await? {
            st.audit.failure(method, "account_exists", &phone, profile_id(&taken), &ctx.audit());
            return Err(ctx.err(409, "So dien thoai da ton tai."));
        }
        let created = register_phone_user(st, &phone, password.unwrap_or_default(), &ctx).await?;
        sqlx::query("UPDATE public.phone_otp_requests SET verified_at = $2, failure_reason = NULL WHERE id = $1")
            .bind(challenge_id)
            .bind(now_ms())
            .execute(&st.db)
            .await?;
        let profile = users::find_profile(&st.db, created).await?.ok_or_else(|| ApiError::internal("created profile not found"))?;
        let cookies = create_session(st, &profile, &ctx, "otp").await?;
        return Ok(Reply::ok(json!({ "ok": true, "profile": { "id": created.to_string(), "phoneNumber": phone }, "traceId": ctx.trace_id })).cookies(cookies));
    }

    let found = users::find_profile_by_phone(&st.db, &phone).await?;
    let Some(existing) = found.clone().filter(is_active) else {
        let reason = if found.is_some() { "account_inactive" } else { "account_not_found" };
        st.audit.failure(method, reason, &phone, found.as_ref().and_then(profile_id), &ctx.audit());
        return Err(ctx.err(404, "Khong tim thay tai khoan voi so dien thoai nay."));
    };

    let reset_grant = hex::encode(util::random_bytes(24));
    let grant_expires_at = now_ms() + Duration::seconds(RESET_GRANT_TTL_SECONDS);
    sqlx::query(
        "UPDATE public.phone_otp_requests
            SET verified_at = $2, failure_reason = NULL, reset_grant_hash = $3, reset_grant_expires_at = $4, reset_grant_used_at = NULL
          WHERE id = $1",
    )
    .bind(challenge_id)
    .bind(now_ms())
    .bind(hash_reset_grant(st, &reset_grant))
    .bind(grant_expires_at)
    .execute(&st.db)
    .await?;
    Ok(Reply::ok(json!({
        "ok": true,
        "resetGrant": reset_grant,
        "resetGrantExpiresAt": util::iso(&grant_expires_at),
        "profile": { "id": existing["id"], "phoneNumber": phone },
        "traceId": ctx.trace_id,
    })))
}

// ---------------------------------------------------------------- password change / reset

pub async fn password_change(rq: Rq) -> ApiResult {
    let (st, ctx, body, user) = (&rq.st, Ctx::of(&rq), rq.body_or_empty(), rq.user());
    let (Some(current), Some(new)) = (body["currentPassword"].as_str(), body["newPassword"].as_str()) else {
        return Err(ctx.err(400, "Thong tin doi mat khau khong hop le."));
    };
    if !is_valid_phone_password(current) || !is_valid_phone_password(new) {
        return Err(ctx.err(400, &pin_message(true)));
    }
    if current == new {
        return Err(ctx.err(400, "Mat khau moi phai khac mat khau hien tai."));
    }

    let limiter = consume(&st.db, format!("password_change:user:{}", user.id), 5, 10 * 60).await?;
    let ip_limiter = consume(&st.db, format!("password_change:ip_user:{}:{}", ctx.ip, user.id), 10, 10 * 60).await?;
    if !limiter.allowed || !ip_limiter.allowed {
        return Err(ctx.fail(
            429,
            "Ban da thu doi mat khau qua nhieu lan. Vui long thu lai sau.",
            json!({ "retryAfterSeconds": limiter.retry_after.max(ip_limiter.retry_after) }),
        ));
    }

    let user_id = db::parse_uuid(&user.id).ok_or_else(|| ApiError::internal("user id is not a uuid"))?;
    let row = sqlx::query("SELECT password_hash FROM public.users WHERE id = $1").bind(user_id).fetch_optional(&st.db).await?;
    let Some(row) = row else { return Err(ctx.err(500, "Khong the tai thong tin dang nhap.")) };
    let hash: Option<String> = row.try_get("password_hash")?;
    if !users::verify_password(current, hash.as_deref()).await {
        return Err(ctx.err(400, "Mat khau hien tai khong dung."));
    }
    let mut conn = st.db.acquire().await?;
    users::set_password(&mut conn, user_id, new).await?;
    Ok(Reply::ok(json!({ "ok": true, "message": "Doi mat khau thanh cong.", "traceId": ctx.trace_id })))
}

pub async fn password_reset(rq: Rq) -> ApiResult {
    let (st, ctx, body) = (&rq.st, Ctx::of(&rq), rq.body_or_empty());
    let (Some(raw), Some(reset_grant), Some(new_password)) = (body["phoneNumber"].as_str(), body["resetGrant"].as_str(), body["newPassword"].as_str()) else {
        return Err(ctx.err(400, "Thong tin dat lai mat khau khong hop le."));
    };
    if !is_valid_phone_password(new_password) {
        return Err(ctx.err(400, &pin_message(true)));
    }
    let phone = ctx.phone(raw)?;

    let limiter = consume(&st.db, format!("password_reset:phone:{phone}"), 8, 10 * 60).await?;
    let ip_limiter = consume(&st.db, format!("password_reset:ip_phone:{}:{phone}", ctx.ip), 16, 10 * 60).await?;
    if !limiter.allowed || !ip_limiter.allowed {
        st.audit.failure("password_reset", "rate_limited", &phone, None, &ctx.audit());
        let retry = [limiter.retry_after, ip_limiter.retry_after].into_iter().find(|r| *r != 0).unwrap_or(60);
        return Err(ctx.fail(429, "Ban da thu dat lai mat khau qua nhieu lan. Vui long thu lai sau.", json!({ "retryAfterSeconds": retry })));
    }

    let found = users::find_profile_by_phone(&st.db, &phone).await?;
    let Some(profile) = found.clone().filter(is_active) else {
        let reason = if found.is_some() { "account_inactive" } else { "account_not_found" };
        st.audit.failure("password_reset", reason, &phone, found.as_ref().and_then(profile_id), &ctx.audit());
        return Err(ctx.err(404, "Khong tim thay tai khoan dang hoat dong voi so dien thoai nay."));
    };
    let user_id = profile_id(&profile).ok_or_else(|| ApiError::internal("profile without id"))?;

    let now = now_ms();
    let mut tx = st.db.begin().await?;
    let consumed = sqlx::query(
        "UPDATE public.phone_otp_requests SET reset_grant_used_at = $3, invalidated_at = $3
          WHERE phone_number = $1 AND reset_grant_hash = $2 AND verified_at IS NOT NULL AND invalidated_at IS NULL
            AND reset_grant_used_at IS NULL AND reset_grant_expires_at > $3",
    )
    .bind(&phone)
    .bind(hash_reset_grant(st, reset_grant))
    .bind(now)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if consumed == 0 {
        drop(tx);
        st.audit.failure("password_reset", "reset_grant_invalid", &phone, Some(user_id), &ctx.audit());
        return Err(ctx.err(401, "Reset grant khong hop le hoac da het han."));
    }
    let stored: Option<Value> = sqlx::query("SELECT user_metadata FROM public.users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .map(|r| r.try_get("user_metadata"))
        .transpose()?;
    let mut metadata = match stored {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    metadata.insert("phone_number".into(), json!(phone));
    metadata.insert("auth_method".into(), json!("phone_password"));
    users::set_password(&mut tx, user_id, new_password).await?;
    sqlx::query("UPDATE public.users SET email_confirmed_at = $2, user_metadata = $3 WHERE id = $1")
        .bind(user_id)
        .bind(now)
        .bind(Value::Object(metadata))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let cookies = create_session(st, &profile, &ctx, "password_reset").await?;
    Ok(Reply::ok(json!({ "ok": true, "profile": { "id": profile["id"], "phoneNumber": phone }, "traceId": ctx.trace_id })).cookies(cookies))
}

// ---------------------------------------------------------------- profile completion

/// `null`/missing/'' -> `Ok(None)`; a non-integer -> `Err(())`.
fn parse_optional_int(v: &Value) -> Result<Option<i64>, ()> {
    if v.is_null() || v.as_str() == Some("") {
        return Ok(None);
    }
    util::js_integer(util::js_number(v)).map(Some).ok_or(())
}

pub async fn complete_profile(rq: Rq) -> ApiResult {
    let (st, ctx, body, user) = (&rq.st, Ctx::of(&rq), rq.body_or_empty(), rq.user());
    let trimmed = |v: &Value| v.as_str().map(js_trim).unwrap_or("").to_string();
    let full_name = trimmed(&body["fullName"]);
    let birth_year = parse_optional_int(&body["birthYear"]);
    let birth_month = parse_optional_int(&body["birthMonth"]);
    let birth_day = parse_optional_int(&body["birthDay"]);
    let branch = trimmed(&body["branch"]);
    let generation = parse_optional_int(&body["generation"]);
    let address = Some(trimmed(&body["address"])).filter(|a| !a.is_empty());

    if full_name.is_empty() {
        return Err(ctx.err(400, "Ho va ten la bat buoc."));
    }
    let birth_year = match birth_year {
        Ok(Some(y)) if (1900..=2100).contains(&y) => y,
        _ => return Err(ctx.err(400, "Nam sinh khong hop le (1900-2100).")),
    };
    let birth_month = match birth_month {
        Ok(None) => None,
        Ok(Some(m)) if (1..=12).contains(&m) => Some(m),
        _ => return Err(ctx.err(400, "Thang sinh khong hop le (1-12).")),
    };
    let birth_day = match birth_day {
        Ok(None) => None,
        Ok(Some(d)) if (1..=31).contains(&d) => Some(d),
        _ => return Err(ctx.err(400, "Ngay sinh khong hop le (1-31).")),
    };
    if let Some(day) = birth_day {
        let Some(month) = birth_month else { return Err(ctx.err(400, "Can nhap thang neu co ngay sinh.")) };
        if day > util::days_in_month(birth_year, month) {
            return Err(ctx.err(400, "Ngay sinh khong ton tai trong thang da chon."));
        }
    }
    // "I do not know my branch/generation yet": both stay empty for now.
    let defer_branch = body["deferBranch"] == json!(true);
    let mut branch_value = None;
    let mut generation_value = None;
    if !defer_branch {
        if branch.is_empty() {
            return Err(ctx.err(400, "Nhanh la bat buoc."));
        }
        if !users::is_allowed_branch(&branch) {
            return Err(ctx.err(400, "Nhanh khong hop le."));
        }
        match generation {
            Ok(Some(g)) if users::is_allowed_generation(g) => generation_value = Some(g as i32),
            _ => return Err(ctx.err(400, "Doi thu khong hop le (1-15).")),
        }
        branch_value = Some(branch);
    }

    let user_id = db::parse_uuid(&user.id).ok_or_else(|| ApiError::internal("user id is not a uuid"))?;
    match users::find_profile(&st.db, user_id).await? {
        Some(current) if current["role"] == json!("admin") => {
            return Err(ctx.err(403, "Tai khoan quan tri khong dung luong onboarding OTP."));
        }
        Some(_) => {}
        None => return Err(ctx.err(404, "Khong tim thay ho so nguoi dung.")),
    }

    let now = now_ms();
    let profile = db::opt(
        db::dynamic(format!(
            "UPDATE public.profiles
                SET full_name = $2, birth_year = $3, birth_month = $4, birth_day = $5, branch = $6, generation = $7,
                    address = $8, profile_completed_at = $9, updated_at = $9
              WHERE id = $1 RETURNING {}",
            db::PROFILE_COLS
        ))
        .bind(user_id)
        .bind(full_name)
        .bind(birth_year as i32)
        .bind(birth_month.map(|m| m as i32))
        .bind(birth_day.map(|d| d as i32))
        .bind(branch_value)
        .bind(generation_value)
        .bind(address)
        .bind(now),
        &st.db,
    )
    .await?
    .ok_or_else(|| ApiError::internal("profile disappeared during update"))?;

    // pc flips to true: re-issue gp_at for the same session so the proxy stops redirecting
    let access = tokens::sign_access(
        &st.cfg,
        profile["id"].as_str().unwrap_or_default(),
        profile["role"].as_str().unwrap_or_default(),
        users::profile_complete_claim(&profile),
        &user.sid,
    );
    let cookie = set_cookie(ACCESS_COOKIE, &access, st.cfg.jwt_access_ttl_seconds, st.cfg.cookie_secure);
    Ok(Reply::ok(json!({ "ok": true, "message": "Cap nhat thong tin thanh cong.", "traceId": ctx.trace_id })).cookies(vec![cookie]))
}

// ---------------------------------------------------------------- refresh / logout / me

fn unauthenticated(st: &AppState) -> ApiError {
    ApiError::new(401, UNAUTHENTICATED_MESSAGE).with_cookies(clear_auth_cookies(st.cfg.cookie_secure))
}

pub async fn refresh(rq: Rq) -> ApiResult {
    let (st, ctx) = (&rq.st, Ctx::of(&rq));
    let Some(raw) = rq.cookie(REFRESH_COOKIE) else { return Err(unauthenticated(st)) };
    let issued = match tokens::rotate(&st.db, &st.cfg, raw, &ctx.meta()).await? {
        Rotation::Rotated(r) | Rotation::Sibling(r) => r,
        _ => return Err(unauthenticated(st)),
    };
    let Some(profile) = users::find_profile(&st.db, issued.user_id).await?.filter(is_active) else {
        tokens::revoke_family(&st.db, issued.family_id, "inactive", None, false).await?;
        return Err(unauthenticated(st));
    };
    let (cookies, expires_at) = session_for(st, &profile, issued.family_id, &issued.token);
    Ok(Reply::ok(json!({ "ok": true, "expiresAt": expires_at })).cookies(cookies))
}

pub async fn logout(rq: Rq) -> ApiResult {
    let st = &rq.st;
    let mut families: Vec<Uuid> = rq.user.as_ref().and_then(|u| Uuid::parse_str(&u.sid).ok()).into_iter().collect();
    if let Some(raw) = rq.cookie(REFRESH_COOKIE)
        && let Some(family) = tokens::find_family_by_token(&st.db, raw).await?
        && !families.contains(&family)
    {
        families.push(family);
    }
    for family in families {
        tokens::revoke_family(&st.db, family, "logout", None, false).await?;
    }
    Ok(Reply::ok(json!({ "ok": true })).cookies(clear_auth_cookies(st.cfg.cookie_secure)))
}

pub async fn me(rq: Rq) -> ApiResult {
    let (st, user) = (&rq.st, rq.user());
    let user_id = db::parse_uuid(&user.id).ok_or_else(|| ApiError::internal("user id is not a uuid"))?;
    let account = db::opt(
        sqlx::query(
            "SELECT id, email, phone, email_confirmed_at, last_sign_in_at, user_metadata, created_at, updated_at
               FROM public.users WHERE id = $1",
        )
        .bind(user_id),
        &st.db,
    )
    .await?;
    let profile = users::find_profile(&st.db, user_id).await?;
    let Some(mut account) = account else { return Err(unauthenticated(st)) };
    account["role"] = profile.as_ref().map(|p| p["role"].clone()).unwrap_or_else(|| json!(user.role));
    Ok(Reply::ok(json!({ "user": account, "profile": profile })))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Vectors captured from the original frontend implementation with a fixed test salt.
    #[tokio::test]
    async fn otp_hashes_and_phone_helpers_match_the_captured_vectors() {
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/test/fixtures/auth/otp-vectors.json"))).unwrap();
        let text = |v: &serde_json::Value, key: &str| v[key].as_str().unwrap().to_string();
        let list = |name: &str| vectors[name].as_array().unwrap().clone();
        let salt = text(&vectors, "salt");
        let st = crate::test_state(&[("OTP_CODE_SALT", &salt)]);
        let peppered = crate::test_state(&[("OTP_CODE_SALT", &salt), ("RESET_GRANT_PEPPER", "other")]);
        let other_salt = crate::test_state(&[("OTP_CODE_SALT", "nope")]);
        for v in list("hashOtpCode") {
            let (phone, code, hash) = (text(&v, "phoneNumber"), text(&v, "code"), text(&v, "hash"));
            assert_eq!(hash_otp_code(&st, &phone, &code), hash);
            assert_ne!(hash_otp_code(&st, &phone, &format!("{code}x")), hash);
            // RESET_GRANT_PEPPER applies to reset grants only; a different salt changes the hash
            assert_eq!(hash_otp_code(&peppered, &phone, &code), hash);
            assert_ne!(hash_otp_code(&other_salt, &phone, &code), hash);
        }
        for v in list("hashResetGrant") {
            // falls back to OTP_CODE_SALT without a pepper
            assert_eq!(hash_reset_grant(&st, &text(&v, "resetGrant")), text(&v, "hash"));
            assert_ne!(hash_reset_grant(&peppered, &text(&v, "resetGrant")), text(&v, "hash"));
        }
        for v in list("normalizeVietnamPhone") {
            assert_eq!(normalize_vietnam_phone(&text(&v, "input")).unwrap(), text(&v, "output"));
        }
        for v in list("buildOtpAliasEmail") {
            assert_eq!(otp_alias_email(&text(&v, "phoneNumber")), text(&v, "email"));
        }
    }

    #[test]
    fn normalizes_vietnamese_phone_numbers() {
        assert_eq!(normalize_vietnam_phone("0900000001").unwrap(), "+84900000001");
        assert_eq!(normalize_vietnam_phone(" +84 900 000 001 ").unwrap(), "+84900000001");
        assert_eq!(normalize_vietnam_phone("84900000001").unwrap(), "+84900000001");
        assert_eq!(normalize_vietnam_phone("900000001").unwrap(), "+84900000001");
        assert_eq!(normalize_vietnam_phone("0912-345-6789").unwrap(), "+849123456789");
        assert_eq!(normalize_vietnam_phone("").unwrap_err(), "Vui lòng nhập số điện thoại.");
        assert_eq!(normalize_vietnam_phone("+1 555 000 1111").unwrap_err(), "Hiện tại chỉ hỗ trợ số điện thoại Việt Nam (+84).");
        assert_eq!(normalize_vietnam_phone("12345").unwrap_err(), "Số điện thoại không hợp lệ.");
        assert_eq!(normalize_vietnam_phone("abc").unwrap_err(), "Số điện thoại không hợp lệ.");
    }

    #[test]
    fn phone_formatting_helpers() {
        assert_eq!(mask_phone_number("+84900000123"), "+84 *** *** 123");
        assert_eq!(otp_alias_email("+84900000123"), "member-84900000123@otp.giapha.local");
        assert_eq!(to_vietnam_domestic_phone("+84900000123").unwrap(), "0900000123");
    }

    #[test]
    fn pin_must_be_six_ascii_digits() {
        assert!(is_valid_phone_password("000000"));
        assert!(!is_valid_phone_password("00000"));
        assert!(!is_valid_phone_password("0000000"));
        assert!(!is_valid_phone_password("12345a"));
        assert!(!is_valid_phone_password("１２３４５６"));
    }

    #[test]
    fn onboarding_integers() {
        assert_eq!(parse_optional_int(&Value::Null), Ok(None));
        assert_eq!(parse_optional_int(&json!("")), Ok(None));
        assert_eq!(parse_optional_int(&json!(1990)), Ok(Some(1990)));
        assert_eq!(parse_optional_int(&json!("1990")), Ok(Some(1990)));
        assert_eq!(parse_optional_int(&json!(19.5)), Err(()));
        assert_eq!(parse_optional_int(&json!("x")), Err(()));
    }
}
