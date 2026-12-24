//! Admin login history (`/v1/admin/login-history`): the feed over login_events, one account's
//! live sessions + recent events, and the session actions (revoke one / revoke all, lock/unlock).
//! Rows without a user_id (OTP challenge or rate-limit failures, account-less attempts) are
//! resolved at read time by phone. token_hash is never selected.

use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq, int_query};
use crate::users::{self, uuid_param};
use crate::util::{digits, js_trim};

const TZ: &str = "Asia/Ho_Chi_Minh";
const DETAIL_EVENTS: i64 = 20;
/// Name-search id cap.
const NAME_IDS_CAP: usize = 200;
const RESULT_FILTERS: [&str; 3] = ["success", "failed", "admin"];

const SELECT_EVENTS: &str = r#"
    SELECT e.id, e.created_at AS "createdAt", e.event_type AS "eventType", e.method,
           e.failure_reason AS "failureReason", e.dropped_count AS "droppedCount", e.ip,
           e.user_agent AS "userAgent", e.phone_number AS "phoneNumber", e.family_id AS "familyId",
           COALESCE(e.user_id, pp.id) AS uid, COALESCE(p.full_name, pp.full_name) AS uname,
           COALESCE(p.phone_number, pp.phone_number) AS uphone,
           e.actor_id AS aid, a.full_name AS aname
      FROM public.login_events e
      LEFT JOIN public.profiles p ON p.id = e.user_id
      LEFT JOIN public.profiles pp ON e.user_id IS NULL AND pp.phone_number = e.phone_number
      LEFT JOIN public.profiles a ON a.id = e.actor_id
"#;
const ORDER_EVENTS: &str = " ORDER BY e.created_at DESC, e.id DESC OFFSET ";

/// Folds the joined `uid/uname/uphone/aid/aname` columns into `user` / `actor` objects.
fn to_row(mut e: Value) -> Value {
    let o = e.as_object_mut().expect("event rows are objects");
    let mut take = |k: &str| o.shift_remove(k).unwrap_or(Value::Null);
    let (uid, uname, uphone, aid, aname) = (take("uid"), take("uname"), take("uphone"), take("aid"), take("aname"));
    o.insert("user".into(), if uid.is_null() { Value::Null } else { json!({ "id": uid, "fullName": uname, "phone": uphone }) });
    o.insert("actor".into(), if aid.is_null() { Value::Null } else { json!({ "id": aid, "fullName": aname }) });
    e
}

async fn select_events(db: &PgPool, mut qb: QueryBuilder<Postgres>, offset: i64, limit: i64) -> Result<Vec<Value>, sqlx::Error> {
    qb.push(ORDER_EVENTS).push_bind(offset).push(" LIMIT ").push_bind(limit);
    let rows = qb.build().fetch_all(db).await?;
    Ok(db::rows_json(&rows))
}

/// Optional `YYYY-MM-DD` (a real calendar date); anything else -> 400.
fn date_query(raw: Option<&str>, name: &str) -> Result<Option<String>, ApiError> {
    let Some(raw) = raw.filter(|r| !r.is_empty()) else { return Ok(None) };
    let shaped = raw.len() == 10 && raw.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    if shaped && chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d").is_ok() {
        return Ok(Some(raw.to_string()));
    }
    Err(ApiError::bad_request(format!("Tham số {name} không hợp lệ.")))
}

/// A domestic `0xxx` term also matches the stored `+84xxx` form (`84xxx` substring).
pub fn phone_digit_variants(d: &str) -> Vec<String> {
    match d.strip_prefix('0') {
        Some(rest) => vec![d.to_string(), format!("84{rest}")],
        None => vec![d.to_string()],
    }
}

pub async fn events(rq: Rq) -> ApiResult {
    let result = rq.q("result").filter(|r| !r.is_empty());
    if result.is_some_and(|r| !RESULT_FILTERS.contains(&r)) {
        return Err(ApiError::bad_request("Tham số result không hợp lệ."));
    }
    let from = date_query(rq.q("from"), "from")?;
    let to = date_query(rq.q("to"), "to")?;
    let offset = int_query(rq.q("offset"), 0, 0, 9_007_199_254_740_991, "offset")?;
    let limit = int_query(rq.q("limit"), 50, 1, 100, "limit")?;
    let db = &rq.st.db;

    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(SELECT_EVENTS);
    qb.push(" WHERE TRUE");
    let mut truncated = false;

    let term = js_trim(rq.q("search").unwrap_or(""));
    if !term.is_empty() {
        let term_digits = digits(term);
        let has_letters = crate::util::has_letter(term);
        if !has_letters && term_digits.len() < 3 {
            return Err(ApiError::bad_request("Từ khóa tìm kiếm quá ngắn."));
        }
        let variants = if term_digits.len() >= 3 { phone_digit_variants(&term_digits) } else { vec![] };
        let mut ids: Vec<Uuid> = vec![];
        if has_letters {
            let found = sqlx::query(
                "SELECT id FROM public.profiles
                  WHERE public.f_name_search_norm($1) <> ''
                    AND public.f_name_search_norm(full_name) LIKE '%' || public.f_name_search_norm($1) || '%'
                  ORDER BY id
                  LIMIT $2",
            )
            .bind(term)
            .bind(NAME_IDS_CAP as i64 + 1)
            .fetch_all(db)
            .await?;
            truncated = found.len() > NAME_IDS_CAP;
            ids = found.iter().take(NAME_IDS_CAP).map(|r| r.try_get("id")).collect::<Result<_, _>>()?;
        }
        if variants.is_empty() && ids.is_empty() {
            return Ok(Reply::ok(json!({ "items": [], "nextOffset": null, "truncated": truncated })));
        }
        qb.push(" AND (FALSE");
        for v in variants {
            qb.push(" OR e.phone_number LIKE ").push_bind(format!("%{v}%"));
        }
        if !ids.is_empty() {
            qb.push(" OR e.user_id = ANY(").push_bind(ids.clone()).push("::uuid[])");
            qb.push(" OR (e.user_id IS NULL AND e.phone_number IN (SELECT phone_number FROM public.profiles WHERE id = ANY(")
                .push_bind(ids)
                .push("::uuid[])))");
        }
        qb.push(")");
    }

    match result {
        Some("success") => qb.push(" AND e.event_type = 'login_success'"),
        Some("failed") => qb.push(" AND e.event_type = 'login_failed'"),
        Some("admin") => qb.push(" AND e.event_type IN ('admin_revoke_session', 'admin_revoke_all', 'admin_lock', 'admin_unlock')"),
        _ => &mut qb,
    };
    if let Some(from) = from {
        qb.push(" AND e.created_at >= (").push_bind(from).push("::date::timestamp AT TIME ZONE ").push_bind(TZ).push(")");
    }
    if let Some(to) = to {
        qb.push(" AND e.created_at < ((").push_bind(to).push("::date + 1)::timestamp AT TIME ZONE ").push_bind(TZ).push(")");
    }

    let mut rows = select_events(db, qb, offset, limit + 1).await?;
    let has_more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    Ok(Reply::ok(json!({
        "items": rows.into_iter().map(to_row).collect::<Vec<_>>(),
        "nextOffset": if has_more { json!(offset + limit) } else { Value::Null },
        "truncated": truncated,
    })))
}

pub async fn detail(rq: Rq) -> ApiResult {
    let user_id = uuid_param(&rq, "userId")?;
    let db = &rq.st.db;
    let profile = db::opt(
        sqlx::query(
            r#"SELECT p.id, p.full_name AS "fullName", p.phone_number AS phone, p.role, p.is_active AS "isActive",
                      u.last_sign_in_at AS "lastSignInAt"
                 FROM public.profiles p JOIN public.users u ON u.id = p.id WHERE p.id = $1"#,
        )
        .bind(user_id),
        db,
    )
    .await?;
    let Some(profile) = profile else { return Err(ApiError::not_found("User not found.")) };

    let mut sessions = db::all(
        sqlx::query(
            r#"SELECT family_id AS "familyId", min(created_at) AS "loginAt", max(created_at) AS "lastActiveAt",
                      (array_agg(ip ORDER BY created_at DESC))[1] AS ip,
                      (array_agg(user_agent ORDER BY created_at DESC))[1] AS "userAgent"
                 FROM public.refresh_tokens
                WHERE user_id = $1
                GROUP BY family_id
               HAVING bool_or(revoked_at IS NULL AND expires_at > now())
                ORDER BY max(created_at) DESC"#,
        )
        .bind(user_id),
        db,
    )
    .await?;
    for s in &mut sessions {
        s["isCurrent"] = json!(s["familyId"].as_str() == Some(rq.user().sid.as_str()));
    }

    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(SELECT_EVENTS);
    qb.push(" WHERE (e.user_id = ").push_bind(user_id).push(" OR (e.user_id IS NULL AND e.phone_number = ");
    qb.push_bind(profile["phone"].as_str().map(str::to_string)).push("))");
    let events = select_events(db, qb, 0, DETAIL_EVENTS).await?;

    Ok(Reply::ok(json!({
        "user": profile,
        "sessions": sessions,
        "events": events.into_iter().map(to_row).collect::<Vec<_>>(),
    })))
}

fn actor_id(rq: &Rq) -> Result<Uuid, ApiError> {
    db::parse_uuid(&rq.user().id).ok_or_else(|| ApiError::internal("actor id is not a uuid"))
}

/// Revokes one live family of the user; a foreign, unknown, revoked or expired family -> 404, no audit row.
pub async fn revoke_session(rq: Rq) -> ApiResult {
    let user_id = uuid_param(&rq, "userId")?;
    let family_id = uuid_param(&rq, "familyId")?;
    let actor = actor_id(&rq)?;
    let mut tx = rq.st.db.begin().await?;
    let revoked = crate::tokens::revoke_family(&mut *tx, family_id, "admin_revoke", Some(user_id), true).await?;
    if revoked == 0 {
        return Err(ApiError::not_found("Session not found."));
    }
    let phone = users::target_phone(&mut tx, user_id).await?.flatten();
    crate::login_audit::admin_action(&mut tx, "admin_revoke_session", user_id, phone, actor, Some(family_id)).await?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "revoked": revoked, "isSelf": rq.param("familyId") == rq.user().sid })))
}

/// Revokes every family of an existing user; audited even when nothing was live.
pub async fn revoke_all(rq: Rq) -> ApiResult {
    let user_id = uuid_param(&rq, "userId")?;
    let actor = actor_id(&rq)?;
    let mut tx = rq.st.db.begin().await?;
    let Some(phone) = users::target_phone(&mut tx, user_id).await? else { return Err(ApiError::not_found("User not found.")) };
    let revoked = crate::tokens::revoke_all_for_user(&mut *tx, user_id, "admin_revoke_all").await?;
    crate::login_audit::admin_action(&mut tx, "admin_revoke_all", user_id, phone, actor, None).await?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "revoked": revoked, "isSelf": rq.param("userId") == rq.user().id })))
}

pub async fn lock(rq: Rq) -> ApiResult {
    users::set_active_for(&rq, "userId", Some(false)).await?;
    Ok(Reply::ok(json!({ "success": true })))
}

pub async fn unlock(rq: Rq) -> ApiResult {
    users::set_active_for(&rq, "userId", Some(true)).await?;
    Ok(Reply::ok(json!({ "success": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_query_accepts_only_real_calendar_dates() {
        assert_eq!(date_query(None, "from").unwrap(), None);
        assert_eq!(date_query(Some(""), "from").unwrap(), None);
        assert_eq!(date_query(Some("2026-02-28"), "from").unwrap().as_deref(), Some("2026-02-28"));
        assert!(date_query(Some("2026-02-30"), "from").is_err());
        assert!(date_query(Some("2026-2-3"), "from").is_err());
        assert!(date_query(Some("20260203"), "to").is_err());
    }

    #[test]
    fn domestic_phone_terms_also_match_the_e164_form() {
        assert_eq!(phone_digit_variants("0900"), vec!["0900", "84900"]);
        assert_eq!(phone_digit_variants("900"), vec!["900"]);
    }

    #[test]
    fn joined_columns_fold_into_user_and_actor() {
        let row = to_row(json!({ "id": "e", "uid": "u", "uname": "N", "uphone": "+84", "aid": null, "aname": null }));
        assert_eq!(row, json!({ "id": "e", "user": { "id": "u", "fullName": "N", "phone": "+84" }, "actor": null }));
    }
}
