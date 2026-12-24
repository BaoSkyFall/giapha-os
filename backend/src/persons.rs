//! persons + person_details_private (`/v1/persons`).

use std::sync::LazyLock;

use serde_json::{Map, Value, json};
use sqlx::{PgConnection, PgPool, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::db::{self, PERSON_COLS, PRIVATE_COLS, RELATIONSHIP_COLS, Ty};
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq};
use crate::users::uuid_param;
use crate::util::{self, js_trim, normalize_for_search, parse_positive_int, tokenize_for_search};
use crate::zod::{self, S, parse_body};

const MEMBER_LIST_PAGE_SIZE: i64 = 24;
const LIST_FILTERS: [&str; 7] = ["all", "male", "female", "in_law_female", "in_law_male", "deceased", "first_child"];
const SEARCH_DEFAULT_LIMIT: i64 = 60;
const SEARCH_MAX_LIMIT: i64 = 120;
pub const FEATURED_ROOT_IDS: [&str; 5] = [
    "0911c310-31cd-43c2-a705-67770bd074df",
    "c8ff761c-4a1d-47ac-9df8-43e27c3c7d0d",
    "ca91c50e-cb44-47a5-adda-9be76dc7ff9f",
    "935408e0-42e6-4a1b-a0f6-7025529e93b5",
    "1442c6b5-ca05-409f-b532-3585fbb2110f",
];
const BIRTH_ORDER: &str = "birth_year ASC NULLS LAST, id ASC";
pub const PERSON_NOT_FOUND: &str = "Không tìm thấy thành viên.";
const CANDIDATE_COLS: &str = "id, full_name, gender, birth_year, birth_month, birth_day";
const GENDERS: [&str; 3] = ["male", "female", "other"];

/// Writable persons columns; name_search is generated and never written.
pub(crate) const PERSON_SPEC: [(&str, Ty); 18] = [
    ("full_name", Ty::Text),
    ("gender", Ty::Enum("gender_enum")),
    ("birth_year", Ty::Int),
    ("birth_month", Ty::Int),
    ("birth_day", Ty::Int),
    ("death_year", Ty::Int),
    ("death_month", Ty::Int),
    ("death_day", Ty::Int),
    ("is_deceased", Ty::Bool),
    ("is_in_law", Ty::Bool),
    ("birth_order", Ty::Int),
    ("generation", Ty::Int),
    ("branch", Ty::Text),
    ("other_names", Ty::Text),
    ("birth_date_text", Ty::Text),
    ("death_date_text", Ty::Text),
    ("avatar_url", Ty::Text),
    ("note", Ty::Text),
];
pub(crate) const PRIVATE_SPEC: [(&str, Ty); 3] = [("phone_number", Ty::Text), ("occupation", Ty::Text), ("current_residence", Ty::Text)];

// ---------------------------------------------------------------- schemas

fn int_or_null() -> S {
    zod::number().int().nullable()
}

fn text_or_null() -> S {
    zod::string().nullable()
}

fn gender() -> S {
    zod::enumeration(&GENDERS).error_map("Giới tính không hợp lệ.")
}

fn person_fields() -> S {
    zod::object(vec![
        ("full_name", zod::string().required_error("Vui lòng nhập họ và tên.").trim().min_msg(1, "Vui lòng nhập họ và tên.")),
        ("gender", gender()),
        ("birth_year", int_or_null()),
        ("birth_month", int_or_null()),
        ("birth_day", int_or_null()),
        ("death_year", int_or_null()),
        ("death_month", int_or_null()),
        ("death_day", int_or_null()),
        ("is_deceased", zod::boolean()),
        ("is_in_law", zod::boolean()),
        ("birth_order", int_or_null()),
        ("generation", int_or_null()),
        ("branch", text_or_null()),
        ("other_names", text_or_null()),
        ("birth_date_text", text_or_null()),
        ("death_date_text", text_or_null()),
        ("avatar_url", text_or_null()),
        ("note", text_or_null()),
    ])
    .strict()
}

fn private_fields() -> S {
    zod::object(vec![("phone_number", text_or_null()), ("occupation", text_or_null()), ("current_residence", text_or_null())]).partial().strict()
}

static PRIVATE_SCHEMA: LazyLock<S> = LazyLock::new(private_fields);
static CREATE_SCHEMA: LazyLock<S> =
    LazyLock::new(|| person_fields().partial().required(&["full_name", "gender"]).extend(vec![("private", private_fields().optional())]));
static UPDATE_SCHEMA: LazyLock<S> = LazyLock::new(|| person_fields().partial().extend(vec![("private", private_fields().optional())]));
static BULK_UPDATE_SCHEMA: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![(
        "updates",
        zod::array(zod::object(vec![("id", zod::string().uuid_msg("Mã không hợp lệ.")), ("generation", int_or_null()), ("birth_order", int_or_null())]))
            .max(10000),
    )])
});
static BULK_CHILDREN_SCHEMA: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![
        (
            "children",
            zod::array(zod::object(vec![
                ("name", zod::string()),
                ("gender", gender()),
                ("birthYear", zod::union(vec![zod::string(), zod::number()]).optional()),
            ]))
            .max(100),
        ),
        ("spouseId", zod::string().optional().nullable()),
    ])
});
static QUICK_SPOUSE_SCHEMA: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![
        ("full_name", zod::string().required_error("Vui lòng nhập tên Vợ/Chồng.").trim().min_msg(1, "Vui lòng nhập tên Vợ/Chồng.")),
        ("birth_year", zod::union(vec![zod::string(), zod::number()]).optional().nullable()),
        ("gender", zod::enumeration(&GENDERS).optional()),
        ("note", zod::string().optional().nullable()),
    ])
});

// ---------------------------------------------------------------- validation

fn is_valid_date(day: Option<i64>, month: Option<i64>, year: Option<i64>) -> bool {
    if day.is_some_and(|d| !(1..=31).contains(&d)) || month.is_some_and(|m| !(1..=12).contains(&m)) || year.is_some_and(|y| y < 1) {
        return false;
    }
    match (day, month) {
        (Some(d), Some(m)) => d <= util::days_in_month(year.unwrap_or(2000), m),
        _ => true,
    }
}

/// MemberForm validation, applied to the row as it will be stored.
fn validate_person(p: &Map<String, Value>) -> Result<(), ApiError> {
    let int = |k: &str| db::int_of(p.get(k));
    let deceased = p.get("is_deceased") == Some(&json!(true));
    if !is_valid_date(int("birth_day"), int("birth_month"), int("birth_year")) {
        return Err(ApiError::bad_request("Ngày sinh không hợp lệ. Vui lòng kiểm tra lại."));
    }
    if deceased && !is_valid_date(int("death_day"), int("death_month"), int("death_year")) {
        return Err(ApiError::bad_request("Ngày mất không hợp lệ. Vui lòng kiểm tra lại."));
    }
    if deceased && matches!((int("birth_year"), int("death_year")), (Some(b), Some(d)) if d < b) {
        return Err(ApiError::bad_request("Năm mất phải lớn hơn hoặc bằng năm sinh."));
    }
    Ok(())
}

/// A year typed as text or number: its leading integer, `None` when empty or not a number.
fn parse_year(v: Option<&Value>) -> Option<i64> {
    let text = util::js_to_string(v.filter(|v| !v.is_null())?);
    if js_trim(&text).is_empty() {
        return None;
    }
    util::js_parse_int(&text)
}

// ---------------------------------------------------------------- queries

pub async fn get_person(db: &PgPool, id: Uuid) -> Result<Value, ApiError> {
    db::opt(db::dynamic(format!("SELECT {PERSON_COLS} FROM public.persons WHERE id = $1")).bind(id), db)
        .await?
        .ok_or_else(|| ApiError::not_found(PERSON_NOT_FOUND))
}

fn push_name_search(qb: &mut QueryBuilder<Postgres>, tokens: &[String]) {
    for token in tokens {
        qb.push(" AND name_search ILIKE ").push_bind(format!("%{token}%"));
    }
}

async fn list_all(db: &PgPool) -> Result<Vec<Value>, sqlx::Error> {
    db::all(db::dynamic(format!("SELECT {PERSON_COLS} FROM public.persons ORDER BY {BIRTH_ORDER}")), db).await
}

/// `?all=1` -> `{ persons }` (single query); otherwise the paginated members list.
pub async fn list(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    if matches!(rq.q("all"), Some("1") | Some("true")) {
        return Ok(Reply::ok(json!({ "persons": list_all(db).await? })));
    }
    let page = parse_positive_int(rq.q("page")).unwrap_or(1);
    let page_size = parse_positive_int(rq.q("pageSize")).unwrap_or(MEMBER_LIST_PAGE_SIZE).min(200);
    let filter = rq.q("filter").filter(|f| LIST_FILTERS.contains(f)).unwrap_or("all");
    let generation = parse_positive_int(rq.q("generation"));
    let branch = js_trim(rq.q("branch").unwrap_or(""));
    let tokens = tokenize_for_search(rq.q("q").unwrap_or(""));

    let filtered = |select: &str| {
        let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(format!("SELECT {select} FROM public.persons WHERE TRUE"));
        push_name_search(&mut qb, &tokens);
        if let Some(g) = generation {
            qb.push(" AND generation = ").push_bind(g);
        }
        if !branch.is_empty() {
            qb.push(" AND branch ILIKE ").push_bind(format!("%{branch}%"));
        }
        qb.push(match filter {
            "male" => " AND gender = 'male'",
            "female" => " AND gender = 'female'",
            "in_law_female" => " AND gender = 'female' AND is_in_law",
            "in_law_male" => " AND gender = 'male' AND is_in_law",
            "deceased" => " AND is_deceased",
            "first_child" => " AND birth_order = 1",
            _ => "",
        });
        qb
    };
    let order = match rq.q("sort").unwrap_or("") {
        "birth_asc" => "birth_year ASC NULLS LAST",
        "birth_desc" => "birth_year DESC NULLS LAST",
        "name_asc" => "full_name ASC",
        "name_desc" => "full_name DESC",
        "updated_asc" => "updated_at ASC",
        "generation_asc" => "generation ASC NULLS LAST, birth_order ASC NULLS LAST",
        "generation_desc" => "generation DESC NULLS LAST, birth_order DESC NULLS LAST",
        _ => "updated_at DESC",
    };

    let mut tx = db.begin().await?;
    let mut rows_q = filtered(PERSON_COLS);
    rows_q.push(format!(" ORDER BY {order}, id ASC OFFSET ")).push_bind((page - 1).saturating_mul(page_size)).push(" LIMIT ").push_bind(page_size);
    let rows = rows_q.build().fetch_all(&mut *tx).await?;
    let total: i64 = filtered("count(*) AS total").build().fetch_one(&mut *tx).await?.try_get("total")?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "persons": db::rows_json(&rows), "total": total, "page": page, "pageSize": page_size })))
}

/// `{ ok, persons, traceId }`: featured roots first when the query is empty.
pub async fn search(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    let limit = parse_positive_int(rq.q("limit")).unwrap_or(SEARCH_DEFAULT_LIMIT).min(SEARCH_MAX_LIMIT);
    let query = js_trim(rq.q("q").unwrap_or(""));
    let persons = if normalize_for_search(query).is_empty() {
        let featured_ids: Vec<Uuid> = FEATURED_ROOT_IDS.iter().filter_map(|id| Uuid::parse_str(id).ok()).collect();
        let featured = db::all(db::dynamic(format!("SELECT {PERSON_COLS} FROM public.persons WHERE id = ANY($1)")).bind(featured_ids.clone()), db).await?;
        let mut ordered: Vec<Value> = FEATURED_ROOT_IDS.iter().filter_map(|id| featured.iter().find(|p| p["id"].as_str() == Some(id)).cloned()).collect();
        if ordered.len() as i64 >= limit {
            ordered.truncate(limit as usize);
        } else {
            let rest = db::all(
                db::dynamic(format!("SELECT {PERSON_COLS} FROM public.persons WHERE id <> ALL($1) ORDER BY {BIRTH_ORDER} LIMIT $2"))
                    .bind(featured_ids)
                    .bind(limit - ordered.len() as i64),
                db,
            )
            .await?;
            ordered.extend(rest);
        }
        ordered
    } else {
        let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(format!("SELECT {PERSON_COLS} FROM public.persons WHERE TRUE"));
        push_name_search(&mut qb, &tokenize_for_search(query));
        qb.push(format!(" ORDER BY {BIRTH_ORDER} LIMIT ")).push_bind(limit);
        let rows = qb.build().fetch_all(db).await?;
        db::rows_json(&rows)
    };
    Ok(Reply::ok(json!({ "ok": true, "persons": persons, "traceId": Uuid::new_v4().to_string() })))
}

/// Relationship pickers: `q` (2+ chars) -> full_name ILIKE, limit 5; else the 10 most recent.
pub async fn lookup(rq: Rq) -> ApiResult {
    let term = rq.q("q").unwrap_or("");
    let exclude = match rq.q("exclude").filter(|e| !e.is_empty()) {
        Some(raw) => Some(Uuid::parse_str(raw).map_err(|e| ApiError::internal(format!("invalid exclude id: {e}")))?),
        None => None,
    };
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(format!("SELECT {CANDIDATE_COLS} FROM public.persons WHERE TRUE"));
    if let Some(id) = exclude {
        qb.push(" AND id <> ").push_bind(id);
    }
    if term.encode_utf16().count() >= 2 {
        qb.push(" AND full_name ILIKE ").push_bind(format!("%{term}%")).push(" LIMIT 5");
    } else {
        qb.push(" ORDER BY created_at DESC LIMIT 10");
    }
    let rows = qb.build().fetch_all(&rq.st.db).await?;
    Ok(Reply::ok(json!({ "persons": db::rows_json(&rows) })))
}

pub async fn get(rq: Rq) -> ApiResult {
    Ok(Reply::ok(get_person(&rq.st.db, uuid_param(&rq, "id")?).await?))
}

pub async fn get_private(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    get_person(&rq.st.db, id).await?;
    let row = db::opt(db::dynamic(format!("SELECT {PRIVATE_COLS} FROM public.person_details_private WHERE person_id = $1")).bind(id), &rq.st.db).await?;
    Ok(Reply::ok(row.unwrap_or_else(|| json!({}))))
}

async fn upsert_private_in(conn: &mut PgConnection, id: Uuid, private: &Map<String, Value>) -> Result<Value, sqlx::Error> {
    let present: Vec<&(&str, Ty)> = PRIVATE_SPEC.iter().filter(|(c, _)| private.contains_key(*c)).collect();
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new("INSERT INTO public.person_details_private (person_id");
    for (c, _) in &present {
        qb.push(", ").push(*c);
    }
    qb.push(") VALUES (").push_bind(id);
    for (c, ty) in &present {
        qb.push(", ");
        db::push_val(&mut qb, &private[*c], *ty);
    }
    qb.push(") ON CONFLICT (person_id) DO UPDATE SET person_id = EXCLUDED.person_id");
    for (c, _) in &present {
        qb.push(format!(", {c} = EXCLUDED.{c}"));
    }
    qb.push(" RETURNING ").push(PRIVATE_COLS);
    Ok(db::row_json(&qb.build().fetch_one(conn).await?))
}

/// Splits a validated body into the person columns and the optional `private` object.
fn split_private(mut input: Value) -> (Map<String, Value>, Option<Map<String, Value>>) {
    let mut fields = input.as_object_mut().map(std::mem::take).unwrap_or_default();
    let private = match fields.shift_remove("private") {
        Some(Value::Object(p)) => Some(p),
        _ => None,
    };
    (fields, private)
}

pub async fn create(rq: Rq) -> ApiResult {
    let (fields, private) = split_private(parse_body(&CREATE_SCHEMA, rq.body.as_ref())?);
    validate_person(&fields)?;
    let mut tx = rq.st.db.begin().await?;
    let person = db::insert_row(&mut tx, "public.persons", &PERSON_SPEC, &fields, PERSON_COLS).await?;
    if let Some(private) = private {
        let id = db::uuid_of(person.get("id")).ok_or_else(|| ApiError::internal("created person without id"))?;
        upsert_private_in(&mut tx, id, &private).await?;
    }
    tx.commit().await?;
    Ok(Reply::created(person))
}

pub async fn update(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let (fields, private) = split_private(parse_body(&UPDATE_SCHEMA, rq.body.as_ref())?);
    let mut merged = get_person(&rq.st.db, id).await?.as_object().cloned().unwrap_or_default();
    merged.extend(fields.clone());
    validate_person(&merged)?;
    let mut tx = rq.st.db.begin().await?;
    let person = db::update_row(&mut tx, "public.persons", &PERSON_SPEC, &fields, "id", id, PERSON_COLS)
        .await?
        .ok_or_else(|| ApiError::internal("person disappeared during update"))?;
    if let Some(private) = private {
        upsert_private_in(&mut tx, id, &private).await?;
    }
    tx.commit().await?;
    Ok(Reply::ok(person))
}

pub async fn upsert_private(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let private = parse_body(&PRIVATE_SCHEMA, rq.body.as_ref())?;
    get_person(&rq.st.db, id).await?;
    let mut conn = rq.st.db.acquire().await?;
    Ok(Reply::ok(upsert_private_in(&mut conn, id, private.as_object().unwrap_or(&Map::new())).await?))
}

/// Refused while relationships exist.
pub async fn remove(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let db = &rq.st.db;
    get_person(db, id).await?;
    if sqlx::query("SELECT 1 FROM public.relationships WHERE person_a = $1 OR person_b = $1 LIMIT 1").bind(id).fetch_optional(db).await?.is_some() {
        return Err(ApiError::new(409, "Không thể xoá. Vui lòng xoá hết các mối quan hệ gia đình của người này trước."));
    }
    let deleted = sqlx::query("DELETE FROM public.persons WHERE id = $1").bind(id).execute(db).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::internal("person disappeared during delete"));
    }
    Ok(Reply::ok(json!({ "success": true })))
}

/// LineageManager: apply generation/birth_order updates in one transaction.
pub async fn bulk_update(rq: Rq) -> ApiResult {
    let body = parse_body(&BULK_UPDATE_SCHEMA, rq.body.as_ref())?;
    let updates = body["updates"].as_array().cloned().unwrap_or_default();
    if updates.is_empty() {
        return Ok(Reply::ok(json!({ "updated": 0 })));
    }
    let mut tx = rq.st.db.begin().await?;
    for u in &updates {
        let updated = sqlx::query("UPDATE public.persons SET generation = $2, birth_order = $3 WHERE id = $1")
            .bind(db::uuid_of(u.get("id")))
            .bind(db::int_of(u.get("generation")))
            .bind(db::int_of(u.get("birth_order")))
            .execute(&mut *tx)
            .await?;
        if updated.rows_affected() == 0 {
            return Err(ApiError::not_found(PERSON_NOT_FOUND));
        }
    }
    tx.commit().await?;
    Ok(Reply::ok(json!({ "updated": updates.len() })))
}

/// SyncFamilyButton: spouses get the person's branch + generation; children get the branch,
/// generation + 1 and a per-gender birth_order by created_at.
pub async fn sync_family(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let person = get_person(&rq.st.db, id).await?;
    let branch = person["branch"].as_str().map(str::to_string);
    let generation = person["generation"].as_i64();
    let mut tx = rq.st.db.begin().await?;

    let marriages = sqlx::query("SELECT person_a, person_b FROM public.relationships WHERE type = 'marriage' AND (person_a = $1 OR person_b = $1)")
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
    let mut spouse_ids: Vec<Uuid> = Vec::with_capacity(marriages.len());
    for m in &marriages {
        let (a, b): (Uuid, Uuid) = (m.try_get("person_a")?, m.try_get("person_b")?);
        spouse_ids.push(if a == id { b } else { a });
    }
    let mut updated = 0u64;
    if !spouse_ids.is_empty() {
        updated += sqlx::query("UPDATE public.persons SET branch = $2, generation = COALESCE($3, generation) WHERE id = ANY($1)")
            .bind(&spouse_ids)
            .bind(&branch)
            .bind(generation)
            .execute(&mut *tx)
            .await?
            .rows_affected();
    }

    let child_ids: Vec<Uuid> = sqlx::query("SELECT person_b FROM public.relationships WHERE person_a = $1 AND type IN ('biological_child', 'adopted_child')")
        .bind(id)
        .fetch_all(&mut *tx)
        .await?
        .iter()
        .map(|r| r.try_get("person_b"))
        .collect::<Result<_, _>>()?;
    if !child_ids.is_empty() {
        let children = sqlx::query("SELECT id, gender::text AS gender FROM public.persons WHERE id = ANY($1) ORDER BY created_at ASC")
            .bind(&child_ids)
            .fetch_all(&mut *tx)
            .await?;
        let (mut male_order, mut female_order) = (0i64, 0i64);
        for child in &children {
            let child_id: Uuid = child.try_get("id")?;
            let birth_order = match child.try_get::<String, _>("gender")?.as_str() {
                "male" => {
                    male_order += 1;
                    Some(male_order)
                }
                "female" => {
                    female_order += 1;
                    Some(female_order)
                }
                _ => None,
            };
            sqlx::query("UPDATE public.persons SET branch = $2, generation = COALESCE($3, generation), birth_order = COALESCE($4, birth_order) WHERE id = $1")
                .bind(child_id)
                .bind(&branch)
                .bind(generation.map(|g| g + 1))
                .bind(birth_order)
                .execute(&mut *tx)
                .await?;
            updated += 1;
        }
    }
    tx.commit().await?;
    Ok(Reply::ok(json!({ "updated": updated, "spouses": spouse_ids.len(), "children": child_ids.len() })))
}

/// RelationshipManager bulk add: create children (+ links to this parent and an optional spouse).
pub async fn add_children(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let input = parse_body(&BULK_CHILDREN_SCHEMA, rq.body.as_ref())?;
    let db = &rq.st.db;
    let parent = get_person(db, id).await?;
    let children: Vec<&Value> =
        input["children"].as_array().map(|c| c.iter().filter(|c| !js_trim(c["name"].as_str().unwrap_or("")).is_empty()).collect()).unwrap_or_default();
    if children.is_empty() {
        return Err(ApiError::bad_request("Vui lòng nhập ít nhất tên của 1 người con."));
    }
    let spouse_id = match input["spouseId"].as_str().filter(|s| !s.is_empty() && *s != "unknown") {
        Some(raw) => {
            let spouse = Uuid::parse_str(raw).map_err(|e| ApiError::internal(format!("invalid spouse id: {e}")))?;
            if sqlx::query("SELECT 1 FROM public.persons WHERE id = $1").bind(spouse).fetch_optional(db).await?.is_none() {
                return Err(ApiError::not_found(PERSON_NOT_FOUND));
            }
            Some(spouse)
        }
        None => None,
    };

    let mut tx = db.begin().await?;
    let existing = sqlx::query(
        "SELECT gender::text AS gender, birth_order FROM public.persons
          WHERE id IN (SELECT person_b FROM public.relationships WHERE person_a = $1 AND type IN ('biological_child', 'adopted_child'))",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let (mut male_counter, mut female_counter) = (0i64, 0i64);
    for c in &existing {
        let order = c.try_get::<Option<i32>, _>("birth_order")?.map(i64::from).unwrap_or(0);
        match c.try_get::<String, _>("gender")?.as_str() {
            "male" => male_counter = male_counter.max(order),
            "female" => female_counter = female_counter.max(order),
            _ => {}
        }
    }

    let mut created = Vec::with_capacity(children.len());
    for child in children {
        let mut data = Map::new();
        data.insert("full_name".into(), json!(js_trim(child["name"].as_str().unwrap_or(""))));
        data.insert("gender".into(), child["gender"].clone());
        if let Some(year) = parse_year(child.get("birthYear")) {
            data.insert("birth_year".into(), json!(year));
        }
        if let Some(g) = parent["generation"].as_i64() {
            data.insert("generation".into(), json!(g + 1));
        }
        match child["gender"].as_str() {
            Some("male") => {
                male_counter += 1;
                data.insert("birth_order".into(), json!(male_counter));
            }
            Some("female") => {
                female_counter += 1;
                data.insert("birth_order".into(), json!(female_counter));
            }
            _ => {}
        }
        if let Some(branch) = parent["branch"].as_str().filter(|b| !b.is_empty()) {
            data.insert("branch".into(), json!(branch));
        }
        let person = db::insert_row(&mut tx, "public.persons", &PERSON_SPEC, &data, PERSON_COLS).await?;
        let child_id = db::uuid_of(person.get("id"));
        for parent_id in [Some(id), spouse_id].into_iter().flatten() {
            sqlx::query("INSERT INTO public.relationships (person_a, person_b, type) VALUES ($1, $2, 'biological_child')")
                .bind(parent_id)
                .bind(child_id)
                .execute(&mut *tx)
                .await?;
        }
        created.push(person);
    }
    tx.commit().await?;
    Ok(Reply::created(json!({ "created": created.len(), "persons": created })))
}

/// RelationshipManager quick add: new person (opposite gender by default) + marriage.
pub async fn add_spouse(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    let input = parse_body(&QUICK_SPOUSE_SCHEMA, rq.body.as_ref())?;
    let person = get_person(&rq.st.db, id).await?;
    let gender = input["gender"].as_str().unwrap_or(if person["gender"] == json!("female") { "male" } else { "female" });
    let mut data = Map::new();
    data.insert("full_name".into(), json!(js_trim(input["full_name"].as_str().unwrap_or(""))));
    data.insert("gender".into(), json!(gender));
    if let Some(year) = parse_year(input.get("birth_year")) {
        data.insert("birth_year".into(), json!(year));
    }
    let note = input["note"].as_str().map(js_trim).filter(|n| !n.is_empty());

    let mut tx = rq.st.db.begin().await?;
    let spouse = db::insert_row(&mut tx, "public.persons", &PERSON_SPEC, &data, PERSON_COLS).await?;
    let relationship = db::row_json(
        &db::dynamic(format!(
            "INSERT INTO public.relationships (person_a, person_b, type, note) VALUES ($1, $2, 'marriage', $3) RETURNING {RELATIONSHIP_COLS}"
        ))
        .bind(id)
        .bind(db::uuid_of(spouse.get("id")))
        .bind(note)
        .fetch_one(&mut *tx)
        .await?,
    );
    tx.commit().await?;
    Ok(Reply::created(json!({ "person": spouse, "relationship": relationship })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(r: Result<Value, ApiError>) -> String {
        r.unwrap_err().body["error"].as_str().unwrap().to_string()
    }

    #[test]
    fn create_requires_name_and_gender() {
        assert_eq!(err(parse_body(&CREATE_SCHEMA, None)), "Vui lòng nhập họ và tên.");
        assert_eq!(err(parse_body(&CREATE_SCHEMA, Some(&json!({ "full_name": "  " })))), "Vui lòng nhập họ và tên.");
        assert_eq!(err(parse_body(&CREATE_SCHEMA, Some(&json!({ "full_name": "A" })))), "Giới tính không hợp lệ.");
        assert_eq!(err(parse_body(&CREATE_SCHEMA, Some(&json!({ "full_name": "A", "gender": "x" })))), "Giới tính không hợp lệ.");
        let ok = parse_body(&CREATE_SCHEMA, Some(&json!({ "full_name": " A ", "gender": "male", "birth_year": null }))).unwrap();
        assert_eq!(ok, json!({ "full_name": "A", "gender": "male", "birth_year": null }));
    }

    #[test]
    fn unknown_keys_and_wrong_types_are_rejected() {
        assert_eq!(
            err(parse_body(&CREATE_SCHEMA, Some(&json!({ "full_name": "A", "gender": "male", "name_search": "x" })))),
            "Unrecognized key(s) in object: 'name_search'"
        );
        assert_eq!(err(parse_body(&UPDATE_SCHEMA, Some(&json!({ "birth_year": "1990" })))), "Expected number, received string");
        assert_eq!(err(parse_body(&UPDATE_SCHEMA, Some(&json!({ "birth_year": 1990.5 })))), "Expected integer, received float");
        assert_eq!(err(parse_body(&UPDATE_SCHEMA, Some(&json!({ "private": { "email": "x" } })))), "Unrecognized key(s) in object: 'email'");
        assert_eq!(parse_body(&UPDATE_SCHEMA, Some(&json!({}))).unwrap(), json!({}));
    }

    #[test]
    fn bulk_schemas() {
        assert_eq!(err(parse_body(&BULK_UPDATE_SCHEMA, Some(&json!({})))), "Dữ liệu không hợp lệ.");
        assert_eq!(
            err(parse_body(&BULK_UPDATE_SCHEMA, Some(&json!({ "updates": [{ "id": "x", "generation": 1, "birth_order": null }] })))),
            "Mã không hợp lệ."
        );
        assert_eq!(err(parse_body(&BULK_CHILDREN_SCHEMA, Some(&json!({ "children": [{ "name": "A", "gender": "?" }] })))), "Giới tính không hợp lệ.");
        assert_eq!(err(parse_body(&QUICK_SPOUSE_SCHEMA, Some(&json!({})))), "Vui lòng nhập tên Vợ/Chồng.");
    }

    #[test]
    fn date_validation_follows_the_member_form() {
        let person = |v: Value| v.as_object().cloned().unwrap();
        assert!(validate_person(&person(json!({ "birth_day": 29, "birth_month": 2, "birth_year": 2024 }))).is_ok());
        assert!(validate_person(&person(json!({ "birth_day": 29, "birth_month": 2, "birth_year": 2023 }))).is_err());
        assert!(validate_person(&person(json!({ "birth_day": 30, "birth_month": 2 }))).is_err());
        assert!(validate_person(&person(json!({ "birth_month": 13 }))).is_err());
        assert!(validate_person(&person(json!({ "birth_year": 0 }))).is_err());
        // death dates only matter for the deceased
        assert!(validate_person(&person(json!({ "death_month": 13 }))).is_ok());
        assert!(validate_person(&person(json!({ "is_deceased": true, "death_month": 13 }))).is_err());
        assert!(validate_person(&person(json!({ "is_deceased": true, "birth_year": 1950, "death_year": 1940 }))).is_err());
        assert!(validate_person(&person(json!({ "is_deceased": false, "birth_year": 1950, "death_year": 1940 }))).is_ok());
    }

    #[test]
    fn years_typed_as_text_or_number() {
        assert_eq!(parse_year(Some(&json!("1990"))), Some(1990));
        assert_eq!(parse_year(Some(&json!(1990))), Some(1990));
        assert_eq!(parse_year(Some(&json!(" "))), None);
        assert_eq!(parse_year(Some(&json!("abc"))), None);
        assert_eq!(parse_year(Some(&Value::Null)), None);
        assert_eq!(parse_year(None), None);
    }
}
