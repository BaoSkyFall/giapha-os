//! Database helpers: rows are turned into JSON objects with the same value formats the Prisma
//! client produced (uuid strings, ISO-8601 millisecond timestamps, plain numbers).

use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{Map, Value};
use sqlx::postgres::{PgArguments, PgConnection, PgPool, PgRow};
use sqlx::query::Query;
use sqlx::{AssertSqlSafe, Column, Postgres, QueryBuilder, Row, TypeInfo};
use uuid::Uuid;

pub type Tx = sqlx::Transaction<'static, Postgres>;
pub type Q<'a> = Query<'a, Postgres, PgArguments>;

/// A query from dynamically assembled SQL text. Callers only interpolate constant fragments
/// (column lists, clauses); every value is a bind parameter.
pub fn dynamic(sql: String) -> Q<'static> {
    sqlx::query(AssertSqlSafe(sql))
}

pub fn row_json(row: &PgRow) -> Value {
    let mut out = Map::new();
    for (i, col) in row.columns().iter().enumerate() {
        out.insert(col.name().to_string(), col_json(row, i, col.type_info().name()));
    }
    Value::Object(out)
}

pub fn rows_json(rows: &[PgRow]) -> Vec<Value> {
    rows.iter().map(row_json).collect()
}

fn col_json(row: &PgRow, i: usize, ty: &str) -> Value {
    fn opt<T>(r: Result<Option<T>, sqlx::Error>, f: impl FnOnce(T) -> Value) -> Value {
        match r {
            Ok(Some(v)) => f(v),
            Ok(None) => Value::Null,
            Err(e) => {
                tracing::error!(error = %e, "column decode failed");
                Value::Null
            }
        }
    }
    match ty {
        "UUID" => opt(row.try_get::<Option<Uuid>, _>(i), |v| Value::String(v.to_string())),
        "BOOL" => opt(row.try_get::<Option<bool>, _>(i), Value::Bool),
        "INT2" => opt(row.try_get::<Option<i16>, _>(i), |v| v.into()),
        "INT4" => opt(row.try_get::<Option<i32>, _>(i), |v| v.into()),
        "INT8" => opt(row.try_get::<Option<i64>, _>(i), |v| v.into()),
        "FLOAT4" => opt(row.try_get::<Option<f32>, _>(i), |v| float_json(v as f64)),
        "FLOAT8" => opt(row.try_get::<Option<f64>, _>(i), float_json),
        "TIMESTAMPTZ" => opt(row.try_get::<Option<DateTime<Utc>>, _>(i), |v| Value::String(crate::util::iso(&v))),
        "DATE" => opt(row.try_get::<Option<NaiveDate>, _>(i), |v| Value::String(v.format("%Y-%m-%d").to_string())),
        "JSON" | "JSONB" => opt(row.try_get::<Option<Value>, _>(i), |v| v),
        _ => opt(row.try_get_unchecked::<Option<String>, _>(i), Value::String),
    }
}

/// JavaScript prints integral doubles without a fraction (`1`, not `1.0`).
pub fn float_json(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    }
}

pub async fn all(q: Q<'_>, db: &PgPool) -> Result<Vec<Value>, sqlx::Error> {
    Ok(rows_json(&q.fetch_all(db).await?))
}

pub async fn opt(q: Q<'_>, db: &PgPool) -> Result<Option<Value>, sqlx::Error> {
    Ok(q.fetch_optional(db).await?.as_ref().map(row_json))
}

pub async fn all_tx(q: Q<'_>, tx: &mut Tx) -> Result<Vec<Value>, sqlx::Error> {
    Ok(rows_json(&q.fetch_all(&mut **tx).await?))
}

pub async fn opt_tx(q: Q<'_>, tx: &mut Tx) -> Result<Option<Value>, sqlx::Error> {
    Ok(q.fetch_optional(&mut **tx).await?.as_ref().map(row_json))
}

/// Binds an optional JSON scalar to an `int4` column parameter.
pub fn int_of(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_i64).or_else(|| v.and_then(Value::as_f64).filter(|f| f.fract() == 0.0).map(|f| f as i64))
}

pub fn uuid_of(v: Option<&Value>) -> Option<Uuid> {
    v.and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok())
}

pub fn parse_uuid(s: &str) -> Option<Uuid> {
    if crate::util::is_uuid(s) { Uuid::parse_str(s).ok() } else { None }
}

/// Column lists in Prisma model order (the order object keys were serialized in).
pub const PERSON_COLS: &str = "id, full_name, gender, birth_year, birth_month, birth_day, death_year, death_month, \
    death_day, is_deceased, is_in_law, birth_order, generation, other_names, avatar_url, note, created_at, \
    updated_at, birth_date_text, death_date_text, branch, name_search";
pub const RELATIONSHIP_COLS: &str = "id, type, person_a, person_b, note, created_at, updated_at";
pub const PROFILE_COLS: &str = "id, role, is_active, created_at, updated_at, phone_number, phone_auth_expires_at, \
    full_name, birth_year, birth_month, birth_day, branch, generation, address, profile_completed_at";
pub const PRIVATE_COLS: &str = "person_id, phone_number, occupation, current_residence, created_at, updated_at";
pub const BLOG_POST_COLS: &str = "id, title, slug, content, excerpt, cover_image_url, status, is_featured, author_id, \
    published_at, views, created_at, updated_at";

/// Column types of writable fields taken from a validated JSON body.
#[derive(Clone, Copy)]
pub enum Ty {
    Text,
    Int,
    Bool,
    Uuid,
    /// RFC 3339 string -> timestamptz
    Timestamp,
    /// A PostgreSQL enum type name.
    Enum(&'static str),
}

/// Appends `v` as a bind parameter for a column of type `ty`.
pub fn push_val(qb: &mut QueryBuilder<Postgres>, v: &Value, ty: Ty) {
    match ty {
        Ty::Text => {
            qb.push_bind(v.as_str().map(str::to_string));
        }
        Ty::Int => {
            qb.push_bind(int_of(Some(v)));
        }
        Ty::Bool => {
            qb.push_bind(v.as_bool());
        }
        Ty::Uuid => {
            qb.push_bind(uuid_of(Some(v)));
        }
        Ty::Timestamp => {
            qb.push_bind(v.as_str().and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc)));
        }
        Ty::Enum(name) => {
            qb.push_bind(v.as_str().map(str::to_string)).push("::").push(name);
        }
    }
}

/// `INSERT` of the keys present in `data` (other columns take their defaults).
pub async fn insert_row(
    conn: &mut PgConnection,
    table: &str,
    spec: &[(&'static str, Ty)],
    data: &Map<String, Value>,
    returning: &str,
) -> Result<Value, sqlx::Error> {
    let present: Vec<&(&str, Ty)> = spec.iter().filter(|(c, _)| data.contains_key(*c)).collect();
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(format!("INSERT INTO {table} "));
    if present.is_empty() {
        qb.push("DEFAULT VALUES");
    } else {
        qb.push("(").push(present.iter().map(|(c, _)| *c).collect::<Vec<_>>().join(", ")).push(") VALUES (");
        for (i, (c, ty)) in present.iter().enumerate() {
            if i > 0 {
                qb.push(", ");
            }
            push_val(&mut qb, &data[*c], *ty);
        }
        qb.push(")");
    }
    qb.push(" RETURNING ").push(returning);
    Ok(row_json(&qb.build().fetch_one(conn).await?))
}

/// `UPDATE` of the keys present in `data`; with none present the row is only read. `None` when
/// no row has `key = id`.
pub async fn update_row(
    conn: &mut PgConnection,
    table: &str,
    spec: &[(&'static str, Ty)],
    data: &Map<String, Value>,
    key: &str,
    id: Uuid,
    returning: &str,
) -> Result<Option<Value>, sqlx::Error> {
    let present: Vec<&(&str, Ty)> = spec.iter().filter(|(c, _)| data.contains_key(*c)).collect();
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new("");
    if present.is_empty() {
        qb.push(format!("SELECT {returning} FROM {table} WHERE {key} = ")).push_bind(id);
    } else {
        qb.push(format!("UPDATE {table} SET "));
        for (i, (c, ty)) in present.iter().enumerate() {
            if i > 0 {
                qb.push(", ");
            }
            qb.push(*c).push(" = ");
            push_val(&mut qb, &data[*c], *ty);
        }
        qb.push(format!(" WHERE {key} = ")).push_bind(id).push(" RETURNING ").push(returning);
    }
    Ok(qb.build().fetch_optional(conn).await?.as_ref().map(row_json))
}
