//! additional_data_requests (`/v1/data-requests`): signed-in users propose changes to a person and
//! read their own proposals (someone else's is a 404); editors and admins read all, approve and
//! reject. Approval applies every write in one transaction.

use chrono::{DateTime, Local, Utc};
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{mask_phone_number, normalize_vietnam_phone};
use crate::db::{self, PERSON_COLS, PRIVATE_COLS, Ty};
use crate::error::{ApiError, ApiResult};
use crate::http::{ADMIN, AuthUser, EDITOR, Reply, Rq};
use crate::persons::{PERSON_SPEC, PRIVATE_SPEC};
use crate::util::{self, js_trim, now_ms};

const REQUEST_COLS: &str = "id, person_id, submitted_by, status, request_payload, before_snapshot, decision_note, \
    reviewed_by, reviewed_at, created_at, updated_at";
const NUMERIC_FIELDS: [&str; 8] = ["birth_year", "birth_month", "birth_day", "death_year", "death_month", "death_day", "birth_order", "generation"];
const BOOLEAN_FIELDS: [&str; 2] = ["is_deceased", "is_in_law"];
const GENDERS: [&str; 3] = ["male", "female", "other"];
const CHILD_RELATION_TYPES: [&str; 2] = ["biological_child", "adopted_child"];
const APPROVAL_SMS_TEST_ALLOWED_PHONE: &str = "0938443767";
const NOT_FOUND: &str = "Không tìm thấy yêu cầu.";
const TELEGRAM_API_BASE: &str = "https://api.telegram.org";

fn field_label(field: &str) -> &str {
    match field {
        "full_name" => "họ và tên",
        "gender" => "giới tính",
        "birth_year" => "năm sinh",
        "birth_month" => "tháng sinh",
        "birth_day" => "ngày sinh",
        "death_year" => "năm mất",
        "death_month" => "tháng mất",
        "death_day" => "ngày mất",
        "is_deceased" => "đã mất",
        "is_in_law" => "là dâu/rể",
        "birth_order" => "thứ tự sinh",
        "generation" => "đời",
        "branch" => "Nhánh",
        "other_names" => "tên khác",
        "birth_date_text" => "ngày sinh (văn bản)",
        "death_date_text" => "ngày mất (văn bản)",
        "avatar_url" => "ảnh đại diện",
        "note" => "ghi chú",
        "phone_number" => "số điện thoại",
        "occupation" => "nghề nghiệp",
        "current_residence" => "nơi ở hiện tại",
        "relationship_additions" => "quan hệ gia phả",
        other => other,
    }
}

fn as_object(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(Value::as_object).cloned().unwrap_or_default()
}

/// A trimmed, non-empty string; anything else is `None`.
fn normalize_text(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(js_trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// `None` = the proposed value is not usable for this field and is skipped.
fn normalize_person_value(field: &str, value: Option<&Value>) -> Option<Value> {
    if BOOLEAN_FIELDS.contains(&field) {
        return match value {
            Some(Value::Bool(b)) => Some(Value::Bool(*b)),
            Some(Value::String(s)) if s == "true" => Some(Value::Bool(true)),
            Some(Value::String(s)) if s == "false" => Some(Value::Bool(false)),
            _ => None,
        };
    }
    if NUMERIC_FIELDS.contains(&field) {
        return match value {
            None | Some(Value::Null) => Some(Value::Null),
            Some(Value::String(s)) if s.is_empty() => Some(Value::Null),
            Some(v) => util::js_number(v).filter(|n| n.is_finite()).map(db::float_json),
        };
    }
    if field == "gender" {
        return value.and_then(Value::as_str).filter(|g| GENDERS.contains(g)).map(|g| Value::String(g.into()));
    }
    match normalize_text(value) {
        Some(text) => Some(Value::String(text)),
        None if field == "full_name" => None,
        None => Some(Value::Null),
    }
}

fn normalize_private_value(_field: &str, value: Option<&Value>) -> Option<Value> {
    normalize_text(value).map(Value::String)
}

/// Fields whose normalized proposed value differs from the stored one: `(changes, before)`.
fn build_changed_fields(
    allowed: &[(&str, Ty)],
    proposed: &Map<String, Value>,
    current: &Map<String, Value>,
    normalizer: fn(&str, Option<&Value>) -> Option<Value>,
) -> (Map<String, Value>, Map<String, Value>) {
    let (mut changes, mut before) = (Map::new(), Map::new());
    for (field, _) in allowed {
        if !proposed.contains_key(*field) {
            continue;
        }
        let Some(next) = normalizer(field, proposed.get(*field)) else { continue };
        if Some(&next) != normalizer(field, current.get(*field)).as_ref() {
            changes.insert((*field).into(), next);
            before.insert((*field).into(), current.get(*field).cloned().unwrap_or(Value::Null));
        }
    }
    (changes, before)
}

/// The stored payload with every part defaulted to its empty shape.
fn to_payload(value: Option<&Value>) -> Value {
    let raw = as_object(value);
    json!({
        "person_changes": as_object(raw.get("person_changes")),
        "private_changes": as_object(raw.get("private_changes")),
        "relationship_additions": raw.get("relationship_additions").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        "submitter_note": normalize_text(raw.get("submitter_note")),
    })
}

fn object_keys(v: &Value) -> Vec<String> {
    v.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default()
}

fn additions(payload: &Value) -> &[Value] {
    payload["relationship_additions"].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn changed_field_list(payload: &Value) -> Vec<String> {
    let mut fields = object_keys(&payload["person_changes"]);
    fields.extend(object_keys(&payload["private_changes"]));
    if !additions(payload).is_empty() {
        fields.push("relationship_additions".into());
    }
    fields.iter().map(|f| field_label(f).to_string()).collect()
}

fn relationship_details(payload: &Value) -> Vec<String> {
    additions(payload)
        .iter()
        .map(|item| {
            let kind = match item["relationship_type"].as_str() {
                Some("marriage") => "marriage",
                Some("adopted_child") => "adopted_child",
                _ => "biological_child",
            };
            let name = util::js_to_string_or_undefined(item.get("target_person_name"));
            let target = if truthy(&item["target_is_new"]) { format!("{name} (mới)") } else { name };
            format!("{}:{kind}:{target}", util::js_to_string_or_undefined(item.get("direction")))
        })
        .collect()
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn can_review(user: &AuthUser) -> bool {
    user.role == ADMIN || user.role == EDITOR
}

// ---------------------------------------------------------------- notifications

struct SendResult {
    ok: bool,
    error: Option<String>,
}

fn admin_link(request_id: &str) -> String {
    let explicit = env("APP_BASE_URL").or_else(|| env("NEXT_PUBLIC_APP_BASE_URL")).or_else(|| env("NEXT_PUBLIC_SITE_URL"));
    let strip = |s: String| s.strip_suffix('/').map(str::to_string).unwrap_or(s);
    let base = explicit.map(strip).or_else(|| env("FRONTEND_ORIGIN").map(strip).filter(|s| !s.is_empty())).unwrap_or_else(|| "http://localhost:3002".into());
    let encoded: String = form_urlencoded::byte_serialize(request_id.as_bytes()).collect();
    format!("{base}/dashboard/additional-data-requests?request={encoded}")
}

struct TelegramMessage<'a> {
    event: &'a str,
    request_id: &'a str,
    person_name: &'a str,
    submitter_name: &'a str,
    payload: &'a Value,
    decision_note: Option<&'a str>,
}

fn telegram_text(m: &TelegramMessage) -> String {
    let label = match m.event {
        "submitted" => "YÊU CẦU MỚI",
        "approved" => "YÊU CẦU ĐÃ PHÊ DUYỆT",
        _ => "YÊU CẦU ĐÃ TỪ CHỐI",
    };
    let or_none = |items: Vec<String>| if items.is_empty() { "Không có".to_string() } else { items.join(", ") };
    let mut lines = vec![
        format!("[{label}] Yêu cầu bổ sung dữ liệu"),
        format!("Mã yêu cầu: {}", m.request_id),
        format!("Thành viên: {}", m.person_name),
        format!("Người gửi: {}", m.submitter_name),
        format!("Các trường thay đổi: {}", or_none(changed_field_list(m.payload))),
    ];
    let details = relationship_details(m.payload);
    if !details.is_empty() {
        lines.push(format!("Thông tin quan hệ gia phả: {}", details.join(" | ")));
    }
    if let Some(note) = m.decision_note.map(js_trim).filter(|n| !n.is_empty()) {
        lines.push(format!("Ghi chú xử lý: {note}"));
    }
    lines.push(format!("Link quản trị: {}", admin_link(m.request_id)));
    lines.join("\n")
}

/// Skipped (not ok, with an explanatory error) unless TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
async fn send_telegram(http: &reqwest::Client, m: &TelegramMessage<'_>) -> SendResult {
    let (Some(token), Some(chat_id)) = (env("TELEGRAM_BOT_TOKEN"), env("TELEGRAM_CHAT_ID")) else {
        return SendResult {
            ok: false, error: Some("Telegram chưa được cấu hình. Hãy thiết lập TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.".into())
        };
    };
    let sent = http
        .post(format!("{TELEGRAM_API_BASE}/bot{token}/sendMessage"))
        .json(&json!({ "chat_id": chat_id, "text": telegram_text(m), "disable_web_page_preview": true }))
        .send()
        .await;
    let response = match sent {
        Ok(r) => r,
        Err(e) => return SendResult { ok: false, error: Some(e.to_string()) },
    };
    if response.status().is_success() {
        return SendResult { ok: true, error: None };
    }
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let description = serde_json::from_str::<Value>(&body).ok().and_then(|v| v["description"].as_str().map(str::to_lowercase)).unwrap_or_default();
    let friendly = if description.contains("chat not found") {
        "Không tìm thấy chat Telegram. Hãy kiểm tra TELEGRAM_CHAT_ID và đảm bảo bot đã được thêm vào chat nhận.".to_string()
    } else if description.contains("bot was blocked by the user") {
        "Bot Telegram đang bị chặn bởi người dùng/nhóm đích. Hãy bỏ chặn bot rồi thử lại.".to_string()
    } else {
        format!("Gọi Telegram API thất bại: HTTP {status} {body}")
    };
    SendResult { ok: false, error: Some(friendly) }
}

/// Skipped unless APPROVAL_SMS_ENABLED=true and the endpoint and API key are set.
async fn send_approval_sms(http: &reqwest::Client, phone_number: &str, message: &str, trace_id: &str) -> SendResult {
    let (endpoint, api_key) = (env("APPROVAL_SMS_ENDPOINT"), env("APPROVAL_SMS_API_KEY"));
    let (Some(endpoint), Some(api_key), true) = (endpoint, api_key, std::env::var("APPROVAL_SMS_ENABLED").as_deref() == Ok("true")) else {
        return SendResult {
            ok: false, error: Some("SMS phê duyệt chưa được cấu hình. Hãy thiết lập APPROVAL_SMS_ENDPOINT và APPROVAL_SMS_API_KEY.".into())
        };
    };
    let auth_header = env("APPROVAL_SMS_AUTH_HEADER").unwrap_or_else(|| "X-API-Key".into());
    let phone_field = env("APPROVAL_SMS_PHONE_FIELD").unwrap_or_else(|| "phone".into());
    let message_field = env("APPROVAL_SMS_MESSAGE_FIELD").unwrap_or_else(|| "message".into());
    let failed = |masked: String, detail: String| {
        tracing::error!(target: "notifications", "{}", json!({ "event": "approval_sms.error", "traceId": trace_id, "maskedPhone": masked }));
        SendResult { ok: false, error: Some(format!("Gửi SMS phê duyệt thất bại: {detail}")) }
    };
    let normalized = match normalize_vietnam_phone(phone_number) {
        Ok(n) => n,
        Err(e) => return failed(mask_phone_number(phone_number), e),
    };
    let recipient = match (std::env::var("APPROVAL_SMS_PHONE_FORMAT").as_deref() == Ok("domestic"), normalized.strip_prefix("+84")) {
        (true, Some(rest)) => format!("0{rest}"),
        _ => normalized.clone(),
    };
    let mut body = Map::new();
    body.insert(phone_field, recipient.into());
    body.insert(message_field, message.into());
    body.insert("traceId".into(), trace_id.into());
    match http.post(endpoint).header(auth_header, api_key).json(&body).send().await {
        Ok(r) if r.status().is_success() => SendResult { ok: true, error: None },
        Ok(r) => {
            let status = r.status().as_u16();
            tracing::error!(
                target: "notifications",
                "{}",
                json!({ "event": "approval_sms.failed", "traceId": trace_id, "maskedPhone": mask_phone_number(&normalized), "httpStatus": status })
            );
            SendResult { ok: false, error: Some(format!("Gửi SMS phê duyệt thất bại: HTTP {status}.")) }
        }
        Err(e) => failed(mask_phone_number(phone_number), e.to_string()),
    }
}

async fn notification_names(db: &PgPool, person_id: Uuid, submitted_by: Uuid) -> Result<(String, String), sqlx::Error> {
    let person: Option<String> = sqlx::query_scalar("SELECT full_name FROM public.persons WHERE id = $1").bind(person_id).fetch_optional(db).await?;
    let submitter: Option<Option<String>> =
        sqlx::query_scalar("SELECT full_name FROM public.profiles WHERE id = $1").bind(submitted_by).fetch_optional(db).await?;
    Ok((person.unwrap_or_else(|| person_id.to_string()), submitter.flatten().filter(|n| !n.is_empty()).unwrap_or_else(|| submitted_by.to_string())))
}

// ---------------------------------------------------------------- submit (member, editor)

async fn normalize_relationship_additions(db: &PgPool, person_id: &str, items: &[Value]) -> Result<Vec<Value>, sqlx::Error> {
    struct Cleaned<'a> {
        target_person_id: Option<String>,
        target_new_person: Option<Value>,
        direction: &'a str,
        relationship_type: Option<&'a str>,
        note: Option<String>,
    }
    let cleaned: Vec<Cleaned> = items
        .iter()
        .filter_map(|item| {
            let direction = item.get("direction").and_then(Value::as_str).filter(|d| matches!(*d, "parent" | "child" | "spouse"))?;
            let raw = as_object(item.get("targetNewPerson"));
            let target_new_person = normalize_text(raw.get("fullName")).map(|full_name| {
                let gender = raw.get("gender").and_then(Value::as_str).filter(|g| GENDERS.contains(g)).unwrap_or("other");
                let birth_year = match raw.get("birthYear") {
                    None | Some(Value::Null) => Value::Null,
                    Some(Value::String(s)) if s.is_empty() => Value::Null,
                    Some(v) => util::js_number(v).filter(|n| n.is_finite()).map(db::float_json).unwrap_or(Value::Null),
                };
                json!({
                    "full_name": full_name,
                    "gender": gender,
                    "birth_year": birth_year,
                    "birth_date_text": normalize_text(raw.get("birthDateText")),
                    "note": normalize_text(raw.get("note")),
                    "is_in_law": direction == "spouse",
                })
            });
            let target_person_id = normalize_text(item.get("targetPersonId"));
            let usable = target_person_id.as_deref().is_some_and(|id| id != person_id) || target_new_person.is_some();
            usable.then(|| Cleaned {
                target_person_id,
                target_new_person,
                direction,
                relationship_type: item.get("relationshipType").and_then(Value::as_str),
                note: normalize_text(item.get("note")),
            })
        })
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }

    let mut ids: Vec<Uuid> = cleaned.iter().filter_map(|c| c.target_person_id.as_deref().and_then(db::parse_uuid)).collect();
    ids.sort();
    ids.dedup();
    let people =
        if ids.is_empty() { Vec::new() } else { db::all(sqlx::query("SELECT id, full_name FROM public.persons WHERE id = ANY($1)").bind(ids), db).await? };

    let mut normalized = Vec::new();
    for item in cleaned {
        // matched on the id text as sent, so only the canonical lower-case form resolves
        let target = item.target_person_id.as_deref().and_then(|id| people.iter().find(|p| p["id"] == id));
        if target.is_none() && item.target_new_person.is_none() {
            continue;
        }
        let relationship_type = match (item.direction, item.relationship_type) {
            ("spouse", _) => "marriage",
            (_, Some(t)) if CHILD_RELATION_TYPES.contains(&t) => t,
            _ => "biological_child",
        };
        let resolved = target.and_then(|t| t["id"].as_str());
        let (mut person_a, mut person_b) = (Some(person_id), resolved);
        match (item.direction, resolved) {
            ("parent", _) => (person_a, person_b) = (resolved, Some(person_id)),
            ("spouse", Some(target_id)) => {
                let mut pair = [person_id, target_id];
                pair.sort();
                (person_a, person_b) = (Some(pair[0]), Some(pair[1]));
            }
            ("spouse", None) => person_b = None,
            _ => {}
        }
        let name = target.map(|t| t["full_name"].clone()).or_else(|| item.target_new_person.as_ref().map(|p| p["full_name"].clone()));
        normalized.push(json!({
            "target_person_id": resolved,
            "target_person_name": name.unwrap_or_else(|| "Thành viên mới".into()),
            "target_is_new": target.is_none() && item.target_new_person.is_some(),
            "target_new_person": item.target_new_person,
            "direction": item.direction,
            "relationship_type": relationship_type,
            "person_a": person_a,
            "person_b": person_b,
            "note": item.note,
        }));
    }
    Ok(normalized)
}

pub async fn submit(rq: Rq) -> ApiResult {
    let (db, user, input) = (&rq.st.db, rq.user(), rq.body_or_empty());
    if user.role == ADMIN {
        return Err(ApiError::bad_request("Quản trị viên hãy cập nhật trực tiếp, không gửi yêu cầu."));
    }
    let Some(person_id) = normalize_text(input.get("personId")) else { return Err(ApiError::bad_request("Thiếu personId.")) };
    let person_uuid = db::parse_uuid(&person_id);
    let person = match person_uuid {
        Some(id) => db::opt(db::dynamic(format!("SELECT {PERSON_COLS} FROM public.persons WHERE id = $1")).bind(id), db).await?,
        None => None,
    };
    let (Some(person), Some(person_uuid)) = (person, person_uuid) else {
        return Err(ApiError::not_found("Không tìm thấy thành viên được chọn."));
    };
    let private = db::opt(db::dynamic(format!("SELECT {PRIVATE_COLS} FROM public.person_details_private WHERE person_id = $1")).bind(person_uuid), db).await?;

    let (person_changes, person_before) =
        build_changed_fields(&PERSON_SPEC, &as_object(input.get("personChanges")), &as_object(Some(&person)), normalize_person_value);
    let (private_changes, private_before) =
        build_changed_fields(&PRIVATE_SPEC, &as_object(input.get("privateChanges")), &as_object(private.as_ref()), normalize_private_value);
    let proposed = input.get("relationshipAdditions").and_then(Value::as_array).cloned().unwrap_or_default();
    let relationships = normalize_relationship_additions(db, &person_id, &proposed).await?;

    if person_changes.is_empty() && private_changes.is_empty() && relationships.is_empty() {
        return Err(ApiError::bad_request("Không có thay đổi hợp lệ để gửi."));
    }
    let payload = json!({
        "person_changes": person_changes,
        "private_changes": private_changes,
        "relationship_additions": relationships,
        "submitter_note": normalize_text(input.get("submitterNote")),
    });
    let submitter = db::parse_uuid(&user.id);
    let request_id: Uuid = sqlx::query_scalar(
        "INSERT INTO public.additional_data_requests (person_id, submitted_by, status, request_payload, before_snapshot)
         VALUES ($1, $2, 'pending', $3, $4) RETURNING id",
    )
    .bind(person_uuid)
    .bind(submitter)
    .bind(&payload)
    .bind(json!({ "person_before": person_before, "private_before": private_before }))
    .fetch_one(db)
    .await?;
    let request_id = request_id.to_string();

    let profile_name: Option<Option<String>> =
        sqlx::query_scalar("SELECT full_name FROM public.profiles WHERE id = $1").bind(submitter).fetch_optional(db).await?;
    let telegram = send_telegram(
        &rq.st.http,
        &TelegramMessage {
            event: "submitted",
            request_id: &request_id,
            person_name: person["full_name"].as_str().unwrap_or_default(),
            submitter_name: profile_name.flatten().filter(|n| !n.is_empty()).as_deref().unwrap_or(&user.id),
            payload: &payload,
            decision_note: None,
        },
    )
    .await;
    let mut out = json!({ "success": true, "requestId": request_id });
    if let (false, Some(error)) = (telegram.ok, telegram.error) {
        out["warning"] = error.into();
    }
    Ok(Reply::created(out))
}

// ---------------------------------------------------------------- read

/// Adds the person, submitter and reviewer names the dashboard shows.
async fn enrich(db: &PgPool, rows: Vec<Value>) -> Result<Vec<Value>, sqlx::Error> {
    let ids = |keys: &[&str]| -> Vec<Uuid> { rows.iter().flat_map(|r| keys.iter().filter_map(|k| db::uuid_of(r.get(*k)))).collect() };
    let (person_ids, profile_ids) = (ids(&["person_id"]), ids(&["submitted_by", "reviewed_by"]));
    let people = if person_ids.is_empty() {
        Vec::new()
    } else {
        db::all(sqlx::query("SELECT id, full_name, generation, branch FROM public.persons WHERE id = ANY($1)").bind(person_ids), db).await?
    };
    let users = if profile_ids.is_empty() {
        Vec::new()
    } else {
        db::all(sqlx::query("SELECT id, full_name FROM public.profiles WHERE id = ANY($1)").bind(profile_ids), db).await?
    };
    let name_of = |id: &Value| -> Value {
        let named = users
            .iter()
            .find(|u| &u["id"] == id)
            .map(|u| u["full_name"].as_str().filter(|n| !n.is_empty()).map(Value::from).unwrap_or_else(|| u["id"].clone()));
        named.unwrap_or_else(|| id.clone())
    };
    Ok(rows
        .into_iter()
        .map(|row| {
            let person = people.iter().find(|p| p["id"] == row["person_id"]);
            json!({
                "id": row["id"],
                "person_id": row["person_id"],
                "submitted_by": row["submitted_by"],
                "status": row["status"],
                "request_payload": to_payload(row.get("request_payload")),
                "before_snapshot": as_object(row.get("before_snapshot")),
                "decision_note": row["decision_note"],
                "reviewed_by": row["reviewed_by"],
                "reviewed_at": row["reviewed_at"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
                "person_name": person.map(|p| p["full_name"].clone()).unwrap_or_else(|| row["person_id"].clone()),
                "person_generation": person.map(|p| p["generation"].clone()).unwrap_or(Value::Null),
                "person_branch": person.map(|p| p["branch"].clone()).unwrap_or(Value::Null),
                "submitter_name": name_of(&row["submitted_by"]),
                "reviewer_name": if row["reviewed_by"].is_null() { Value::Null } else { name_of(&row["reviewed_by"]) },
            })
        })
        .collect())
}

/// Editor/admin: every request. Member: only their own.
pub async fn list(rq: Rq) -> ApiResult {
    let (db, user) = (&rq.st.db, rq.user());
    let rows = db::all(
        db::dynamic(format!("SELECT {REQUEST_COLS} FROM public.additional_data_requests WHERE ($1 OR submitted_by = $2) ORDER BY created_at DESC"))
            .bind(can_review(user))
            .bind(db::parse_uuid(&user.id)),
        db,
    )
    .await?;
    Ok(Reply::ok(json!({ "requests": enrich(db, rows).await? })))
}

/// Someone else's request is indistinguishable from a missing one (404).
pub async fn get_one(rq: Rq) -> ApiResult {
    let (db, user) = (&rq.st.db, rq.user());
    let row = match db::parse_uuid(rq.param("id")) {
        Some(id) => db::opt(db::dynamic(format!("SELECT {REQUEST_COLS} FROM public.additional_data_requests WHERE id = $1")).bind(id), db).await?,
        None => None,
    };
    let row = row.filter(|r| can_review(user) || r["submitted_by"] == user.id.as_str()).ok_or_else(|| ApiError::not_found(NOT_FOUND))?;
    Ok(Reply::ok(enrich(db, vec![row]).await?.remove(0)))
}

// ---------------------------------------------------------------- approve / reject (editor, admin)

async fn lock_pending(tx: &mut db::Tx, request_id: &str, not_pending: &str) -> Result<Value, ApiError> {
    let id = db::parse_uuid(request_id).ok_or_else(|| ApiError::not_found(NOT_FOUND))?;
    let row = db::opt_tx(db::dynamic(format!("SELECT {REQUEST_COLS} FROM public.additional_data_requests WHERE id = $1 FOR UPDATE")).bind(id), tx)
        .await?
        .ok_or_else(|| ApiError::not_found(NOT_FOUND))?;
    if row["status"] != "pending" {
        return Err(ApiError::new(409, not_pending));
    }
    Ok(row)
}

/// A failed write becomes 400 `<prefix>: <database message>`; the transaction is rolled back by the caller.
fn step<T>(prefix: &str, result: Result<T, sqlx::Error>) -> Result<T, ApiError> {
    result.map_err(|e| {
        let detail = match e.as_database_error() {
            Some(d) if d.is_foreign_key_violation() => format!("Foreign key constraint violated on the constraint: `{}`", d.constraint().unwrap_or_default()),
            Some(d) => d.message().to_string(),
            None => match e {
                sqlx::Error::Protocol(message) => message,
                other => other.to_string(),
            },
        };
        ApiError::bad_request(format!("{prefix}: {detail}"))
    })
}

/// Stored changes as typed column values, coerced like the previous ORM did: a fractional number
/// for an integer column is truncated; any other value of the wrong JSON type is rejected.
fn typed(spec: &[(&'static str, Ty)], data: &Map<String, Value>) -> Result<Map<String, Value>, sqlx::Error> {
    let mut out = Map::new();
    for (key, value) in data {
        let coerced = match spec.iter().find(|(c, _)| c == key).map(|(_, ty)| ty) {
            Some(Ty::Text) if value.is_string() || value.is_null() => Some(value.clone()),
            Some(Ty::Int) if value.is_null() => Some(Value::Null),
            Some(Ty::Int) => match value.as_f64().map(f64::trunc) {
                Some(n) if n.abs() < 9.3e18 => Some(Value::from(n as i64)),
                Some(_) => return Err(sqlx::Error::Protocol(format!("Unable to fit value {value} into a 64-bit signed integer for field `{key}`"))),
                None => None,
            },
            Some(Ty::Bool) if value.is_boolean() => Some(value.clone()),
            Some(Ty::Enum(_) | Ty::Uuid | Ty::Timestamp) if value.is_string() => Some(value.clone()),
            _ => None,
        };
        match coerced {
            Some(v) => out.insert(key.clone(), v),
            None => return Err(sqlx::Error::Protocol(format!("Argument `{key}`: Invalid value provided."))),
        };
    }
    Ok(out)
}

async fn apply_relationship_additions(tx: &mut db::Tx, payload: &Value, request_person: Uuid) -> Result<(), ApiError> {
    for rel in additions(payload) {
        let new_person = rel.get("target_new_person").filter(|p| p.is_object());
        let mut target = rel["target_person_id"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
        if let (true, Some(p)) = (target.is_none() || truthy(&rel["target_is_new"]), new_person) {
            let data = as_object(Some(&json!({
                "full_name": p["full_name"],
                "gender": p["gender"],
                "birth_year": p["birth_year"],
                "birth_date_text": p["birth_date_text"],
                "note": p["note"],
                "is_in_law": p["is_in_law"],
                "is_deceased": false,
            })));
            let created = match typed(&PERSON_SPEC, &data) {
                Ok(data) => db::insert_row(tx, "public.persons", &PERSON_SPEC, &data, "id").await,
                Err(e) => Err(e),
            };
            target = step("Không thể tạo thành viên mới cho đề xuất quan hệ", created)?["id"].as_str().map(str::to_string);
        }
        let Some(target) = target else { return Err(ApiError::bad_request("Thiếu thành viên mục tiêu trong đề xuất quan hệ.")) };
        let target = db::parse_uuid(&target).ok_or_else(|| ApiError::internal("relationship target is not a uuid"))?;

        let direction = rel["direction"].as_str().unwrap_or_default();
        let kind = if direction == "spouse" { "marriage" } else { rel["relationship_type"].as_str().unwrap_or_default() };
        let (person_a, person_b) = match direction {
            "parent" => (target, request_person),
            "spouse" if target.to_string() < request_person.to_string() => (target, request_person),
            _ => (request_person, target),
        };
        let exists = sqlx::query(
            "SELECT 1 FROM public.relationships
              WHERE type::text = $1 AND ((person_a = $2 AND person_b = $3) OR ($1 = 'marriage' AND person_a = $3 AND person_b = $2)) LIMIT 1",
        )
        .bind(kind)
        .bind(person_a)
        .bind(person_b)
        .fetch_optional(&mut **tx)
        .await?;
        if exists.is_some() {
            continue;
        }
        let note = rel["note"].as_str().or_else(|| new_person.and_then(|p| p["note"].as_str()));
        let created = sqlx::query("INSERT INTO public.relationships (type, person_a, person_b, note) VALUES ($1::public.relationship_type_enum, $2, $3, $4)")
            .bind(kind)
            .bind(person_a)
            .bind(person_b)
            .bind(note)
            .execute(&mut **tx)
            .await;
        step("Không thể áp dụng đề xuất quan hệ", created)?;
    }
    Ok(())
}

struct Decided {
    request_id: String,
    row: Value,
    payload: Value,
    note: Option<String>,
    reviewed_at: DateTime<Utc>,
}

async fn decision_reply(rq: &Rq, event: &str, status: &str, d: Decided) -> ApiResult {
    let (person_id, submitted_by) = (db::uuid_of(d.row.get("person_id")), db::uuid_of(d.row.get("submitted_by")));
    let (person_name, submitter_name) = match (person_id, submitted_by) {
        (Some(p), Some(s)) => notification_names(&rq.st.db, p, s).await?,
        _ => return Err(ApiError::internal("request without person or submitter")),
    };
    let telegram = send_telegram(
        &rq.st.http,
        &TelegramMessage {
            event,
            request_id: &d.request_id,
            person_name: &person_name,
            submitter_name: &submitter_name,
            payload: &d.payload,
            decision_note: d.note.as_deref(),
        },
    )
    .await;
    let warning = (!telegram.ok).then(|| format!("Telegram: {}", telegram.error.unwrap_or_else(|| "Không gửi được thông báo.".into())));
    Ok(Reply::ok(json!({ "success": true, "status": status, "reviewedAt": util::iso(&d.reviewed_at), "warning": warning })))
}

fn decision_note(rq: &Rq) -> Option<String> {
    normalize_text(rq.body.as_ref().and_then(|b| b.get("decisionNote")))
}

const DECIDE: &str = "UPDATE public.additional_data_requests
                         SET status = $2::public.additional_data_request_status_enum, decision_note = $3, reviewed_by = $4, reviewed_at = $5
                       WHERE id = $1";

/// Person, private details, relationships and status commit or roll back together.
pub async fn approve(rq: Rq) -> ApiResult {
    let (reviewed_at, note, request_id) = (now_ms(), decision_note(&rq), rq.param("id").to_string());
    let mut tx = rq.st.db.begin().await?;
    let row = lock_pending(&mut tx, &request_id, "Chỉ yêu cầu đang chờ duyệt mới có thể phê duyệt.").await?;
    let payload = to_payload(row.get("request_payload"));
    let person_id = db::uuid_of(row.get("person_id")).ok_or_else(|| ApiError::internal("request without person"))?;

    let person_changes = as_object(payload.get("person_changes"));
    if !person_changes.is_empty() {
        let updated = match typed(&PERSON_SPEC, &person_changes) {
            Ok(changes) => db::update_row(&mut tx, "public.persons", &PERSON_SPEC, &changes, "id", person_id, "id").await,
            Err(e) => Err(e),
        };
        step("Không thể áp dụng thay đổi thông tin thành viên", updated)?;
    }
    let private_changes = as_object(payload.get("private_changes"));
    if !private_changes.is_empty() {
        let upserted = match typed(&PRIVATE_SPEC, &private_changes) {
            Ok(private_changes) => {
                match db::update_row(&mut tx, "public.person_details_private", &PRIVATE_SPEC, &private_changes, "person_id", person_id, "person_id").await {
                    Ok(None) => {
                        let mut create = private_changes.clone();
                        create.insert("person_id".into(), person_id.to_string().into());
                        let spec: Vec<(&'static str, Ty)> = std::iter::once(("person_id", Ty::Uuid)).chain(PRIVATE_SPEC).collect();
                        db::insert_row(&mut tx, "public.person_details_private", &spec, &create, "person_id").await.map(Some)
                    }
                    other => other,
                }
            }
            Err(e) => Err(e),
        };
        step("Không thể áp dụng thay đổi trường riêng tư", upserted)?;
    }
    apply_relationship_additions(&mut tx, &payload, person_id).await?;
    let decided = sqlx::query(DECIDE)
        .bind(db::parse_uuid(&request_id))
        .bind("approved")
        .bind(note.as_deref())
        .bind(db::parse_uuid(&rq.user().id))
        .bind(reviewed_at)
        .execute(&mut *tx)
        .await;
    step("Không thể cập nhật trạng thái yêu cầu", decided)?;
    tx.commit().await?;
    decision_reply(&rq, "approved", "approved", Decided { request_id, row, payload, note, reviewed_at }).await
}

pub async fn reject(rq: Rq) -> ApiResult {
    let (reviewed_at, note, request_id) = (now_ms(), decision_note(&rq), rq.param("id").to_string());
    let mut tx = rq.st.db.begin().await?;
    let row = lock_pending(&mut tx, &request_id, "Chỉ yêu cầu đang chờ duyệt mới có thể từ chối.").await?;
    sqlx::query(DECIDE)
        .bind(db::parse_uuid(&request_id))
        .bind("rejected")
        .bind(note.as_deref())
        .bind(db::parse_uuid(&rq.user().id))
        .bind(reviewed_at)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let payload = to_payload(row.get("request_payload"));
    decision_reply(&rq, "rejected", "rejected", Decided { request_id, row, payload, note, reviewed_at }).await
}

// ---------------------------------------------------------------- approval SMS test (admin)

fn approval_sms_message(request_id: &str, person_name: &str, submitter_name: &str, changed: &[String], reviewed_at: DateTime<Utc>) -> String {
    [
        "Yêu cầu bổ sung dữ liệu đã được phê duyệt.".to_string(),
        format!("Mã yêu cầu: {request_id}"),
        format!("Thành viên: {person_name}"),
        format!("Người gửi: {submitter_name}"),
        format!("Nội dung: {}", if changed.is_empty() { "Không có".to_string() } else { changed.join(", ") }),
        // `toLocaleString('vi-VN')` in the server's time zone
        format!("Thời gian duyệt: {}", reviewed_at.with_timezone(&Local).format("%H:%M:%S %-d/%-m/%Y")),
    ]
    .join("\n")
}

/// SMS to the configured test phone for the latest request this admin approved.
pub async fn sms_test(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    let warning = |text: &str| Ok(Reply::ok(json!({ "success": true, "warning": text })));
    let Some(test_phone) = std::env::var("ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE").ok().map(|p| js_trim(&p).to_string()).filter(|p| !p.is_empty()) else {
        return warning("Chưa cấu hình số điện thoại SMS thử nghiệm. Hãy thiết lập ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE.");
    };
    match (normalize_vietnam_phone(&test_phone), normalize_vietnam_phone(APPROVAL_SMS_TEST_ALLOWED_PHONE)) {
        (Ok(test), Ok(allowed)) if test == allowed => {}
        (Ok(_), Ok(_)) => return warning("Số SMS thử nghiệm không khớp số đã cho phép cho giai đoạn kiểm thử này."),
        _ => return warning("Số điện thoại SMS thử nghiệm chưa hợp lệ."),
    }
    let latest = db::opt(
        db::dynamic(format!(
            "SELECT {REQUEST_COLS} FROM public.additional_data_requests WHERE status = 'approved' AND reviewed_by = $1 ORDER BY reviewed_at DESC LIMIT 1"
        ))
        .bind(db::parse_uuid(&rq.user().id)),
        db,
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Chưa có yêu cầu nào do bạn phê duyệt để gửi SMS thử nghiệm."))?;

    let payload = to_payload(latest.get("request_payload"));
    let request_id = latest["id"].as_str().unwrap_or_default();
    let reviewed_at = latest["reviewed_at"].as_str().and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc)).unwrap_or_else(now_ms);
    let (person_name, submitter_name) = match (db::uuid_of(latest.get("person_id")), db::uuid_of(latest.get("submitted_by"))) {
        (Some(p), Some(s)) => notification_names(db, p, s).await?,
        _ => return Err(ApiError::internal("request without person or submitter")),
    };
    let message = approval_sms_message(request_id, &person_name, &submitter_name, &changed_field_list(&payload), reviewed_at);
    let sms = send_approval_sms(&rq.st.http, &test_phone, &message, request_id).await;
    if !sms.ok {
        return warning(sms.error.as_deref().unwrap_or("Không gửi được SMS thử nghiệm."));
    }
    Ok(Reply::ok(json!({ "success": true, "message": "Đã gửi SMS thử nghiệm cho yêu cầu phê duyệt gần nhất." })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn person_values_are_normalised_per_field_kind() {
        let n = |f: &str, v: Value| normalize_person_value(f, Some(&v));
        assert_eq!(n("is_deceased", json!("true")), Some(json!(true)));
        assert_eq!(n("is_deceased", json!("yes")), None);
        assert_eq!(n("birth_order", json!("2")), Some(json!(2)));
        assert_eq!(n("birth_order", json!("")), Some(Value::Null));
        assert_eq!(n("birth_order", json!("abc")), None);
        assert_eq!(n("gender", json!("robot")), None);
        assert_eq!(n("note", json!("  Ghi chú  ")), Some(json!("Ghi chú")));
        assert_eq!(n("note", json!("  ")), Some(Value::Null));
        assert_eq!(n("full_name", json!("  ")), None);
        assert_eq!(normalize_person_value("generation", None), Some(Value::Null));
    }

    #[test]
    fn only_real_changes_are_kept_with_their_previous_values() {
        let current = as_object(Some(&json!({ "full_name": "Phạm Đức Anh", "note": null, "birth_order": 1, "is_deceased": false })));
        let proposed =
            as_object(Some(&json!({ "note": "  Ghi chú E2E  ", "birth_order": "2", "full_name": "Phạm Đức Anh", "is_deceased": "false", "bogus": 1 })));
        let (changes, before) = build_changed_fields(&PERSON_SPEC, &proposed, &current, normalize_person_value);
        assert_eq!(Value::Object(changes), json!({ "birth_order": 2, "note": "Ghi chú E2E" }));
        assert_eq!(Value::Object(before), json!({ "birth_order": 1, "note": null }));
        let (private, private_before) = build_changed_fields(
            &PRIVATE_SPEC,
            &as_object(Some(&json!({ "occupation": "Bác sĩ", "phone_number": " " }))),
            &Map::new(),
            normalize_private_value,
        );
        assert_eq!(Value::Object(private), json!({ "occupation": "Bác sĩ" }));
        assert_eq!(Value::Object(private_before), json!({ "occupation": null }));
    }

    #[test]
    fn telegram_text_lists_changes_relationships_and_note() {
        let payload = to_payload(Some(&json!({
            "person_changes": { "note": "x", "birth_order": 2 },
            "private_changes": { "occupation": "y" },
            "relationship_additions": [
                { "direction": "child", "relationship_type": "biological_child", "target_person_name": "Con Mới", "target_is_new": true },
                { "direction": "spouse", "relationship_type": "marriage", "target_person_name": "Vợ", "target_is_new": false },
            ],
        })));
        assert_eq!(changed_field_list(&payload), ["ghi chú", "thứ tự sinh", "nghề nghiệp", "quan hệ gia phả"]);
        let text = telegram_text(&TelegramMessage {
            event: "approved",
            request_id: "r-1",
            person_name: "Phạm Đức Anh",
            submitter_name: "Member Fixture",
            payload: &payload,
            decision_note: Some(" ok "),
        });
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(lines[0], "[YÊU CẦU ĐÃ PHÊ DUYỆT] Yêu cầu bổ sung dữ liệu");
        assert_eq!(lines[4], "Các trường thay đổi: ghi chú, thứ tự sinh, nghề nghiệp, quan hệ gia phả");
        assert_eq!(lines[5], "Thông tin quan hệ gia phả: child:biological_child:Con Mới (mới) | spouse:marriage:Vợ");
        assert_eq!(lines[6], "Ghi chú xử lý: ok");
        assert!(lines[7].starts_with("Link quản trị: ") && lines[7].ends_with("/dashboard/additional-data-requests?request=r-1"));
        assert_eq!(to_payload(None), json!({ "person_changes": {}, "private_changes": {}, "relationship_additions": [], "submitter_note": null }));
    }
}
