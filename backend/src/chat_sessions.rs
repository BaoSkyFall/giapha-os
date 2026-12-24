//! Owner-only chat history (`/v1/chat-sessions`, cookie session) and the server-to-server
//! writes authorised only by `Bearer <chat grant>` (`/v1/internal/chat-sessions`). Foreign
//! sessions are 404, never reassigned.

use serde_json::{Map, Value, json};
use sqlx::Row;
use std::sync::LazyLock;

use crate::blog::parse;
use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq, json_body};
use crate::structured::sanitize_element;
use crate::tokens::GrantClaims;
use crate::util::{iso, js_date_parse, js_trim, now_ms};
use crate::zod::{self, S};

fn not_found() -> ApiError {
    ApiError::new(404, "Session not found")
}
fn conflict() -> ApiError {
    ApiError::new(409, "Last turn does not match")
}
fn invalid_grant() -> ApiError {
    ApiError::new(401, "Invalid chat grant")
}

/// Body of an upsert. `session_source` is accepted for the legacy "supabase" value (and "server").
static UPSERT: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![
        ("id", zod::string().uuid().optional()),
        ("session_id", zod::string().uuid().optional()),
        ("messages", zod::array(zod::unknown()).default(json!([]))),
        ("scratchpad", zod::record().optional()),
        ("title", zod::string().max(500).nullish()),
        ("session_source", zod::enumeration(&["supabase", "server"]).optional()),
    ])
});

static GRANT: LazyLock<S> = LazyLock::new(|| zod::object(vec![("sessionId", zod::string().uuid().optional())]));

/// GET /chat-sessions query. Default: non-archived sessions.
static LIST_QUERY: LazyLock<S> =
    LazyLock::new(|| zod::object(vec![("q", zod::string().max(100).optional()), ("archived", zod::enumeration(&["true", "false", "1", "0"]).optional())]));

/// PATCH /chat-sessions/:id: rename / pin / archive (at least one key; never bumps updated_at).
static PATCH: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![
        ("title", zod::string().trim().min(1).max(120).optional()),
        ("pinned", zod::boolean().optional()),
        ("archived", zod::boolean().optional()),
    ])
    .strict()
    .refine(|b| ["title", "pinned", "archived"].iter().any(|k| b.get(k).is_some()), "at least one of title, pinned, archived is required")
});

/// POST /internal/chat-sessions/append: exactly [user, assistant].
static APPEND: LazyLock<S> = LazyLock::new(|| {
    let message = || {
        zod::object(vec![
            ("role", zod::enumeration(&["user", "assistant"])),
            ("content", zod::string().max(20000)),
            ("timestamp", zod::string().max(64).optional()),
            ("mode", zod::unknown().optional()),
            ("structured", zod::unknown().optional()),
        ])
    };
    zod::object(vec![
        ("id", zod::string().uuid().optional()),
        ("title", zod::string().max(500).optional()),
        ("op", zod::enumeration(&["append", "replace_last"])),
        (
            "messages",
            zod::tuple(vec![message(), message()])
                .refine(|m| m[0]["role"] == json!("user") && m[1]["role"] == json!("assistant"), "messages must be [user, assistant]"),
        ),
    ])
});

const LIST_COLS: &str = "id, title, pinned, archived, created_at, updated_at";

/// The query string as Express hands it to the handler: a repeated key is an array.
fn query_object(rq: &Rq) -> Value {
    let mut out = Map::new();
    for (k, v) in &rq.query {
        match out.get_mut(k) {
            None => {
                out.insert(k.clone(), json!(v));
            }
            Some(Value::Array(a)) => a.push(json!(v)),
            Some(first) => *first = json!([first.clone(), v]),
        }
    }
    Value::Object(out)
}

/// Owner's sessions: pinned first, then most recently updated. `q` is accent/case-insensitive on the title.
pub async fn list(rq: Rq) -> ApiResult {
    let query = parse(&LIST_QUERY, Some(&query_object(&rq)))?;
    let archived = matches!(query["archived"].as_str(), Some("true" | "1"));
    let term = js_trim(query["q"].as_str().unwrap_or("")).to_string();
    let user_id = db::parse_uuid(&rq.user().id);
    let sessions = if term.is_empty() {
        let sql = "SELECT id::text AS id, title, pinned, archived, created_at, updated_at
                     FROM public.chat_sessions
                    WHERE user_id = $1 AND archived = $2
                    ORDER BY pinned DESC, updated_at DESC, id";
        db::all(sqlx::query(sql).bind(user_id).bind(archived), &rq.st.db).await?
    } else {
        let sql = r"SELECT id::text AS id, title, pinned, archived, created_at, updated_at
                      FROM public.chat_sessions
                     WHERE user_id = $1 AND archived = $2
                       AND public.f_name_search_norm($3) <> ''
                       AND public.f_name_search_norm(COALESCE(title, '')) LIKE '%' ||
                           replace(replace(replace(public.f_name_search_norm($3), '\', '\\'), '%', '\%'), '_', '\_')
                           || '%' ESCAPE '\'
                     ORDER BY pinned DESC, updated_at DESC, id";
        db::all(sqlx::query(sql).bind(user_id).bind(archived).bind(term), &rq.st.db).await?
    };
    Ok(Reply::ok(json!({ "sessions": sessions })))
}

/// `:id` and the caller as UUIDs; an id that is not a UUID is a 404 like any unknown session.
fn owner_and_id(rq: &Rq) -> Result<(uuid::Uuid, uuid::Uuid), ApiError> {
    let id = db::parse_uuid(rq.param("id")).ok_or_else(not_found)?;
    let user_id = db::parse_uuid(&rq.user().id).ok_or_else(not_found)?;
    Ok((user_id, id))
}

pub async fn get(rq: Rq) -> ApiResult {
    let (user_id, id) = owner_and_id(&rq)?;
    let sql = "SELECT id, title, pinned, archived, messages, scratchpad, created_at, updated_at
                 FROM public.chat_sessions WHERE id = $1 AND user_id = $2 LIMIT 1";
    let session = db::opt(sqlx::query(sql).bind(id).bind(user_id), &rq.st.db).await?.ok_or_else(not_found)?;
    Ok(Reply::ok(json!({ "session": session })))
}

/// Rename / pin / archive. Does not bump updated_at. Foreign or unknown id -> 404.
pub async fn patch(rq: Rq) -> ApiResult {
    let (user_id, id) = owner_and_id(&rq)?;
    let data = parse(&PATCH, Some(&rq.body_or_empty()))?;
    let sql = format!(
        "UPDATE public.chat_sessions
            SET title = COALESCE($3, title), pinned = COALESCE($4, pinned), archived = COALESCE($5, archived)
          WHERE id = $1 AND user_id = $2
      RETURNING {LIST_COLS}"
    );
    let q = db::dynamic(sql).bind(id).bind(user_id).bind(data["title"].as_str()).bind(data["pinned"].as_bool()).bind(data["archived"].as_bool());
    let session = db::opt(q, &rq.st.db).await?.ok_or_else(not_found)?;
    Ok(Reply::ok(json!({ "session": session })))
}

pub async fn remove(rq: Rq) -> ApiResult {
    let (user_id, id) = owner_and_id(&rq)?;
    let r = sqlx::query("DELETE FROM public.chat_sessions WHERE id = $1 AND user_id = $2").bind(id).bind(user_id).execute(&rq.st.db).await?;
    if r.rows_affected() == 0 {
        return Err(not_found());
    }
    Ok(Reply::ok(json!({ "ok": true })))
}

fn id_reply(row: Option<sqlx::postgres::PgRow>, missing: fn() -> ApiError) -> ApiResult {
    let row = row.ok_or_else(missing)?;
    Ok(Reply::ok(json!({ "id": row.try_get::<String, _>("id")? })))
}

/// Insert, or update the caller's own row. A client-supplied id owned by someone else matches the
/// ON CONFLICT but fails the WHERE, so nothing is written and the caller gets 404, never a
/// reassignment. Atomic (no read-then-write race). Elements are sanitised but never rejected.
async fn upsert_for(rq: &Rq, user_id: &str, grant_session_id: Option<&str>) -> ApiResult {
    let input = parse(&UPSERT, Some(&rq.body_or_empty()))?;
    let body_id = input["id"].as_str().or(input["session_id"].as_str());
    let grant_session_id = grant_session_id.filter(|g| !g.is_empty());
    if let (Some(g), Some(b)) = (grant_session_id, body_id)
        && b != g
    {
        return Err(invalid_grant());
    }
    let id = body_id.or(grant_session_id);
    let elements: Vec<Value> = input["messages"].as_array().map(|a| a.iter().map(sanitize_element).collect()).unwrap_or_default();
    let messages = json_body(&Value::Array(elements));
    let scratchpad = input.get("scratchpad").map(json_body);
    let sql = "INSERT INTO public.chat_sessions AS cs (id, user_id, title, messages, scratchpad)
               VALUES (COALESCE($1::uuid, gen_random_uuid()), $2::uuid, $3::text,
                       $4::jsonb, COALESCE($5::jsonb, '{}'::jsonb))
               ON CONFLICT (id) DO UPDATE
                  SET messages   = EXCLUDED.messages,
                      scratchpad = COALESCE($5::jsonb, cs.scratchpad),
                      title      = COALESCE($3::text, cs.title),
                      updated_at = now()
                WHERE cs.user_id = EXCLUDED.user_id
               RETURNING cs.id::text AS id";
    let row = sqlx::query(sql).bind(id).bind(user_id).bind(input["title"].as_str()).bind(messages).bind(scratchpad).fetch_optional(&rq.st.db).await?;
    id_reply(row, not_found)
}

/// Atomic per-turn write.
/// - `append`: adds [user, assistant] to the caller's row (creating it if needed).
/// - `replace_last` (regenerate): swaps only the last assistant message, and only when the last
///   pair is [user with the same content, assistant]; otherwise 409 (the caller falls back to append).
///
/// Grant binding: a session-scoped grant only covers that session (mismatch -> 401).
/// Foreign id: append -> 404; replace_last -> 409 (same as a missing id).
/// An oversized / invalid `structured` is dropped (warn log); the text is always stored.
async fn append_for(rq: &Rq, user_id: &str, grant_session_id: Option<&str>) -> ApiResult {
    let input = parse(&APPEND, Some(&rq.body_or_empty()))?;
    let body_id = input["id"].as_str();
    let grant_session_id = grant_session_id.filter(|g| !g.is_empty());
    if let (Some(g), Some(b)) = (grant_session_id, body_id)
        && b != g
    {
        return Err(invalid_grant());
    }
    let id = body_id.or(grant_session_id);
    let now = iso(&now_ms());
    let pair: Vec<Value> = input["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            let timestamp = m["timestamp"].as_str().filter(|t| !t.is_empty() && js_date_parse(t).is_some()).unwrap_or(&now);
            let mut el = Map::new();
            el.insert("role".into(), m["role"].clone());
            el.insert("content".into(), m["content"].clone());
            el.insert("timestamp".into(), json!(timestamp));
            for key in ["mode", "structured"] {
                if let Some(v) = m.get(key) {
                    el.insert(key.into(), v.clone());
                }
            }
            sanitize_element(&Value::Object(el))
        })
        .collect();

    if input["op"] == json!("append") {
        let sql = "INSERT INTO public.chat_sessions AS cs (id, user_id, title, messages)
                   VALUES (COALESCE($1::uuid, gen_random_uuid()), $2::uuid, $3::text, $4::jsonb)
                   ON CONFLICT (id) DO UPDATE
                      SET messages   = (CASE WHEN jsonb_typeof(cs.messages) = 'array' THEN cs.messages ELSE '[]'::jsonb END)
                                       || EXCLUDED.messages,
                          title      = COALESCE(cs.title, EXCLUDED.title),
                          updated_at = now()
                    WHERE cs.user_id = EXCLUDED.user_id
                   RETURNING cs.id::text AS id";
        let q = sqlx::query(sql).bind(id).bind(user_id).bind(input["title"].as_str()).bind(json_body(&Value::Array(pair)));
        return id_reply(q.fetch_optional(&rq.st.db).await?, not_found);
    }

    // replace_last
    let id = id.ok_or_else(conflict)?;
    let sql = "UPDATE public.chat_sessions
                  SET messages   = (messages - (jsonb_array_length(messages) - 1)) || jsonb_build_array($3::jsonb),
                      updated_at = now()
                WHERE id = $1::uuid AND user_id = $2::uuid
                  AND (CASE WHEN jsonb_typeof(messages) = 'array' THEN jsonb_array_length(messages) ELSE 0 END) >= 2
                  AND messages->-1->>'role' = 'assistant'
                  AND messages->-2->>'role' = 'user'
                  AND messages->-2->>'content' = $4
               RETURNING id::text AS id";
    let q = sqlx::query(sql).bind(id).bind(user_id).bind(json_body(&pair[1])).bind(pair[0]["content"].as_str());
    // Missing, foreign or mismatched all answer 409 (no existence oracle here). The caller's
    // 409 -> append retry then yields 404 for a foreign id.
    id_reply(q.fetch_optional(&rq.st.db).await?, conflict)
}

pub async fn upsert(rq: Rq) -> ApiResult {
    let user_id = rq.user().id.clone();
    upsert_for(&rq, &user_id, None).await
}

/// Mint a scoped grant; a sessionId owned by someone else -> 404 (an unused id is allowed).
pub async fn grant(rq: Rq) -> ApiResult {
    let input = parse(&GRANT, Some(&rq.body_or_empty()))?;
    let session_id = input["sessionId"].as_str();
    if let Some(sid) = session_id.and_then(|s| uuid::Uuid::parse_str(s).ok()) {
        let owner: Option<uuid::Uuid> =
            sqlx::query_scalar("SELECT user_id FROM public.chat_sessions WHERE id = $1").bind(sid).fetch_optional(&rq.st.db).await?;
        if owner.is_some_and(|o| o.to_string() != rq.user().id) {
            return Err(not_found());
        }
    }
    let (grant, expires_at) = crate::tokens::sign_grant(&rq.st.cfg, &rq.user().id, session_id);
    Ok(Reply::ok(json!({ "grant": grant, "expiresAt": expires_at })))
}

/// Re-check that the grant's user still exists and is active.
async fn active_grant(rq: &Rq) -> Result<GrantClaims, ApiError> {
    let claims = rq.grant.clone().ok_or_else(invalid_grant)?;
    let active: Option<bool> = match db::parse_uuid(&claims.sub) {
        Some(id) => sqlx::query_scalar("SELECT is_active FROM public.profiles WHERE id = $1").bind(id).fetch_optional(&rq.st.db).await?,
        None => None,
    };
    if active != Some(true) {
        return Err(invalid_grant());
    }
    Ok(claims)
}

/// Internal upsert (legacy full-array write).
pub async fn internal_upsert(rq: Rq) -> ApiResult {
    let claims = active_grant(&rq).await?;
    upsert_for(&rq, &claims.sub, claims.session_id.as_deref()).await
}

/// Internal per-turn append / replace_last.
pub async fn internal_append(rq: Rq) -> ApiResult {
    let claims = active_grant(&rq).await?;
    append_for(&rq, &claims.sub, claims.session_id.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(schema: &S, body: Value) -> String {
        match parse(schema, Some(&body)) {
            Err(e) => e.body["error"].as_str().unwrap_or_default().to_string(),
            Ok(v) => panic!("expected a validation error, got {v}"),
        }
    }

    #[test]
    fn patch_requires_a_known_key() {
        assert!(err(&PATCH, json!({})).contains("at least one of title, pinned, archived is required"));
        assert!(err(&PATCH, json!({ "pinned": true, "x": 1 })).contains("Unrecognized key(s) in object: 'x'"));
        assert!(err(&PATCH, json!({ "title": "   " })).contains("title: String must contain at least 1 character(s)"));
        assert_eq!(parse(&PATCH, Some(&json!({ "title": "  a " }))).unwrap(), json!({ "title": "a" }));
    }

    #[test]
    fn append_needs_user_then_assistant() {
        let m = |role: &str| json!({ "role": role, "content": "c" });
        assert!(parse(&APPEND, Some(&json!({ "op": "append", "messages": [m("user"), m("assistant")] }))).is_ok());
        assert!(err(&APPEND, json!({ "op": "append", "messages": [m("assistant"), m("user")] })).contains("messages: messages must be [user, assistant]"));
        assert!(err(&APPEND, json!({ "op": "append", "messages": [m("user")] })).contains("Array must contain at least 2 element(s)"));
        assert!(err(&APPEND, json!({ "op": "nope", "messages": [m("user"), m("assistant")] })).contains("op: Invalid enum value"));
    }

    #[test]
    fn upsert_defaults_messages_and_keeps_null_title() {
        assert_eq!(parse(&UPSERT, Some(&json!({ "title": null }))).unwrap(), json!({ "messages": [], "title": null }));
        assert!(err(&UPSERT, json!({ "id": "nope" })).contains("id: Invalid uuid"));
        assert!(err(&UPSERT, json!({ "session_source": "x" })).contains("session_source: Invalid enum value"));
    }
}
