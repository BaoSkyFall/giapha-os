//! custom_events (`/v1/events`). Drafts are only listed for roles that may write events.

use chrono::NaiveDate;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{EDITORS, Reply, Rq};
use crate::users::uuid_param;
use crate::util::js_trim;

/// `event_date` is a `date` column: serialized as YYYY-MM-DD.
const EVENT_COLS: &str = "id, name, content, event_date, location, created_by, status";
const NOT_FOUND: &str = "Không tìm thấy sự kiện.";

struct EventData {
    name: String,
    event_date: NaiveDate,
    location: Option<String>,
    content: Option<String>,
    status: &'static str,
}

fn normalize_payload(payload: &Value) -> Result<EventData, ApiError> {
    let text = |k: &str| payload[k].as_str().map(js_trim).unwrap_or("").to_string();
    let (name, event_date) = (text("name"), text("event_date"));
    if name.is_empty() || event_date.is_empty() {
        return Err(ApiError::bad_request("Thiếu tên sự kiện hoặc ngày diễn ra."));
    }
    let shaped = event_date.len() == 10 && event_date.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    let date = shaped.then(|| NaiveDate::parse_from_str(&event_date, "%Y-%m-%d").ok()).flatten();
    let Some(event_date) = date else { return Err(ApiError::bad_request("Ngày diễn ra không hợp lệ.")) };
    Ok(EventData {
        name,
        event_date,
        location: Some(text("location")).filter(|s| !s.is_empty()),
        content: Some(text("content")).filter(|s| !s.is_empty()),
        status: if payload["status"] == json!("draft") { "draft" } else { "published" },
    })
}

/// Published only, or all, ordered by event_date then name.
pub async fn list_events(db: &PgPool, include_drafts: bool) -> Result<Vec<Value>, sqlx::Error> {
    let filter = if include_drafts { "" } else { "WHERE status = 'published'" };
    db::all(db::dynamic(format!("SELECT {EVENT_COLS} FROM public.custom_events {filter} ORDER BY event_date ASC, name ASC")), db).await
}

pub async fn list(rq: Rq) -> ApiResult {
    let include_drafts = rq.q("status") != Some("published") && EDITORS.contains(&rq.user().role.as_str());
    Ok(Reply::ok(json!({ "events": list_events(&rq.st.db, include_drafts).await? })))
}

/// created_by always comes from the session, never from the body.
pub async fn create(rq: Rq) -> ApiResult {
    let data = normalize_payload(&rq.body_or_empty())?;
    let event = db::opt(
        db::dynamic(format!(
            "INSERT INTO public.custom_events (name, event_date, location, content, status, created_by)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING {EVENT_COLS}"
        ))
        .bind(data.name)
        .bind(data.event_date)
        .bind(data.location)
        .bind(data.content)
        .bind(data.status)
        .bind(db::parse_uuid(&rq.user().id)),
        &rq.st.db,
    )
    .await?;
    Ok(Reply::created(json!({ "success": true, "event": event })))
}

pub async fn update(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let data = normalize_payload(&rq.body_or_empty())?;
    let event = db::opt(
        db::dynamic(format!(
            "UPDATE public.custom_events SET name = $2, event_date = $3, location = $4, content = $5, status = $6
              WHERE id = $1 RETURNING {EVENT_COLS}"
        ))
        .bind(id)
        .bind(data.name)
        .bind(data.event_date)
        .bind(data.location)
        .bind(data.content)
        .bind(data.status),
        &rq.st.db,
    )
    .await?
    .ok_or_else(|| ApiError::not_found(NOT_FOUND))?;
    Ok(Reply::ok(json!({ "success": true, "event": event })))
}

pub async fn remove(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let deleted = sqlx::query("DELETE FROM public.custom_events WHERE id = $1").bind(id).execute(&rq.st.db).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::not_found(NOT_FOUND));
    }
    Ok(Reply::ok(json!({ "success": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_normalisation() {
        let ok = normalize_payload(&json!({ "name": " Giỗ Tổ ", "event_date": "2026-04-10", "location": " ", "status": "draft" })).unwrap();
        assert_eq!((ok.name.as_str(), ok.event_date.to_string().as_str(), ok.location, ok.status), ("Giỗ Tổ", "2026-04-10", None, "draft"));
        assert_eq!(normalize_payload(&json!({ "name": "A", "event_date": "2026-04-10", "status": "other" })).unwrap().status, "published");
        let err = |v: Value| normalize_payload(&v).err().unwrap().body["error"].as_str().unwrap().to_string();
        assert_eq!(err(json!({})), "Thiếu tên sự kiện hoặc ngày diễn ra.");
        assert_eq!(err(json!({ "name": 5, "event_date": "2026-04-10" })), "Thiếu tên sự kiện hoặc ngày diễn ra.");
        assert_eq!(err(json!({ "name": "A", "event_date": "2026-02-30" })), "Ngày diễn ra không hợp lệ.");
        assert_eq!(err(json!({ "name": "A", "event_date": "10/04/2026" })), "Ngày diễn ra không hợp lệ.");
    }
}
