//! relationships (`/v1/relationships`, `/v1/persons/:id/relationships`).

use std::sync::LazyLock;

use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::db::{self, RELATIONSHIP_COLS};
use crate::error::{ApiError, ApiResult, is_fk_violation, is_unique_violation};
use crate::http::{Reply, Rq};
use crate::persons::PERSON_NOT_FOUND;
use crate::users::uuid_param;
use crate::zod::{self, S, parse_body};

static CREATE_SCHEMA: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![
        ("person_a", zod::string().required_error("Thiếu thành viên.").uuid_msg("Mã không hợp lệ.")),
        ("person_b", zod::string().required_error("Thiếu thành viên.").uuid_msg("Mã không hợp lệ.")),
        ("type", zod::enumeration(&["marriage", "biological_child", "adopted_child"]).error_map("Loại quan hệ không hợp lệ.")),
        ("note", zod::string().nullable().optional()),
    ])
});

/// Every relationship in one query.
pub async fn all(rq: Rq) -> ApiResult {
    let rows = db::all(db::dynamic(format!("SELECT {RELATIONSHIP_COLS} FROM public.relationships ORDER BY id ASC")), &rq.st.db).await?;
    Ok(Reply::ok(json!({ "relationships": rows })))
}

fn target(row: &sqlx::postgres::PgRow, prefix: &str) -> Result<Value, sqlx::Error> {
    Ok(json!({
        "id": row.try_get::<Uuid, _>(format!("{prefix}_id").as_str())?.to_string(),
        "full_name": row.try_get::<String, _>(format!("{prefix}_full_name").as_str())?,
        "gender": row.try_get::<String, _>(format!("{prefix}_gender").as_str())?,
        "avatar_url": row.try_get::<Option<String>, _>(format!("{prefix}_avatar_url").as_str())?,
    }))
}

const WITH_BOTH_SIDES: &str = "
    SELECT r.id, r.type::text AS type, r.person_a, r.person_b, r.note,
           a.id AS a_id, a.full_name AS a_full_name, a.gender::text AS a_gender, a.avatar_url AS a_avatar_url,
           b.id AS b_id, b.full_name AS b_full_name, b.gender::text AS b_gender, b.avatar_url AS b_avatar_url
      FROM public.relationships r
      JOIN public.persons a ON a.id = r.person_a
      JOIN public.persons b ON b.id = r.person_b";

/// This person's relationships with the other side attached, plus the spouses of its children
/// as `child_in_law` entries.
pub async fn for_person(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let db = &rq.st.db;
    if sqlx::query("SELECT 1 FROM public.persons WHERE id = $1").bind(id).fetch_optional(db).await?.is_none() {
        return Err(ApiError::not_found(PERSON_NOT_FOUND));
    }
    let as_a = db::dynamic(format!("{WITH_BOTH_SIDES} WHERE r.person_a = $1")).bind(id).fetch_all(db).await?;
    let as_b = db::dynamic(format!("{WITH_BOTH_SIDES} WHERE r.person_b = $1")).bind(id).fetch_all(db).await?;

    let mut out = Vec::new();
    let mut children: Vec<Uuid> = Vec::new();
    // I am A (parent / spouse): B is the other side; I am B (child / spouse): A is the other side.
    for (rows, other, non_marriage) in [(&as_a, "b", "child"), (&as_b, "a", "parent")] {
        for r in rows {
            let kind: String = r.try_get("type")?;
            let direction = if kind == "marriage" { "spouse" } else { non_marriage };
            if direction == "child" {
                children.push(r.try_get("b_id")?);
            }
            out.push(json!({
                "id": r.try_get::<Uuid, _>("id")?.to_string(),
                "type": kind,
                "direction": direction,
                "targetPerson": target(r, other)?,
                "note": r.try_get::<Option<String>, _>("note")?,
            }));
        }
    }

    if !children.is_empty() {
        let marriages = db::dynamic(format!("{WITH_BOTH_SIDES} WHERE r.type = 'marriage' AND (r.person_a = ANY($1) OR r.person_b = ANY($1))"))
            .bind(&children)
            .fetch_all(db)
            .await?;
        for m in &marriages {
            let a_is_child = children.contains(&m.try_get::<Uuid, _>("person_a")?);
            let (child, spouse) = if a_is_child { ("a", "b") } else { ("b", "a") };
            let child_name: String = m.try_get(format!("{child}_full_name").as_str())?;
            let spouse_gender: String = m.try_get(format!("{spouse}_gender").as_str())?;
            let mut label = match spouse_gender.as_str() {
                "female" => format!("Con dâu (vợ của {child_name})"),
                "male" => format!("Con rể (chồng của {child_name})"),
                _ => format!("Vợ/chồng của {child_name}"),
            };
            if let Some(note) = m.try_get::<Option<String>, _>("note")?.filter(|n| !n.is_empty()) {
                label.push_str(&format!(" - {note}"));
            }
            out.push(json!({
                "id": format!("{}_inlaw", m.try_get::<Uuid, _>("id")?),
                "type": "marriage",
                "direction": "child_in_law",
                "targetPerson": target(m, spouse)?,
                "note": label,
            }));
        }
    }
    Ok(Reply::ok(json!({ "relationships": out })))
}

pub async fn create(rq: Rq) -> ApiResult {
    let input = parse_body(&CREATE_SCHEMA, rq.body.as_ref())?;
    if input["person_a"] == input["person_b"] {
        return Err(ApiError::bad_request("Không thể tạo mối quan hệ với chính mình."));
    }
    let inserted = db::dynamic(format!(
        "INSERT INTO public.relationships (person_a, person_b, type, note) VALUES ($1, $2, $3::relationship_type_enum, $4) RETURNING {RELATIONSHIP_COLS}"
    ))
    .bind(db::uuid_of(input.get("person_a")))
    .bind(db::uuid_of(input.get("person_b")))
    .bind(input["type"].as_str())
    .bind(input["note"].as_str().filter(|n| !n.is_empty()))
    .fetch_one(&rq.st.db)
    .await;
    match inserted {
        Ok(row) => Ok(Reply::created(db::row_json(&row))),
        Err(e) if is_unique_violation(&e) => Err(ApiError::new(409, "Mối quan hệ này đã tồn tại.")),
        Err(e) if is_fk_violation(&e) => Err(ApiError::not_found(PERSON_NOT_FOUND)),
        Err(e) => Err(e.into()),
    }
}

pub async fn remove(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let deleted = sqlx::query("DELETE FROM public.relationships WHERE id = $1").bind(id).execute(&rq.st.db).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::not_found("Không tìm thấy mối quan hệ."));
    }
    Ok(Reply::ok(json!({ "success": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_schema_messages() {
        let err = |v: Value| parse_body(&CREATE_SCHEMA, Some(&v)).unwrap_err().body["error"].as_str().unwrap().to_string();
        assert_eq!(err(json!({})), "Thiếu thành viên.");
        assert_eq!(err(json!({ "person_a": "x", "person_b": "y", "type": "marriage" })), "Mã không hợp lệ.");
        let id = "10000000-0000-4000-8000-000000000001";
        assert_eq!(err(json!({ "person_a": id, "person_b": id, "type": "friend" })), "Loại quan hệ không hợp lệ.");
        assert!(parse_body(&CREATE_SCHEMA, Some(&json!({ "person_a": id, "person_b": id, "type": "marriage", "note": null }))).is_ok());
    }
}
