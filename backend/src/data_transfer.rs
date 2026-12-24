//! Backup / restore of the family tree (`/v1/data-transfer`, admin only): JSON, CSV (ZIP) and
//! GEDCOM export; JSON import replaces every person and relationship in one transaction.

use std::collections::{HashMap, HashSet};
use std::io::Write;

use axum::http::header::CONTENT_DISPOSITION;
use chrono::Utc;
use flate2::Compression;
use flate2::write::DeflateEncoder;
use serde_json::{Map, Value, json};
use sqlx::{Postgres, QueryBuilder};
use uuid::Uuid;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq};
use crate::util::{self, JS_WHITESPACE, js_trim, now_ms};

const PERSON_EXPORT_COLS: &str = "id, full_name, gender, birth_year, birth_month, birth_day, death_year, death_month, death_day, \
    is_deceased, is_in_law, birth_order, generation, other_names, avatar_url, note, branch, birth_date_text, death_date_text, \
    created_at, updated_at";
const RELATIONSHIP_EXPORT_COLS: &str = "id, type, person_a, person_b, note, created_at, updated_at";
const CHUNK: usize = 200;

// ---------------------------------------------------------------- export

fn is_child_type(r: &Value) -> bool {
    matches!(r["type"].as_str(), Some("biological_child" | "adopted_child"))
}

/// Everything, or (with a known root) the root's descendants plus the spouses of each of them.
async fn export_data(db: &sqlx::PgPool, root: Option<&str>) -> Result<Value, sqlx::Error> {
    let mut persons = db::all(db::dynamic(format!("SELECT {PERSON_EXPORT_COLS} FROM public.persons ORDER BY created_at ASC, id ASC")), db).await?;
    let mut relationships =
        db::all(db::dynamic(format!("SELECT {RELATIONSHIP_EXPORT_COLS} FROM public.relationships ORDER BY created_at ASC, id ASC")), db).await?;

    if let Some(root) = root.filter(|root| persons.iter().any(|p| p["id"] == *root)) {
        let id = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let mut children_of: HashMap<String, Vec<String>> = HashMap::new();
        for r in relationships.iter().filter(|r| is_child_type(r)) {
            children_of.entry(id(&r["person_a"])).or_default().push(id(&r["person_b"]));
        }
        let mut included: HashSet<String> = HashSet::from([root.to_string()]);
        let mut stack = vec![root.to_string()];
        while let Some(parent) = stack.pop() {
            for child in children_of.get(&parent).into_iter().flatten() {
                if included.insert(child.clone()) {
                    stack.push(child.clone());
                }
            }
        }
        let descendants = included.clone();
        for r in relationships.iter().filter(|r| r["type"] == "marriage") {
            let (a, b) = (id(&r["person_a"]), id(&r["person_b"]));
            if descendants.contains(&a) {
                included.insert(b.clone());
            }
            if descendants.contains(&b) {
                included.insert(a);
            }
        }
        persons.retain(|p| included.contains(&id(&p["id"])));
        relationships.retain(|r| included.contains(&id(&r["person_a"])) && included.contains(&id(&r["person_b"])));
    }
    Ok(json!({ "version": 2, "timestamp": util::iso(&now_ms()), "persons": persons, "relationships": relationships }))
}

fn csv_cell(v: Option<&Value>) -> String {
    let s = match v {
        None | Some(Value::Null) => return String::new(),
        Some(v @ (Value::Object(_) | Value::Array(_))) => util::json_string(v),
        Some(v) => util::js_to_string(v),
    };
    let needs_quotes = s.contains(['"', ',', '\r', '\n']) || s.starts_with(JS_WHITESPACE) || s.ends_with(JS_WHITESPACE);
    if needs_quotes { format!("\"{}\"", s.replace('"', "\"\"")) } else { s }
}

/// Header from the first row's keys, `,` delimiter, CRLF newlines, quotes only when needed.
fn unparse_csv(rows: &[Value]) -> String {
    let Some(first) = rows.first().and_then(Value::as_object) else { return String::new() };
    let fields: Vec<&String> = first.keys().collect();
    let header = fields.iter().map(|f| csv_cell(Some(&Value::String((*f).clone())))).collect::<Vec<_>>().join(",");
    let lines = rows.iter().map(|r| fields.iter().map(|f| csv_cell(r.get(f.as_str()))).collect::<Vec<_>>().join(","));
    std::iter::once(header).chain(lines).collect::<Vec<_>>().join("\r\n")
}

/// Minimal ZIP archive (deflate, UTF-8 names, no extra fields).
fn zip_files(files: &[(&str, String)]) -> std::io::Result<Vec<u8>> {
    let (mut locals, mut centrals) = (Vec::new(), Vec::new());
    for (name, content) in files {
        let data = content.as_bytes();
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data)?;
        let packed = encoder.finish()?;
        let mut crc = flate2::Crc::new();
        crc.update(data);
        let offset = locals.len() as u32;

        let mut shared = Vec::new(); // the fields both headers repeat
        shared.extend_from_slice(&0x0800u16.to_le_bytes()); // utf-8 names
        shared.extend_from_slice(&8u16.to_le_bytes()); // deflate
        shared.extend_from_slice(&0u32.to_le_bytes()); // time/date
        shared.extend_from_slice(&crc.sum().to_le_bytes());
        shared.extend_from_slice(&(packed.len() as u32).to_le_bytes());
        shared.extend_from_slice(&(data.len() as u32).to_le_bytes());
        shared.extend_from_slice(&(name.len() as u16).to_le_bytes());

        locals.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        locals.extend_from_slice(&20u16.to_le_bytes()); // version needed
        locals.extend_from_slice(&shared);
        locals.extend_from_slice(&0u16.to_le_bytes()); // extra length
        locals.extend_from_slice(name.as_bytes());
        locals.extend_from_slice(&packed);

        centrals.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        centrals.extend_from_slice(&20u16.to_le_bytes()); // version made by
        centrals.extend_from_slice(&20u16.to_le_bytes()); // version needed
        centrals.extend_from_slice(&shared);
        centrals.extend_from_slice(&[0u8; 12]); // extra, comment, disk, attributes
        centrals.extend_from_slice(&offset.to_le_bytes());
        centrals.extend_from_slice(name.as_bytes());
    }
    let mut out = locals;
    let central_offset = out.len() as u32;
    out.extend_from_slice(&centrals);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 4]); // disk numbers
    out.extend_from_slice(&(files.len() as u16).to_le_bytes());
    out.extend_from_slice(&(files.len() as u16).to_le_bytes());
    out.extend_from_slice(&(centrals.len() as u32).to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment length
    Ok(out)
}

const MONTHS: [&str; 12] = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

fn gedcom_id(id: &str) -> String {
    format!("@I{}@", id.replace('-', ""))
}

/// `DAY MON YEAR` with whichever parts are known; `None` when no part is set at all.
fn gedcom_date(p: &Value, prefix: &str) -> Option<String> {
    let part = |name: &str| p[format!("{prefix}_{name}").as_str()].as_i64().filter(|n| *n != 0);
    let (day, month, year) = (part("day"), part("month"), part("year"));
    if day.is_none() && month.is_none() && year.is_none() {
        return None;
    }
    let parts = [
        day.filter(|d| *d > 0).map(|d| format!("{d:02}")),
        month.and_then(|m| usize::try_from(m - 1).ok()).and_then(|m| MONTHS.get(m)).map(|m| m.to_string()),
        year.map(|y| y.to_string()),
    ];
    Some(parts.into_iter().flatten().collect::<Vec<_>>().join(" "))
}

struct Family {
    id: String,
    husb: Option<String>,
    wife: Option<String>,
    children: Vec<String>,
}

/// GEDCOM 7.0 text, byte-identical to the export the frontend used to produce.
fn export_to_gedcom(data: &Value) -> String {
    let empty = Vec::new();
    let persons = data["persons"].as_array().unwrap_or(&empty);
    let relationships = data["relationships"].as_array().unwrap_or(&empty);
    let mut out = String::from("0 HEAD\n1 GEDC\n2 VERS 7.0\n1 SOUR Giapha_OS\n2 NAME Giapha OS\n2 VERS 0.1.0\n");
    let by_id: HashMap<&str, &Value> = persons.iter().filter_map(|p| p["id"].as_str().filter(|id| !id.is_empty()).map(|id| (id, p))).collect();

    for person in persons {
        let Some(id) = person["id"].as_str().filter(|id| !id.is_empty()) else { continue };
        out += &format!("0 {} INDI\n", gedcom_id(id));
        match person["full_name"].as_str().filter(|n| !n.is_empty()) {
            Some(name) => {
                let mut parts: Vec<&str> = js_trim(name).split(' ').collect();
                let last = if parts.len() > 1 { parts.pop().unwrap_or("") } else { "" };
                out += &format!("1 NAME {} /{last}/\n", parts.join(" "));
            }
            None => out += "1 NAME Unknown /Unknown/\n",
        }
        out += match person["gender"].as_str() {
            Some("male") => "1 SEX M\n",
            Some("female") => "1 SEX F\n",
            _ => "1 SEX U\n",
        };
        if let Some(date) = gedcom_date(person, "birth") {
            out += "1 BIRT\n";
            if !date.is_empty() {
                out += &format!("2 DATE {date}\n");
            }
        }
        if person["is_deceased"] == true {
            out += "1 DEAT Y\n";
            if let Some(date) = gedcom_date(person, "death").filter(|d| !d.is_empty()) {
                out += &format!("2 DATE {date}\n");
            }
        }
        if let Some(note) = person["note"].as_str().filter(|n| !n.is_empty()) {
            let mut lines = note.split('\n');
            out += &format!("1 NOTE {}\n", lines.next().unwrap_or(""));
            for line in lines {
                out += &format!("2 CONT {line}\n");
            }
        }
    }

    let mut families: Vec<Family> = Vec::new();
    let pair = |r: &Value| Some((r["person_a"].as_str().filter(|s| !s.is_empty())?.to_string(), r["person_b"].as_str().filter(|s| !s.is_empty())?.to_string()));
    for marriage in relationships.iter().filter(|r| r["type"] == "marriage") {
        let Some((a, b)) = pair(marriage) else { continue };
        let (Some(pa), Some(pb)) = (by_id.get(a.as_str()), by_id.get(b.as_str())) else { continue };
        let pick = |gender: &str, fallback: &String| {
            if pa["gender"] == gender {
                a.clone()
            } else if pb["gender"] == gender {
                b.clone()
            } else {
                fallback.clone()
            }
        };
        families.push(Family { id: format!("F{}", families.len() + 1), husb: Some(pick("male", &a)), wife: Some(pick("female", &b)), children: Vec::new() });
    }
    for child_rel in relationships.iter().filter(|r| is_child_type(r)) {
        let Some((parent, child)) = pair(child_rel) else { continue };
        let found = families.iter().position(|f| f.husb.as_deref() == Some(&parent) || f.wife.as_deref() == Some(&parent));
        let index = match found {
            Some(i) => i,
            None => {
                let Some(p) = by_id.get(parent.as_str()) else { continue };
                families.push(Family {
                    id: format!("F{}", families.len() + 1),
                    husb: (p["gender"] == "male").then(|| parent.clone()),
                    wife: (p["gender"] == "female").then(|| parent.clone()),
                    children: Vec::new(),
                });
                families.len() - 1
            }
        };
        if !families[index].children.contains(&child) {
            families[index].children.push(child);
        }
    }
    for family in &families {
        out += &format!("0 @{}@ FAM\n", family.id);
        if let Some(husb) = &family.husb {
            out += &format!("1 HUSB {}\n", gedcom_id(husb));
        }
        if let Some(wife) = &family.wife {
            out += &format!("1 WIFE {}\n", gedcom_id(wife));
        }
        for child in &family.children {
            out += &format!("1 CHIL {}\n", gedcom_id(child));
        }
    }
    out + "0 TRLR\n"
}

/// `format=json` (default) | `csv` (ZIP of persons.csv + relationships.csv) | `gedcom`.
pub async fn export(rq: Rq) -> ApiResult {
    let data = export_data(&rq.st.db, rq.q("root").filter(|r| !r.is_empty())).await?;
    let attachment = |ext: &str| format!("attachment; filename=\"giapha-export-{}.{ext}\"", Utc::now().format("%Y-%m-%d"));
    match rq.q("format") {
        Some("csv") => {
            let rows = |key: &str| data[key].as_array().cloned().unwrap_or_default();
            let zip = zip_files(&[("persons.csv", unparse_csv(&rows("persons"))), ("relationships.csv", unparse_csv(&rows("relationships")))])
                .map_err(ApiError::internal)?;
            Ok(Reply::raw(zip, "application/zip").header(CONTENT_DISPOSITION, attachment("zip")))
        }
        Some("gedcom" | "ged") => Ok(Reply::raw(export_to_gedcom(&data), "text/plain; charset=utf-8").header(CONTENT_DISPOSITION, attachment("ged"))),
        _ => Ok(Reply::ok(data)),
    }
}

// ---------------------------------------------------------------- import

#[derive(Clone, Copy)]
enum Kind {
    Uuid,
    Text,
    Int,
    Bool,
    Enum(&'static str),
}

struct Col {
    name: &'static str,
    kind: Kind,
    /// NOT NULL without a default: a missing or null value is an error.
    required: bool,
    /// `""` is stored as NULL.
    blank_as_null: bool,
    /// A missing value takes the column default instead of NULL.
    defaulted: bool,
}

const fn col(name: &'static str, kind: Kind) -> Col {
    Col { name, kind, required: false, blank_as_null: true, defaulted: false }
}

const GENDER: Kind = Kind::Enum("gender_enum");
const PERSON_COLS: [Col; 19] = [
    Col { name: "id", kind: Kind::Uuid, required: false, blank_as_null: false, defaulted: true },
    Col { name: "full_name", kind: Kind::Text, required: true, blank_as_null: false, defaulted: false },
    Col { name: "gender", kind: GENDER, required: true, blank_as_null: false, defaulted: false },
    col("birth_year", Kind::Int),
    col("birth_month", Kind::Int),
    col("birth_day", Kind::Int),
    col("death_year", Kind::Int),
    col("death_month", Kind::Int),
    col("death_day", Kind::Int),
    Col { name: "is_deceased", kind: Kind::Bool, required: false, blank_as_null: false, defaulted: false },
    Col { name: "is_in_law", kind: Kind::Bool, required: false, blank_as_null: false, defaulted: false },
    col("birth_order", Kind::Int),
    col("generation", Kind::Int),
    col("other_names", Kind::Text),
    col("avatar_url", Kind::Text),
    col("note", Kind::Text),
    col("branch", Kind::Text),
    col("birth_date_text", Kind::Text),
    col("death_date_text", Kind::Text),
];
const RELATIONSHIP_COLS: [Col; 4] = [
    Col { name: "type", kind: Kind::Enum("relationship_type_enum"), required: true, blank_as_null: false, defaulted: false },
    Col { name: "person_a", kind: Kind::Uuid, required: true, blank_as_null: false, defaulted: false },
    Col { name: "person_b", kind: Kind::Uuid, required: true, blank_as_null: false, defaulted: false },
    col("note", Kind::Text),
];

fn enum_values(name: &str) -> &'static [&'static str] {
    match name {
        "gender_enum" => &["male", "female", "other"],
        _ => &["marriage", "biological_child", "adopted_child"],
    }
}

fn provided(v: &Value) -> &'static str {
    match v {
        Value::Null => "Null",
        Value::Bool(_) => "Boolean",
        Value::Number(n) if n.is_f64() => "Float",
        Value::Number(_) => "Int",
        Value::String(_) => "String",
        Value::Array(_) => "List",
        Value::Object(_) => "Object",
    }
}

/// The value a backup row gives a column: blanks become NULL, booleans default to false.
fn cell<'a>(c: &Col, row: &'a Value) -> Option<&'a Value> {
    let v = row.get(c.name).filter(|v| !(c.blank_as_null && v.as_str() == Some("")));
    match (c.kind, v) {
        (Kind::Bool, None | Some(Value::Null)) => Some(&Value::Bool(false)),
        _ => v,
    }
}

/// Type errors first, then values no column can hold, with the wording clients saw before.
fn validate(cols: &[Col], rows: &[Value]) -> Result<(), String> {
    for row in rows {
        for c in cols {
            let v = cell(c, row);
            let nullable = !c.required && !c.defaulted && !matches!(c.kind, Kind::Bool);
            if matches!(v, None | Some(Value::Null)) {
                if c.required || (c.defaulted && v.is_some()) {
                    return Err(format!("Argument `{}` is missing.", c.name));
                }
                continue;
            }
            let v = v.unwrap_or(&Value::Null);
            let expected = match c.kind {
                Kind::Uuid | Kind::Text | Kind::Enum(_) if !v.is_string() => "String",
                Kind::Int if !v.is_number() => "Int",
                Kind::Bool if !v.is_boolean() => "Boolean",
                _ => continue,
            };
            let or_null = if nullable { " or Null" } else { "" };
            return Err(format!("Argument `{}`: Invalid value provided. Expected {expected}{or_null}, provided {}.", c.name, provided(v)));
        }
    }
    for row in rows {
        for c in cols {
            match (c.kind, cell(c, row)) {
                (Kind::Enum(name), Some(Value::String(s))) if !enum_values(name).contains(&s.as_str()) => {
                    return Err(format!("Invalid value for argument `{}`. Expected {name}.", c.name));
                }
                (Kind::Uuid, Some(Value::String(s))) => {
                    if Uuid::parse_str(s).is_err() {
                        return Err(format!("Inconsistent column data: Error creating UUID, {}", uuid_error(s)));
                    }
                }
                (Kind::Int, Some(Value::Number(n))) => {
                    let truncated = n.as_f64().map(f64::trunc).unwrap_or_default();
                    if truncated.abs() > i32::MAX as f64 {
                        return Err(format!("Unable to fit integer value '{truncated}' into an INT4 (32-bit signed integer)."));
                    }
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// Why `input` is not a UUID, in the words the previous backend's driver used.
fn uuid_error(input: &str) -> String {
    let (body, offset, simple) = match input.as_bytes() {
        [b'{', .., b'}'] => (&input[1..input.len() - 1], 1, false),
        _ => match input.strip_prefix("urn:uuid:") {
            Some(rest) => (rest, "urn:uuid:".len(), false),
            None => (input, 0, true),
        },
    };
    let mut hyphens = Vec::new();
    for (index, character) in body.char_indices() {
        if character == '-' {
            hyphens.push(index);
        } else if !character.is_ascii_hexdigit() {
            return format!(
                "invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `{character}` at {}",
                index + offset + 1
            );
        }
    }
    if hyphens.is_empty() && simple {
        return format!("invalid length: expected length 32 for simple format, found {}", input.len());
    }
    if hyphens.len() != 4 {
        return format!("invalid group count: expected 5, found {}", hyphens.len() + 1);
    }
    const STARTS: [usize; 5] = [0, 9, 14, 19, 24];
    const LENGTHS: [usize; 5] = [8, 4, 4, 4, 12];
    let group = (0..4).find(|i| hyphens[*i] != STARTS[i + 1] - 1).unwrap_or(4);
    let found = if group < 4 { hyphens[group].saturating_sub(STARTS[group]) } else { input.len().saturating_sub(STARTS[4]) };
    format!("invalid group length in group {group}: expected {}, found {found}", LENGTHS[group])
}

fn database_message(e: &sqlx::Error) -> String {
    let Some(d) = e.as_database_error() else { return e.to_string() };
    if d.is_foreign_key_violation() {
        return format!("Foreign key constraint violated on the constraint: `{}`", d.constraint().unwrap_or_default());
    }
    if d.is_unique_violation() {
        let fields = match d.constraint() {
            Some("persons_pkey") => "(`id`)".to_string(),
            Some(c) if c.starts_with("relationships_person_a_person_b_type") => "(`person_a`,`person_b`,`type`)".to_string(),
            other => format!("`{}`", other.unwrap_or_default()),
        };
        return format!("Unique constraint failed on the fields: {fields}");
    }
    d.message().to_string()
}

async fn insert_chunk(tx: &mut db::Tx, table: &str, cols: &[Col], rows: &[Value]) -> Result<(), String> {
    validate(cols, rows)?;
    let names = cols.iter().map(|c| c.name).collect::<Vec<_>>().join(", ");
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(format!("INSERT INTO {table} ({names}) "));
    qb.push_values(rows, |mut b, row| {
        for c in cols {
            match (c.kind, cell(c, row).filter(|v| !v.is_null())) {
                (_, None) if c.defaulted => {
                    b.push("DEFAULT");
                }
                (Kind::Uuid, v) => {
                    b.push_bind(v.and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok()));
                }
                (Kind::Text, v) => {
                    b.push_bind(v.and_then(Value::as_str).map(str::to_string));
                }
                (Kind::Int, v) => {
                    b.push_bind(v.and_then(Value::as_f64).map(|n| n.trunc() as i32));
                }
                (Kind::Bool, v) => {
                    b.push_bind(v.and_then(Value::as_bool).unwrap_or(false));
                }
                (Kind::Enum(name), v) => {
                    b.push_bind(v.and_then(Value::as_str).map(str::to_string)).push_unseparated(format!("::public.{name}"));
                }
            }
        }
    });
    qb.build().execute(&mut **tx).await.map(|_| ()).map_err(|e| database_message(&e))
}

/// Replaces all persons and relationships; any bad row rolls the whole restore back.
pub async fn import(rq: Rq) -> ApiResult {
    let body = rq.body_or_empty();
    let (Some(persons), Some(relationships)) = (body.get("persons").and_then(Value::as_array), body.get("relationships").and_then(Value::as_array)) else {
        return Err(ApiError::bad_request("Dữ liệu không hợp lệ. Vui lòng kiểm tra lại file JSON."));
    };
    if persons.is_empty() {
        return Err(ApiError::bad_request("File backup trống — không có thành viên nào để phục hồi."));
    }
    let failed = |prefix: String, detail: String| {
        tracing::warn!(target: "data-transfer", "{prefix}: {detail}");
        ApiError::bad_request(format!("{prefix}: {detail}"))
    };
    let as_rows = |items: &[Value]| -> Vec<Value> { items.iter().map(|v| if v.is_object() { v.clone() } else { Value::Object(Map::new()) }).collect() };
    let (persons, relationships) = (as_rows(persons), as_rows(relationships));

    let mut tx = rq.st.db.begin().await?;
    if let Err(e) = sqlx::query("DELETE FROM public.relationships").execute(&mut *tx).await {
        return Err(failed("Lỗi khi xoá relationships cũ".into(), database_message(&e)));
    }
    if let Err(e) = sqlx::query("DELETE FROM public.persons").execute(&mut *tx).await {
        return Err(failed("Lỗi khi xoá persons cũ".into(), database_message(&e)));
    }
    for (i, chunk) in persons.chunks(CHUNK).enumerate() {
        insert_chunk(&mut tx, "public.persons", &PERSON_COLS, chunk).await.map_err(|e| failed(format!("Lỗi khi import persons (chunk {})", i + 1), e))?;
    }
    for (i, chunk) in relationships.chunks(CHUNK).enumerate() {
        insert_chunk(&mut tx, "public.relationships", &RELATIONSHIP_COLS, chunk)
            .await
            .map_err(|e| failed(format!("Lỗi khi import relationships (chunk {})", i + 1), e))?;
    }
    tx.commit().await?;
    Ok(Reply::ok(json!({ "success": true, "imported": { "persons": persons.len(), "relationships": relationships.len() } })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::DeflateDecoder;
    use std::io::Read;

    #[test]
    fn csv_matches_papaparse_defaults() {
        assert_eq!(unparse_csv(&[]), "");
        let rows = [
            json!({ "id": "p1", "full_name": "Nguyễn, Văn \"A\"", "birth_year": 1950, "is_deceased": true, "note": null, "meta": { "a": 1 } }),
            json!({ "id": "p2", "full_name": " leading", "birth_year": null, "is_deceased": false, "note": "dòng 1\ndòng 2", "meta": null }),
        ];
        assert_eq!(
            unparse_csv(&rows),
            "id,full_name,birth_year,is_deceased,note,meta\r\n\
             p1,\"Nguyễn, Văn \"\"A\"\"\",1950,true,,\"{\"\"a\"\":1}\"\r\n\
             p2,\" leading\",,false,\"dòng 1\ndòng 2\","
        );
    }

    #[test]
    fn zip_round_trips() {
        let content = "id,full_name\r\np1,Phạm Văn Tổ".repeat(40);
        let zip = zip_files(&[("persons.csv", content.clone()), ("relationships.csv", String::new())]).unwrap();
        assert_eq!(&zip[..4], b"PK\x03\x04");
        assert_eq!(&zip[zip.len() - 22..zip.len() - 18], b"PK\x05\x06");
        let u32_at = |at: usize| u32::from_le_bytes(zip[at..at + 4].try_into().unwrap()) as usize;
        let (packed_len, raw_len, name_len) = (u32_at(18), u32_at(22), u16::from_le_bytes([zip[26], zip[27]]) as usize);
        assert_eq!((raw_len, &zip[30..30 + name_len]), (content.len(), b"persons.csv".as_slice()));
        let mut unpacked = String::new();
        DeflateDecoder::new(&zip[30 + name_len..30 + name_len + packed_len]).read_to_string(&mut unpacked).unwrap();
        assert_eq!(unpacked, content);
        let mut crc = flate2::Crc::new();
        crc.update(content.as_bytes());
        assert_eq!(u32_at(14) as u32, crc.sum());
        // end record: 2 entries, central directory right after the local entries
        assert_eq!(u16::from_le_bytes([zip[zip.len() - 12], zip[zip.len() - 11]]), 2);
    }

    #[test]
    fn gedcom_export() {
        let data = json!({
            "persons": [
                { "id": "10000000-0000-4000-8000-000000000001", "full_name": " Phạm Văn Tổ ", "gender": "male", "birth_year": 1900, "birth_month": 2, "birth_day": 5,
                  "is_deceased": true, "death_year": 1980, "note": "dòng 1\ndòng 2" },
                { "id": "10000000-0000-4000-8000-000000000002", "full_name": "Bà", "gender": "female", "birth_month": 13, "is_deceased": false },
                { "id": "10000000-0000-4000-8000-000000000003", "full_name": null, "gender": "other", "is_deceased": true },
            ],
            "relationships": [
                { "type": "marriage", "person_a": "10000000-0000-4000-8000-000000000002", "person_b": "10000000-0000-4000-8000-000000000001" },
                { "type": "biological_child", "person_a": "10000000-0000-4000-8000-000000000001", "person_b": "10000000-0000-4000-8000-000000000003" },
                { "type": "adopted_child", "person_a": "10000000-0000-4000-8000-000000000003", "person_b": "10000000-0000-4000-8000-000000000002" },
            ],
        });
        assert_eq!(
            export_to_gedcom(&data),
            "0 HEAD\n1 GEDC\n2 VERS 7.0\n1 SOUR Giapha_OS\n2 NAME Giapha OS\n2 VERS 0.1.0\n\
             0 @I10000000000040008000000000000001@ INDI\n1 NAME Phạm Văn /Tổ/\n1 SEX M\n1 BIRT\n2 DATE 05 FEB 1900\n1 DEAT Y\n2 DATE 1980\n1 NOTE dòng 1\n2 CONT dòng 2\n\
             0 @I10000000000040008000000000000002@ INDI\n1 NAME Bà //\n1 SEX F\n1 BIRT\n\
             0 @I10000000000040008000000000000003@ INDI\n1 NAME Unknown /Unknown/\n1 SEX U\n1 DEAT Y\n\
             0 @F1@ FAM\n1 HUSB @I10000000000040008000000000000001@\n1 WIFE @I10000000000040008000000000000002@\n1 CHIL @I10000000000040008000000000000003@\n\
             0 @F2@ FAM\n1 CHIL @I10000000000040008000000000000002@\n\
             0 TRLR\n"
        );
    }

    #[test]
    fn import_rows_are_validated_with_the_previous_wording() {
        let err = |cols: &[Col], row: Value| validate(cols, &[row]).err().unwrap();
        assert_eq!(err(&PERSON_COLS, json!({ "gender": "male" })), "Argument `full_name` is missing.");
        assert_eq!(err(&PERSON_COLS, json!({ "full_name": "A", "gender": "robot" })), "Invalid value for argument `gender`. Expected gender_enum.");
        assert_eq!(err(&PERSON_COLS, json!({ "full_name": "A", "gender": "male", "id": null })), "Argument `id` is missing.");
        assert_eq!(
            err(&PERSON_COLS, json!({ "full_name": "A", "gender": "male", "id": "abc" })),
            "Inconsistent column data: Error creating UUID, invalid length: expected length 32 for simple format, found 3"
        );
        assert_eq!(
            err(&PERSON_COLS, json!({ "full_name": "A", "gender": "male", "birth_year": "1990" })),
            "Argument `birth_year`: Invalid value provided. Expected Int or Null, provided String."
        );
        assert_eq!(
            err(&PERSON_COLS, json!({ "full_name": "A", "gender": "male", "is_deceased": "x" })),
            "Argument `is_deceased`: Invalid value provided. Expected Boolean, provided String."
        );
        assert_eq!(
            err(&PERSON_COLS, json!({ "full_name": 5, "gender": "male" })),
            "Argument `full_name`: Invalid value provided. Expected String, provided Int."
        );
        assert_eq!(
            err(&RELATIONSHIP_COLS, json!({ "type": "marriage", "person_a": "x", "person_b": "10000000-0000-4000-8000-000000000001" })),
            "Inconsistent column data: Error creating UUID, invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `x` at 1"
        );
        assert_eq!(
            err(&RELATIONSHIP_COLS, json!({ "type": "marriage", "person_a": "10000000-0000-4000-8000-000000000001" })),
            "Argument `person_b` is missing."
        );
        assert_eq!(
            err(&RELATIONSHIP_COLS, json!({ "type": "marriage", "person_a": "a", "person_b": "b", "note": 5 })),
            "Argument `note`: Invalid value provided. Expected String or Null, provided Int."
        );
        let ok = json!({ "full_name": "A", "gender": "other", "birth_year": "", "birth_order": 2.7, "note": "", "is_deceased": null });
        assert!(validate(&PERSON_COLS, &[ok]).is_ok());
    }
}
