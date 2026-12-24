//! gp_at: HS256 JWT `{sub, role, pc, sid, iat, exp}` signed with JWT_ACCESS_SECRET (the frontend
//! proxy verifies it locally). gp_rt: opaque 32-byte token; only its sha256 is stored.
//! Rotation: the row is locked with SELECT ... FOR UPDATE; first use rotates; a reuse within
//! REFRESH_REUSE_GRACE_SECONDS mints a sibling in the same family; a later reuse revokes the family.
//! Chat grant: HS256 JWT signed with CHAT_GRANT_SECRET, scope `chat:upsert`.

use chrono::{DateTime, Duration, Utc};
use serde_json::{Value, json};
use sqlx::{PgExecutor, PgPool, Row};
use uuid::Uuid;

use crate::config::Config;
use crate::util::{b64_lenient, b64url, hmac_sha256, now_ms, random_bytes, sha256_hex, timing_safe_eq};

pub const CHAT_GRANT_SCOPE: &str = "chat:upsert";
const JWT_HEADER: &str = r#"{"alg":"HS256","typ":"JWT"}"#;

pub struct AccessClaims {
    pub sub: String,
    pub role: String,
    pub pc: Value,
    pub sid: String,
}

#[derive(Clone, Debug)]
pub struct GrantClaims {
    pub sub: String,
    pub session_id: Option<String>,
}

fn sign(secret: &str, payload: &Value) -> String {
    let head = b64url(JWT_HEADER.as_bytes());
    let body = b64url(crate::util::json_string(payload).as_bytes());
    let sig = b64url(&hmac_sha256(secret.as_bytes(), format!("{head}.{body}").as_bytes()));
    format!("{head}.{body}.{sig}")
}

/// The payload of a well-formed, correctly signed, unexpired HS256 token; `None` otherwise.
fn verify(secret: &str, token: &str, now_seconds: i64) -> Option<Value> {
    let parts: Vec<&str> = token.split('.').collect();
    let [h, p, s] = parts.as_slice() else { return None };
    let header: Value = serde_json::from_str(&String::from_utf8_lossy(&b64_lenient(h))).ok()?;
    if header.get("alg").and_then(Value::as_str) != Some("HS256") {
        return None;
    }
    let expected = hmac_sha256(secret.as_bytes(), format!("{h}.{p}").as_bytes());
    if !timing_safe_eq(&b64_lenient(s), &expected) {
        return None;
    }
    let claims: Value = serde_json::from_str(&String::from_utf8_lossy(&b64_lenient(p))).ok()?;
    if !claims.is_object() || !claims["sub"].is_string() {
        return None;
    }
    let exp = claims["exp"].as_f64()?;
    (exp > now_seconds as f64).then_some(claims)
}

pub fn sign_access(cfg: &Config, sub: &str, role: &str, pc: bool, sid: &str) -> String {
    let iat = Utc::now().timestamp();
    sign(&cfg.jwt_access_secret, &json!({ "sub": sub, "role": role, "pc": pc, "sid": sid, "iat": iat, "exp": iat + cfg.jwt_access_ttl_seconds }))
}

pub fn verify_access(cfg: &Config, token: &str) -> Option<AccessClaims> {
    let claims = verify(&cfg.jwt_access_secret, token, Utc::now().timestamp())?;
    Some(AccessClaims {
        sub: claims["sub"].as_str()?.to_string(),
        sid: claims["sid"].as_str()?.to_string(),
        role: claims["role"].as_str().unwrap_or_default().to_string(),
        pc: claims.get("pc").cloned().unwrap_or(Value::Null),
    })
}

/// `{ grant, expiresAt }` for the signed-in user (optionally bound to one session).
pub fn sign_grant(cfg: &Config, sub: &str, session_id: Option<&str>) -> (String, String) {
    let iat = Utc::now().timestamp();
    let exp = iat + cfg.chat_grant_ttl_seconds;
    let mut claims = json!({ "scope": CHAT_GRANT_SCOPE, "sub": sub });
    if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
        claims["sessionId"] = json!(sid);
    }
    claims["iat"] = json!(iat);
    claims["exp"] = json!(exp);
    let expires_at = DateTime::from_timestamp(exp, 0).map(|d| crate::util::iso(&d)).unwrap_or_default();
    (sign(&cfg.chat_grant_secret, &claims), expires_at)
}

pub fn verify_grant(cfg: &Config, token: &str) -> Option<GrantClaims> {
    let claims = verify(&cfg.chat_grant_secret, token, Utc::now().timestamp())?;
    if claims["scope"].as_str() != Some(CHAT_GRANT_SCOPE) {
        return None;
    }
    let session_id = match claims.get("sessionId") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return None,
    };
    Some(GrantClaims { sub: claims["sub"].as_str()?.to_string(), session_id })
}

// ---------------------------------------------------------------- refresh tokens

#[derive(Clone, Default)]
pub struct Meta {
    pub user_agent: Option<String>,
    pub ip: Option<String>,
}

pub struct IssuedRefresh {
    pub token: String,
    pub id: Uuid,
    pub family_id: Uuid,
    pub user_id: Uuid,
}

pub enum Rotation {
    Rotated(IssuedRefresh),
    Sibling(IssuedRefresh),
    NotFound,
    Revoked,
    Expired,
    ReuseDetected,
}

/// `String.prototype.slice(0, n)` (UTF-16 code units).
pub fn js_slice(s: &str, n: usize) -> String {
    if s.len() <= n {
        return s.to_string();
    }
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

async fn mint<'e>(
    ex: impl PgExecutor<'e>,
    cfg: &Config,
    user_id: Uuid,
    family_id: Uuid,
    parent_id: Option<Uuid>,
    meta: &Meta,
) -> Result<IssuedRefresh, sqlx::Error> {
    let token = b64url(&random_bytes(32));
    let row = sqlx::query(
        "INSERT INTO public.refresh_tokens (user_id, family_id, parent_id, token_hash, expires_at, user_agent, ip)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(user_id)
    .bind(family_id)
    .bind(parent_id)
    .bind(sha256_hex(&token))
    .bind(now_ms() + Duration::days(cfg.refresh_ttl_days))
    .bind(meta.user_agent.as_deref().map(|ua| js_slice(ua, 512)))
    .bind(meta.ip.as_deref())
    .fetch_one(ex)
    .await?;
    Ok(IssuedRefresh { token, id: row.try_get("id")?, family_id, user_id })
}

/// Starts a new family (login).
pub async fn issue_refresh<'e>(ex: impl PgExecutor<'e>, cfg: &Config, user_id: Uuid, meta: &Meta) -> Result<IssuedRefresh, sqlx::Error> {
    mint(ex, cfg, user_id, Uuid::new_v4(), None, meta).await
}

pub async fn rotate(db: &PgPool, cfg: &Config, raw: &str, meta: &Meta) -> Result<Rotation, sqlx::Error> {
    let mut tx = db.begin().await?;
    let row = sqlx::query(
        "SELECT id, user_id, family_id, expires_at, rotated_at, revoked_at
           FROM public.refresh_tokens WHERE token_hash = $1 FOR UPDATE",
    )
    .bind(sha256_hex(raw))
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Ok(Rotation::NotFound) };
    let (id, user_id, family_id): (Uuid, Uuid, Uuid) = (row.try_get("id")?, row.try_get("user_id")?, row.try_get("family_id")?);
    let expires_at: DateTime<Utc> = row.try_get("expires_at")?;
    let rotated_at: Option<DateTime<Utc>> = row.try_get("rotated_at")?;
    let revoked_at: Option<DateTime<Utc>> = row.try_get("revoked_at")?;
    if revoked_at.is_some() {
        return Ok(Rotation::Revoked);
    }
    let now = now_ms();
    if expires_at.timestamp_millis() <= now.timestamp_millis() {
        return Ok(Rotation::Expired);
    }
    let result = match rotated_at {
        None => {
            let child = mint(&mut *tx, cfg, user_id, family_id, Some(id), meta).await?;
            sqlx::query("UPDATE public.refresh_tokens SET rotated_at = $2, replaced_by_id = $3 WHERE id = $1")
                .bind(id)
                .bind(now_ms())
                .bind(child.id)
                .execute(&mut *tx)
                .await?;
            Rotation::Rotated(child)
        }
        // a concurrent/retried refresh inside the grace window gets a sibling, not a logout
        Some(rotated) if now.timestamp_millis() - rotated.timestamp_millis() <= cfg.refresh_reuse_grace_seconds * 1000 => {
            Rotation::Sibling(mint(&mut *tx, cfg, user_id, family_id, Some(id), meta).await?)
        }
        Some(_) => {
            revoke_family(&mut *tx, family_id, "reuse_detected", None, false).await?;
            Rotation::ReuseDetected
        }
    };
    tx.commit().await?;
    if matches!(result, Rotation::ReuseDetected) {
        tracing::warn!(target: "auth", "{}", json!({ "event": "refresh.reuse_detected", "familyId": family_id.to_string() }));
    }
    Ok(result)
}

/// `user_id` scopes the revoke to that user's family (a foreign family -> 0);
/// `unexpired_only` ignores already-expired tokens (a dead family -> 0).
pub async fn revoke_family<'e>(
    ex: impl PgExecutor<'e>,
    family_id: Uuid,
    reason: &str,
    user_id: Option<Uuid>,
    unexpired_only: bool,
) -> Result<u64, sqlx::Error> {
    let now = now_ms();
    let r = sqlx::query(
        "UPDATE public.refresh_tokens SET revoked_at = $2, revoked_reason = $3
          WHERE family_id = $1 AND revoked_at IS NULL
            AND ($4::uuid IS NULL OR user_id = $4)
            AND (NOT $5 OR expires_at > $2)",
    )
    .bind(family_id)
    .bind(now)
    .bind(reason)
    .bind(user_id)
    .bind(unexpired_only)
    .execute(ex)
    .await?;
    Ok(r.rows_affected())
}

/// For admin role/active/reset/delete changes and password changes.
pub async fn revoke_all_for_user<'e>(ex: impl PgExecutor<'e>, user_id: Uuid, reason: &str) -> Result<u64, sqlx::Error> {
    let r = sqlx::query("UPDATE public.refresh_tokens SET revoked_at = $2, revoked_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL")
        .bind(user_id)
        .bind(now_ms())
        .bind(reason)
        .execute(ex)
        .await?;
    Ok(r.rows_affected())
}

pub async fn find_family_by_token(db: &PgPool, raw: &str) -> Result<Option<Uuid>, sqlx::Error> {
    let row = sqlx::query("SELECT family_id FROM public.refresh_tokens WHERE token_hash = $1").bind(sha256_hex(raw)).fetch_optional(db).await?;
    row.map(|r| r.try_get("family_id")).transpose()
}

/// A session is live while its family has at least one unrevoked, unexpired token.
pub async fn is_family_live(db: &PgPool, family_id: &str) -> Result<bool, sqlx::Error> {
    let Ok(family) = Uuid::parse_str(family_id) else { return Ok(false) };
    let row = sqlx::query(
        "SELECT EXISTS (SELECT 1 FROM public.refresh_tokens
                         WHERE family_id = $1 AND revoked_at IS NULL AND expires_at > $2) AS live",
    )
    .bind(family)
    .bind(now_ms())
    .fetch_one(db)
    .await?;
    row.try_get("live")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Config {
        let mut vars = std::collections::HashMap::new();
        for (k, v) in [
            ("DATABASE_URL", "postgresql://u:p@localhost:5432/db"),
            ("JWT_ACCESS_SECRET", "test-access-secret-0123456789abcdef-0123456789"),
            ("CHAT_GRANT_SECRET", "test-grant-secret-0123456789abcdef-0123456789"),
            ("OTP_CODE_SALT", "salt"),
        ] {
            vars.insert(k.to_string(), v.to_string());
        }
        Config::from_map(&vars).expect("valid test config")
    }

    #[test]
    fn access_token_round_trip() {
        let cfg = cfg();
        let token = sign_access(&cfg, "user-1", "admin", true, "family-1");
        assert!(token.starts_with("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."));
        let claims = verify_access(&cfg, &token).expect("valid token");
        assert_eq!((claims.sub.as_str(), claims.role.as_str(), claims.sid.as_str()), ("user-1", "admin", "family-1"));
        assert_eq!(claims.pc, json!(true));
    }

    #[test]
    fn access_token_matches_node_signature() {
        // signed by the NestJS TokenService with the same secret
        let cfg = cfg();
        let payload = json!({ "sub": "u", "role": "member", "pc": false, "sid": "s", "iat": 1, "exp": 9_999_999_999i64 });
        let token = sign(&cfg.jwt_access_secret, &payload);
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts[1], "eyJzdWIiOiJ1Iiwicm9sZSI6Im1lbWJlciIsInBjIjpmYWxzZSwic2lkIjoicyIsImlhdCI6MSwiZXhwIjo5OTk5OTk5OTk5fQ");
        assert!(verify_access(&cfg, &token).is_some());
    }

    #[test]
    fn rejects_forged_expired_and_malformed_tokens() {
        let cfg = cfg();
        let good = sign_access(&cfg, "u", "member", false, "s");
        // tamper with the payload: the signature no longer matches
        let parts: Vec<&str> = good.split('.').collect();
        let forged_payload = b64url(br#"{"sub":"u","role":"admin","pc":true,"sid":"s","exp":9999999999}"#);
        assert!(verify_access(&cfg, &format!("{}.{forged_payload}.{}", parts[0], parts[2])).is_none());
        assert!(verify_access(&cfg, "a.b").is_none());
        assert!(verify_access(&cfg, "").is_none());
        let expired = sign(&cfg.jwt_access_secret, &json!({ "sub": "u", "sid": "s", "exp": 1 }));
        assert!(verify_access(&cfg, &expired).is_none());
        let no_sid = sign(&cfg.jwt_access_secret, &json!({ "sub": "u", "exp": 9_999_999_999i64 }));
        assert!(verify_access(&cfg, &no_sid).is_none());
        // alg other than HS256
        let none_alg = format!("{}.{}.", b64url(br#"{"alg":"none"}"#), b64url(br#"{"sub":"u","sid":"s","exp":9999999999}"#));
        assert!(verify_access(&cfg, &none_alg).is_none());
        // a token signed with another key
        let other = sign("another-secret-another-secret-another", &json!({ "sub": "u", "sid": "s", "exp": 9_999_999_999i64 }));
        assert!(verify_access(&cfg, &other).is_none());
    }

    #[test]
    fn grant_and_access_tokens_are_not_interchangeable() {
        let cfg = cfg();
        let (grant, expires_at) = sign_grant(&cfg, "user-1", Some("session-1"));
        assert!(expires_at.ends_with(".000Z"));
        let claims = verify_grant(&cfg, &grant).expect("valid grant");
        assert_eq!(claims.sub, "user-1");
        assert_eq!(claims.session_id.as_deref(), Some("session-1"));
        assert!(verify_access(&cfg, &grant).is_none());
        assert!(verify_grant(&cfg, &sign_access(&cfg, "u", "admin", true, "s")).is_none());
        // right key, wrong scope
        let wrong_scope = sign(&cfg.chat_grant_secret, &json!({ "scope": "other", "sub": "u", "exp": 9_999_999_999i64 }));
        assert!(verify_grant(&cfg, &wrong_scope).is_none());
        let (unbound, _) = sign_grant(&cfg, "user-1", None);
        assert_eq!(verify_grant(&cfg, &unbound).expect("valid").session_id, None);
    }

    #[test]
    fn slices_by_utf16_units() {
        assert_eq!(js_slice("abc", 2), "ab");
        assert_eq!(js_slice("abc", 5), "abc");
    }
}
