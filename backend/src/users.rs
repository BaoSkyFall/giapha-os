//! Profiles, user creation, password writes and admin user management (`/v1/users`).
//! Every change to role/active/password/existence revokes the target's refresh-token families so
//! its sessions die on the next request.

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::db::{self, PROFILE_COLS};
use crate::error::{ApiError, ApiResult, is_fk_violation, is_unique_violation};
use crate::http::{Reply, Rq};
use crate::util::{self, js_to_string, js_trim, now_ms};

pub const FALLBACK_BRANCH_OPTIONS: [&str; 11] = [
    "Phái Nhất - Chi Nhất",
    "Phái Nhất - Chi Hai",
    "Phái Nhất - Chi Ba",
    "Phái Nhất - Chi Tư",
    "Phái Nhất - Chi Năm",
    "Phái Nhì - Chi Nhất",
    "Phái Nhì - Chi Hai",
    "Phái Nhì - Chi Ba",
    "Phái Nhì - Chi Tư",
    "Phái Nhì - Chi Năm",
    "Phái Ba",
];
pub const MAX_GENERATION: i64 = 15;
/// Initial / admin-reset PIN.
pub const DEFAULT_RESET_PASSWORD: &str = "000000";
const ROLES: [&str; 3] = ["admin", "editor", "member"];

pub fn is_allowed_branch(branch: &str) -> bool {
    FALLBACK_BRANCH_OPTIONS.contains(&branch)
}

pub fn is_allowed_generation(g: i64) -> bool {
    (1..=MAX_GENERATION).contains(&g)
}

/// `:id` route params: 400 `{ error }` on malformed uuids.
pub fn uuid_param(rq: &Rq, name: &str) -> Result<Uuid, ApiError> {
    db::parse_uuid(rq.param(name)).ok_or_else(|| ApiError::bad_request("Mã không hợp lệ."))
}

// ---------------------------------------------------------------- profiles

pub async fn find_profile(db: &PgPool, id: Uuid) -> Result<Option<Value>, sqlx::Error> {
    db::opt(db::dynamic(format!("SELECT {PROFILE_COLS} FROM public.profiles WHERE id = $1")).bind(id), db).await
}

pub async fn find_profile_by_phone(db: &PgPool, phone: &str) -> Result<Option<Value>, sqlx::Error> {
    db::opt(db::dynamic(format!("SELECT {PROFILE_COLS} FROM public.profiles WHERE phone_number = $1")).bind(phone), db).await
}

fn filled(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !js_trim(s).is_empty())
}

fn positive(v: &Value) -> bool {
    v.as_i64().is_some_and(|n| n > 0)
}

fn member_profile_complete(p: &Value) -> bool {
    filled(&p["full_name"]) && positive(&p["birth_year"]) && filled(&p["branch"]) && positive(&p["generation"])
}

/// Onboarding finished with branch/generation deferred: name and birth year set, submitted once.
fn member_profile_deferred(p: &Value) -> bool {
    filled(&p["full_name"]) && positive(&p["birth_year"]) && !p["profile_completed_at"].is_null()
}

/// `pc` claim: admins/editors never go through member onboarding.
pub fn profile_complete_claim(p: &Value) -> bool {
    p["role"] != json!("member") || member_profile_complete(p) || member_profile_deferred(p)
}

// ---------------------------------------------------------------- passwords

/// bcrypt cost 10 with the `$2a$` tag (as GoTrue/pgcrypto wrote them).
pub async fn hash_password(plain: &str) -> Result<String, ApiError> {
    let plain = plain.to_string();
    tokio::task::spawn_blocking(move || bcrypt::hash_with_result(plain, 10).map(|parts| parts.format_for_version(bcrypt::Version::TwoA)))
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::internal)
}

/// Verification only; never rewrites or upgrades a stored hash.
pub async fn verify_password(plain: &str, hash: Option<&str>) -> bool {
    let Some(hash) = hash.filter(|h| !h.is_empty()).map(str::to_string) else { return false };
    let plain = plain.to_string();
    tokio::task::spawn_blocking(move || bcrypt::verify(plain, &hash).unwrap_or(false)).await.unwrap_or(false)
}

/// The only writer of `users.password_hash`: register, change, forgot/reset, admin reset.
pub async fn set_password(conn: &mut PgConnection, user_id: Uuid, plain: &str) -> Result<(), ApiError> {
    let hash = hash_password(plain).await?;
    sqlx::query("UPDATE public.users SET password_hash = $2, updated_at = $3 WHERE id = $1").bind(user_id).bind(hash).bind(now_ms()).execute(conn).await?;
    Ok(())
}

// ---------------------------------------------------------------- user creation

#[derive(Default)]
pub struct NewUser {
    pub email: String,
    pub password: String,
    pub user_metadata: Value,
    pub role: Option<String>,
    pub is_active: Option<bool>,
    pub email_confirmed: bool,
    pub phone_number: Option<String>,
    pub full_name: Option<String>,
    pub birth_year: Option<i64>,
    pub birth_month: Option<i64>,
    pub birth_day: Option<i64>,
    pub branch: Option<String>,
    pub generation: Option<i64>,
    pub address: Option<String>,
    pub profile_completed_at: Option<DateTime<Utc>>,
}

/// The first user ever is an active, confirmed admin; everyone else gets a profile with the
/// requested role (default member, active by default).
pub async fn create_user(db: &PgPool, input: NewUser) -> Result<Uuid, CreateError> {
    let mut tx = db.begin().await?;
    // serialize the "is this the first user?" decision across concurrent registrations
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('giapha.users.create'))").execute(&mut *tx).await?;
    let is_first: bool = sqlx::query("SELECT NOT EXISTS (SELECT 1 FROM public.users) AS first").fetch_one(&mut *tx).await?.try_get("first")?;
    let now = now_ms();
    let id: Uuid = sqlx::query(
        "INSERT INTO public.users (email, phone, email_confirmed_at, last_sign_in_at, user_metadata)
         VALUES ($1, NULL, $2, $3, $4) RETURNING id",
    )
    .bind(&input.email)
    .bind((is_first || input.email_confirmed).then_some(now))
    .bind(is_first.then_some(now))
    .bind(&input.user_metadata)
    .fetch_one(&mut *tx)
    .await?
    .try_get("id")?;
    set_password(&mut tx, id, &input.password).await.map_err(CreateError::Api)?;
    let role = if is_first { "admin".to_string() } else { input.role.unwrap_or_else(|| "member".into()) };
    sqlx::query(
        "INSERT INTO public.profiles (id, role, is_active, phone_number, phone_auth_expires_at, full_name, birth_year,
                                      birth_month, birth_day, branch, generation, address, profile_completed_at)
         VALUES ($1, $2::user_role_enum, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(id)
    .bind(role)
    .bind(if is_first { true } else { input.is_active.unwrap_or(true) })
    .bind(input.phone_number)
    .bind(input.full_name)
    .bind(input.birth_year.map(|n| n as i32))
    .bind(input.birth_month.map(|n| n as i32))
    .bind(input.birth_day.map(|n| n as i32))
    .bind(input.branch)
    .bind(input.generation.map(|n| n as i32))
    .bind(input.address)
    .bind(input.profile_completed_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

pub enum CreateError {
    Db(sqlx::Error),
    Api(ApiError),
}

impl From<sqlx::Error> for CreateError {
    fn from(e: sqlx::Error) -> Self {
        CreateError::Db(e)
    }
}

impl CreateError {
    /// Unique violations (phone or alias email already taken) become `conflict`.
    pub fn or_conflict(self, conflict: impl FnOnce() -> ApiError) -> ApiError {
        match self {
            CreateError::Db(e) if is_unique_violation(&e) => conflict(),
            CreateError::Db(e) => e.into(),
            CreateError::Api(e) => e,
        }
    }
}

// ---------------------------------------------------------------- admin routes

/// `v === null || v === undefined ? undefined : String(v)`
fn text(v: &Value) -> Option<String> {
    (!v.is_null()).then(|| js_to_string(v))
}

/// '' / missing -> `Ok(None)`, non-integer -> `Err(())`.
fn parse_optional_int(v: &Value) -> Result<Option<i64>, ()> {
    let Some(raw) = text(v).map(|t| js_trim(&t).to_string()).filter(|t| !t.is_empty()) else { return Ok(None) };
    util::js_integer(util::js_number(&Value::String(raw))).map(Some).ok_or(())
}

pub async fn list(rq: Rq) -> ApiResult {
    let rows = db::all(
        sqlx::query(
            "SELECT u.id, u.email, p.role, u.created_at, p.is_active, p.full_name, p.phone_number, p.branch, p.generation
               FROM public.users u LEFT JOIN public.profiles p ON p.id = u.id
              ORDER BY u.created_at DESC",
        ),
        &rq.st.db,
    )
    .await?;
    Ok(Reply::ok(Value::Array(rows)))
}

pub async fn create_phone_user(rq: Rq) -> ApiResult {
    let body = rq.body_or_empty();
    let advanced = text(&body["creation_mode"]).as_deref() == Some("advanced");
    let role = text(&body["role"]).filter(|r| !r.is_empty()).unwrap_or_else(|| "member".into());
    let is_active = body["is_active"] != json!(false) && text(&body["is_active"]).as_deref() != Some("false");
    let phone_input = text(&body["phone_number"]).filter(|p| !p.is_empty());

    if !ROLES.contains(&role.as_str()) {
        return Err(ApiError::bad_request("Vai trò không hợp lệ."));
    }
    let Some(phone_input) = phone_input else { return Err(ApiError::bad_request("Số điện thoại là bắt buộc.")) };
    let phone = crate::auth::normalize_vietnam_phone(&phone_input).map_err(ApiError::bad_request)?;

    let mut user = NewUser::default();
    if advanced {
        let trimmed = |v: &Value| text(v).map(|t| js_trim(&t).to_string()).filter(|t| !t.is_empty());
        let full_name = trimmed(&body["full_name"]);
        let birth_year = parse_optional_int(&body["birth_year"]);
        let birth_month = parse_optional_int(&body["birth_month"]);
        let birth_day = parse_optional_int(&body["birth_day"]);
        let branch = trimmed(&body["branch"]);
        let generation = parse_optional_int(&body["generation"]);

        if full_name.is_none() {
            return Err(ApiError::bad_request("Họ và tên là bắt buộc ở chế độ nâng cao."));
        }
        let birth_year = match birth_year {
            Ok(Some(y)) if (1900..=2100).contains(&y) => y,
            _ => return Err(ApiError::bad_request("Năm sinh không hợp lệ (1900-2100).")),
        };
        let birth_month = match birth_month {
            Ok(None) => None,
            Ok(Some(m)) if (1..=12).contains(&m) => Some(m),
            _ => return Err(ApiError::bad_request("Tháng sinh không hợp lệ (1-12).")),
        };
        if birth_day != Ok(None) && birth_month.is_none() {
            return Err(ApiError::bad_request("Cần nhập tháng nếu có ngày sinh."));
        }
        let birth_day = match birth_day {
            Ok(None) => None,
            Ok(Some(d)) if (1..=31).contains(&d) => Some(d),
            _ => return Err(ApiError::bad_request("Ngày sinh không hợp lệ (1-31).")),
        };
        if let (Some(d), Some(m)) = (birth_day, birth_month)
            && d > util::days_in_month(birth_year, m)
        {
            return Err(ApiError::bad_request("Ngày sinh không tồn tại trong tháng đã chọn."));
        }
        let Some(branch) = branch.filter(|b| is_allowed_branch(b)) else { return Err(ApiError::bad_request("Nhánh không hợp lệ.")) };
        let generation = match generation {
            Ok(Some(g)) if is_allowed_generation(g) => g,
            _ => return Err(ApiError::bad_request("Đời thứ không hợp lệ (1-15).")),
        };
        user = NewUser {
            full_name,
            birth_year: Some(birth_year),
            birth_month,
            birth_day,
            branch: Some(branch),
            generation: Some(generation),
            address: trimmed(&body["address"]),
            profile_completed_at: Some(now_ms()),
            ..user
        };
    }

    let db = &rq.st.db;
    if sqlx::query("SELECT 1 FROM public.profiles WHERE phone_number = $1").bind(&phone).fetch_optional(db).await?.is_some() {
        return Err(ApiError::new(409, "So dien thoai da ton tai."));
    }
    let email = crate::auth::otp_alias_email(&phone);
    if sqlx::query("SELECT 1 FROM public.users WHERE email = $1").bind(&email).fetch_optional(db).await?.is_some() {
        return Err(ApiError::new(409, "Tai khoan voi so dien thoai nay da ton tai."));
    }
    let id = create_user(
        db,
        NewUser {
            email,
            password: DEFAULT_RESET_PASSWORD.into(),
            email_confirmed: true,
            user_metadata: json!({ "phone_number": phone, "auth_method": "phone_password" }),
            role: Some(role),
            is_active: Some(is_active),
            phone_number: Some(phone),
            ..user
        },
    )
    .await
    .map_err(|e| e.or_conflict(|| ApiError::new(409, "So dien thoai da ton tai.")))?;
    Ok(Reply::created(json!({ "success": true, "id": id.to_string() })))
}

pub async fn set_role(rq: Rq) -> ApiResult {
    let target = uuid_param(&rq, "id")?;
    let role = rq.body.as_ref().and_then(|b| text(&b["role"])).filter(|r| ROLES.contains(&r.as_str()));
    let Some(role) = role else { return Err(ApiError::bad_request("Vai trò không hợp lệ.")) };
    let mut tx = rq.st.db.begin().await?;
    let updated = sqlx::query("UPDATE public.profiles SET role = $2::user_role_enum, updated_at = $3 WHERE id = $1")
        .bind(target)
        .bind(role)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
    if updated.rows_affected() == 0 {
        return Err(ApiError::not_found("User not found."));
    }
    crate::tokens::revoke_all_for_user(&mut *tx, target, "admin_role_change").await?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "success": true })))
}

/// Lock/unlock for PATCH /users/:id/active and /admin/login-history/users/:userId/lock|unlock.
/// No self (400); locking another admin is refused (403). The role check is the conditional update
/// itself; the admin_lock/admin_unlock audit row is written in the same transaction.
/// Self checks compare the id strings exactly as received, like the NestJS service did.
pub async fn set_active_for(rq: &Rq, param: &str, active: Option<bool>) -> Result<(), ApiError> {
    let target = uuid_param(rq, param)?;
    let Some(active) = active else { return Err(ApiError::bad_request("Trạng thái không hợp lệ.")) };
    let actor = db::parse_uuid(&rq.user().id).ok_or_else(|| ApiError::internal("actor id is not a uuid"))?;
    if rq.user().id == rq.param(param) {
        return Err(ApiError::bad_request("Không thể tự khóa tài khoản của bạn."));
    }
    let mut tx = rq.st.db.begin().await?;
    let updated = sqlx::query("UPDATE public.profiles SET is_active = $2, updated_at = $3 WHERE id = $1 AND ($2 OR role <> 'admin')")
        .bind(target)
        .bind(active)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
    if updated.rows_affected() == 0 {
        let exists = sqlx::query("SELECT 1 FROM public.profiles WHERE id = $1").bind(target).fetch_optional(&mut *tx).await?;
        return Err(match exists {
            None => ApiError::not_found("User not found."),
            Some(_) => ApiError::new(403, "Không thể khóa tài khoản quản trị viên khác. Hãy hạ vai trò trước."),
        });
    }
    crate::tokens::revoke_all_for_user(&mut *tx, target, "admin_set_active").await?;
    let phone = target_phone(&mut tx, target).await?.flatten();
    crate::login_audit::admin_action(&mut tx, if active { "admin_unlock" } else { "admin_lock" }, target, phone, actor, None).await?;
    tx.commit().await?;
    Ok(())
}

/// `Some(phone_number)` of an existing profile, `None` when the profile does not exist.
pub async fn target_phone(conn: &mut PgConnection, id: Uuid) -> Result<Option<Option<String>>, sqlx::Error> {
    let row = sqlx::query("SELECT phone_number FROM public.profiles WHERE id = $1").bind(id).fetch_optional(conn).await?;
    row.map(|r| r.try_get::<Option<String>, _>("phone_number")).transpose()
}

pub async fn set_active(rq: Rq) -> ApiResult {
    let active = rq.body.as_ref().and_then(|b| b["is_active"].as_bool());
    set_active_for(&rq, "id", active).await?;
    Ok(Reply::ok(json!({ "success": true })))
}

pub async fn reset_password(rq: Rq) -> ApiResult {
    let target = uuid_param(&rq, "id")?;
    if rq.user().id == rq.param("id") {
        return Err(ApiError::bad_request("Cannot reset your own password."));
    }
    let mut tx = rq.st.db.begin().await?;
    if sqlx::query("SELECT 1 FROM public.users WHERE id = $1").bind(target).fetch_optional(&mut *tx).await?.is_none() {
        return Err(ApiError::not_found("User not found."));
    }
    set_password(&mut tx, target, DEFAULT_RESET_PASSWORD).await?;
    crate::tokens::revoke_all_for_user(&mut *tx, target, "admin_reset_password").await?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "success": true })))
}

pub async fn remove(rq: Rq) -> ApiResult {
    let target = uuid_param(&rq, "id")?;
    if rq.user().id == rq.param("id") {
        return Err(ApiError::bad_request("Cannot delete yourself."));
    }
    let mut tx = rq.st.db.begin().await?;
    crate::tokens::revoke_all_for_user(&mut *tx, target, "admin_delete").await?;
    let deleted = match sqlx::query("DELETE FROM public.users WHERE id = $1").bind(target).execute(&mut *tx).await {
        Ok(r) => r.rows_affected(),
        Err(e) if is_fk_violation(&e) => {
            return Err(ApiError::new(409, "Không thể xoá người dùng vì vẫn còn bài viết hoặc sự kiện do người này tạo."));
        }
        Err(e) => return Err(e.into()),
    };
    if deleted == 0 {
        return Err(ApiError::not_found("User not found."));
    }
    tx.commit().await?;
    Ok(Reply::ok(json!({ "success": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_complete_claim_rules() {
        let member = |patch: Value| {
            let mut p = json!({ "role": "member", "full_name": null, "birth_year": null, "branch": null, "generation": null, "profile_completed_at": null });
            for (k, v) in patch.as_object().unwrap() {
                p[k] = v.clone();
            }
            p
        };
        assert!(profile_complete_claim(&json!({ "role": "admin" })));
        assert!(profile_complete_claim(&json!({ "role": "editor" })));
        assert!(!profile_complete_claim(&member(json!({}))));
        assert!(profile_complete_claim(&member(json!({ "full_name": "A", "birth_year": 1990, "branch": "Phái Ba", "generation": 3 }))));
        assert!(!profile_complete_claim(&member(json!({ "full_name": "  ", "birth_year": 1990, "branch": "Phái Ba", "generation": 3 }))));
        // deferred: branch/generation empty but submitted once
        assert!(profile_complete_claim(&member(json!({ "full_name": "A", "birth_year": 1990, "profile_completed_at": "2026-01-01T00:00:00.000Z" }))));
        assert!(!profile_complete_claim(&member(json!({ "full_name": "A", "birth_year": 1990 }))));
    }

    #[tokio::test]
    async fn password_hashes_use_2a_and_verify() {
        let hash = hash_password("135790").await.unwrap();
        assert!(hash.starts_with("$2a$10$"));
        assert!(verify_password("135790", Some(&hash)).await);
        assert!(!verify_password("135791", Some(&hash)).await);
        assert!(!verify_password("135790", None).await);
        assert!(!verify_password("135790", Some("not-a-hash")).await);
        assert!(!verify_password("135790", Some("")).await);
        let two_b = bcrypt::hash_with_result("123456", 10).unwrap().format_for_version(bcrypt::Version::TwoB);
        assert!(two_b.starts_with("$2b$10$"));
        assert!(verify_password("123456", Some(&two_b)).await);
        assert!(!verify_password("654321", Some(&two_b)).await);
    }

    #[test]
    fn optional_int_parsing() {
        assert_eq!(parse_optional_int(&json!("")), Ok(None));
        assert_eq!(parse_optional_int(&Value::Null), Ok(None));
        assert_eq!(parse_optional_int(&json!(" 12 ")), Ok(Some(12)));
        assert_eq!(parse_optional_int(&json!(1990)), Ok(Some(1990)));
        assert_eq!(parse_optional_int(&json!("1.5")), Err(()));
        assert_eq!(parse_optional_int(&json!("abc")), Err(()));
    }
}
