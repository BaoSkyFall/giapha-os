//! Admin-only view over every member's AI chat sessions (`/v1/admin/chat-history`) plus AI usage
//! stats. Owner routes stay in `chat_sessions`.

use chrono::{Days, NaiveDate};
use serde_json::{Map, Value, json};
use sqlx::{PgPool, Postgres, QueryBuilder};

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq, int_query, json_body};
use crate::login_history::phone_digit_variants;
use crate::structured::{answer_mode, parse_structured};
use crate::users::uuid_param;
use crate::util::{digits, js_date_parse, js_trim};

const STATS_DAYS: [i64; 3] = [7, 30, 90];

/// Every `role:"user"` message of every session with its parsed timestamp and the local
/// (Asia/Ho_Chi_Minh) time. Non-array `messages`, non-object elements and missing/invalid
/// timestamps are skipped instead of failing the cast.
const QUESTIONS: &str = "
  SELECT x.session_id, x.user_id, x.content, x.ts, x.ts AT TIME ZONE 'Asia/Ho_Chi_Minh' AS local_ts,
         (x.ts AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS local_date
    FROM (
      SELECT s.id AS session_id, s.user_id, m.elem->>'content' AS content,
             CASE WHEN pg_input_is_valid(m.elem->>'timestamp', 'timestamptz')
                  THEN (m.elem->>'timestamp')::timestamptz END AS ts
        FROM public.chat_sessions s
       CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(s.messages) = 'array' THEN s.messages ELSE '[]'::jsonb END) AS m(elem)
       WHERE jsonb_typeof(m.elem) = 'object' AND m.elem->>'role' = 'user'
    ) x
   WHERE x.ts IS NOT NULL AND isfinite(x.ts)";

const MEMBER_SELECT: &str = r#"
  SELECT s.user_id AS "userId", p.full_name AS "fullName",
         COALESCE(p.phone_number, u.phone) AS phone,
         count(*)::int AS "sessionCount", max(s.updated_at) AS "lastChatAt"
    FROM public.chat_sessions s
    JOIN public.users u ON u.id = s.user_id
    LEFT JOIN public.profiles p ON p.id = s.user_id"#;
const MEMBER_GROUP: &str = "
   GROUP BY s.user_id, p.full_name, p.phone_number, u.phone
   ORDER BY max(s.updated_at) DESC, s.user_id
  OFFSET ";

/// Name (accent/case-insensitive) OR phone digits (0xxx also matches stored +84xxx).
fn push_member_filter(qb: &mut QueryBuilder<Postgres>, search: &str) {
    let term = js_trim(search);
    if term.is_empty() {
        return;
    }
    qb.push(" WHERE ((public.f_name_search_norm(").push_bind(term.to_string());
    qb.push(") <> '' AND public.f_name_search_norm(p.full_name) LIKE '%' || public.f_name_search_norm(").push_bind(term.to_string());
    qb.push(") || '%')");
    let d = digits(term);
    if !d.is_empty() {
        for v in phone_digit_variants(&d) {
            qb.push(" OR regexp_replace(COALESCE(p.phone_number, u.phone, ''), '[^0-9]', '', 'g') LIKE ").push_bind(format!("%{v}%"));
        }
    }
    qb.push(")");
}

pub async fn members(rq: Rq) -> ApiResult {
    // a repeated ?search= is an array in Express, which the handler treated as no search
    let search = if rq.query.iter().filter(|(k, _)| k == "search").count() == 1 { rq.q("search").unwrap_or("") } else { "" };
    let offset = int_query(rq.q("offset"), 0, 0, 9_007_199_254_740_991, "offset")?;
    let limit = int_query(rq.q("limit"), 50, 1, 100, "limit")?;
    let db = &rq.st.db;

    let mut qb = QueryBuilder::new(MEMBER_SELECT);
    push_member_filter(&mut qb, search);
    qb.push(MEMBER_GROUP).push_bind(offset).push(" LIMIT ").push_bind(limit);
    let items = db::rows_json(&qb.build().fetch_all(db).await?);

    let mut count = QueryBuilder::new(
        "SELECT count(DISTINCT s.user_id)::int AS total
           FROM public.chat_sessions s
           JOIN public.users u ON u.id = s.user_id
           LEFT JOIN public.profiles p ON p.id = s.user_id",
    );
    push_member_filter(&mut count, search);
    let total: i32 = count.build_query_scalar().fetch_one(db).await?;

    let next = offset + items.len() as i64;
    let next_offset = if next < total as i64 { json!(next) } else { Value::Null };
    Ok(Reply::ok(json!({ "items": items, "total": total, "nextOffset": next_offset })))
}

pub async fn member_sessions(rq: Rq) -> ApiResult {
    let user_id = uuid_param(&rq, "userId")?;
    let db = &rq.st.db;
    let mut qb = QueryBuilder::new(MEMBER_SELECT);
    qb.push(" WHERE s.user_id = ").push_bind(user_id).push(MEMBER_GROUP).push("0 LIMIT 1");
    let member = qb.build().fetch_optional(db).await?.as_ref().map(db::row_json).ok_or_else(|| ApiError::not_found("Member not found"))?;
    let sql = r#"
      SELECT id, title,
             (CASE WHEN jsonb_typeof(messages) = 'array' THEN jsonb_array_length(messages) ELSE 0 END)::int
               AS "messageCount",
             created_at AS "createdAt", updated_at AS "updatedAt"
        FROM public.chat_sessions
       WHERE user_id = $1
       ORDER BY updated_at DESC, id"#;
    let sessions = db::all(sqlx::query(sql).bind(user_id), db).await?;
    Ok(Reply::ok(json!({ "member": member, "sessions": sessions })))
}

/// Owner writes accept any element shape: normalise so the admin viewer can always render.
/// `structured` is passed through only if it still re-parses with the shared contract.
fn view_message(m: &Map<String, Value>) -> Value {
    let role = if m.get("role").and_then(Value::as_str) == Some("user") { "user" } else { "assistant" };
    let content = match m.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "\"\"".to_string(),
        Some(other) => json_body(other),
    };
    let timestamp = m.get("timestamp").and_then(Value::as_str).filter(|t| js_date_parse(t).is_some());
    let mut out = Map::new();
    out.insert("role".into(), json!(role));
    out.insert("content".into(), json!(content));
    out.insert("timestamp".into(), json!(timestamp));
    if let Some(mode) = m.get("mode").filter(|mode| answer_mode().is_valid(Some(mode))) {
        out.insert("mode".into(), mode.clone());
    }
    if role == "assistant"
        && let Some(structured) = parse_structured(m.get("structured"))
    {
        out.insert("structured".into(), structured);
    }
    Value::Object(out)
}

pub async fn session(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let sql = "SELECT s.id, s.title, s.messages, s.created_at, s.updated_at, s.user_id, u.phone,
                      p.full_name, p.phone_number
                 FROM public.chat_sessions s
                 JOIN public.users u ON u.id = s.user_id
                 LEFT JOIN public.profiles p ON p.id = s.user_id
                WHERE s.id = $1";
    let row = db::opt(sqlx::query(sql).bind(id), &rq.st.db).await?.ok_or_else(|| ApiError::not_found("Session not found"))?;
    let messages: Vec<Value> = row["messages"].as_array().into_iter().flatten().filter_map(Value::as_object).map(view_message).collect();
    let phone = if row["phone_number"].is_null() { &row["phone"] } else { &row["phone_number"] };
    Ok(Reply::ok(json!({
        "id": row["id"],
        "title": row["title"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "messages": messages,
        "owner": { "userId": row["user_id"], "fullName": row["full_name"], "phone": phone },
    })))
}

pub async fn remove(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let r = sqlx::query("DELETE FROM public.chat_sessions WHERE id = $1").bind(id).execute(&rq.st.db).await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("Session not found"));
    }
    Ok(Reply::empty(204))
}

/// 'YYYY-MM-DD' shifted by `n` calendar days.
fn add_days(date: NaiveDate, n: i64) -> NaiveDate {
    let days = Days::new(n.unsigned_abs());
    if n >= 0 { date.checked_add_days(days) } else { date.checked_sub_days(days) }.unwrap_or(date)
}

async fn stat_rows(db: &PgPool, sql: String, dates: &[NaiveDate]) -> Result<Vec<Value>, sqlx::Error> {
    let mut q = db::dynamic(sql);
    for d in dates {
        q = q.bind(*d);
    }
    db::all(q, db).await
}

pub async fn stats(rq: Rq) -> ApiResult {
    let days = int_query(rq.q("days"), 30, 0, 365, "days")?;
    if !STATS_DAYS.contains(&days) {
        return Err(ApiError::bad_request("Tham số days không hợp lệ."));
    }
    let db = &rq.st.db;
    let to: NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date").fetch_one(db).await?;
    let from = add_days(to, -(days - 1));
    let prev_to = add_days(from, -1);
    let prev_from = add_days(from, -days);
    let a7_from = add_days(to, -6);
    let p7_to = add_days(a7_from, -1);
    let p7_from = add_days(a7_from, -7);

    // $1 from, $2 to, $3 prevFrom, $4 prevTo, $5 a7From, $6 p7From, $7 p7To
    let kpi_sql = format!(
        "WITH q AS ({QUESTIONS})
         SELECT
           (SELECT count(*)::int FROM public.chat_sessions
             WHERE (updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN $1 AND $2) AS sessions,
           (SELECT count(*)::int FROM public.chat_sessions
             WHERE (updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN $3 AND $4) AS sessions_prev,
           (SELECT count(*)::int FROM q WHERE local_date BETWEEN $1 AND $2) AS questions,
           (SELECT count(*)::int FROM q WHERE local_date BETWEEN $3 AND $4) AS questions_prev,
           (SELECT count(DISTINCT user_id)::int FROM public.chat_sessions) AS members_used,
           (SELECT count(*)::int FROM public.profiles WHERE is_active) AS active_accounts,
           (SELECT count(DISTINCT user_id)::int FROM q WHERE local_date BETWEEN $5 AND $2) AS active7,
           (SELECT count(DISTINCT user_id)::int FROM q WHERE local_date BETWEEN $6 AND $7) AS active7_prev"
    );
    let k = stat_rows(db, kpi_sql, &[from, to, prev_from, prev_to, a7_from, p7_from, p7_to]).await?.into_iter().next().unwrap_or(Value::Null);

    let daily_sql = format!(
        "WITH q AS ({QUESTIONS})
         SELECT to_char(g.d, 'YYYY-MM-DD') AS date, count(q.ts)::int AS questions
           FROM generate_series($1::date, $2::date, interval '1 day') AS g(d)
           LEFT JOIN q ON q.local_date = g.d::date
          GROUP BY g.d
          ORDER BY g.d"
    );
    let daily = stat_rows(db, daily_sql, &[from, to]).await?;

    let hourly_sql = format!(
        "WITH q AS ({QUESTIONS})
         SELECT h.hour, count(q.ts)::int AS questions
           FROM generate_series(0, 23) AS h(hour)
           LEFT JOIN q ON q.local_date BETWEEN $1 AND $2
                      AND extract(hour FROM q.local_ts)::int = h.hour
          GROUP BY h.hour
          ORDER BY h.hour"
    );
    let hourly = stat_rows(db, hourly_sql, &[from, to]).await?;

    let top_sql = format!(
        r#"WITH q AS ({QUESTIONS}),
                t AS (SELECT user_id, count(*)::int AS questions FROM q
                       WHERE local_date BETWEEN $1 AND $2 GROUP BY user_id)
           SELECT t.user_id AS "userId", p.full_name AS "fullName",
                  COALESCE(p.phone_number, u.phone) AS phone, t.questions,
                  a.sessions, a.last_chat_at AS "lastChatAt"
             FROM t
             JOIN public.users u ON u.id = t.user_id
             LEFT JOIN public.profiles p ON p.id = t.user_id
             JOIN LATERAL (SELECT count(*)::int AS sessions, max(updated_at) AS last_chat_at
                             FROM public.chat_sessions s WHERE s.user_id = t.user_id) a ON true
            ORDER BY t.questions DESC, a.last_chat_at DESC, t.user_id
            LIMIT 10"#
    );
    let top = stat_rows(db, top_sql, &[from, to]).await?;

    let recent_sql = format!(
        r#"WITH q AS ({QUESTIONS})
           SELECT q.session_id AS "sessionId", q.user_id AS "userId", p.full_name AS "fullName",
                  left(COALESCE(q.content, ''), 200) AS question, q.ts AS at
             FROM q
             LEFT JOIN public.profiles p ON p.id = q.user_id
            WHERE q.ts <= now()
            ORDER BY q.ts DESC, q.session_id
            LIMIT 10"#
    );
    let recent = stat_rows(db, recent_sql, &[]).await?;

    let day = |d: NaiveDate| d.format("%Y-%m-%d").to_string();
    Ok(Reply::ok(json!({
        "days": days,
        "from": day(from),
        "to": day(to),
        "kpis": {
            "totalSessions": { "value": k["sessions"], "previous": k["sessions_prev"] },
            "totalQuestions": { "value": k["questions"], "previous": k["questions_prev"] },
            "membersUsedAi": { "value": k["members_used"], "activeAccounts": k["active_accounts"] },
            "active7d": { "value": k["active7"], "previous": k["active7_prev"] },
        },
        "daily": daily,
        "hourly": hourly,
        "top": top,
        "recent": recent,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_days_crosses_month_and_year() {
        let d = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        assert_eq!(add_days(d("2026-01-01"), -1), d("2025-12-31"));
        assert_eq!(add_days(d("2024-02-28"), 2), d("2024-03-01"));
        assert_eq!(add_days(d("2026-03-10"), -29), d("2026-02-09"));
    }

    #[test]
    fn view_message_normalises_any_element() {
        let m = json!({ "role": "system", "content": { "a": 1 }, "timestamp": "nope", "mode": "x", "structured": { "schema_version": 2 } });
        assert_eq!(view_message(m.as_object().unwrap()).to_string(), r#"{"role":"assistant","content":"{\"a\":1}","timestamp":null}"#);
        let m = json!({ "role": "user", "timestamp": "2026-01-02T03:04:05.000Z", "mode": "lunar" });
        assert_eq!(
            view_message(m.as_object().unwrap()).to_string(),
            r#"{"role":"user","content":"\"\"","timestamp":"2026-01-02T03:04:05.000Z","mode":"lunar"}"#
        );
    }
}
