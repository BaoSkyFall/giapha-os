//! Service-to-service endpoints for the AI (rag) service (`/v1/ai`): no user auth,
//! `X-AI-Service-Key` only. The vector operator lives in `public`, so raw SQL schema-qualifies it.

use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq, json_body};
use crate::util::{js_trim, sha256_hex};
use crate::zod::{self, S};

const EMBEDDING_DIM: usize = 384;
/// HNSW ef_search default
const MAX_K: f64 = 40.0;
const INSERT_BATCH: usize = 500;

fn embedding() -> S {
    zod::array(zod::number()).len(EMBEDDING_DIM)
}

fn unique_keys(rows: &Value) -> bool {
    let rows = rows.as_array().map(Vec::as_slice).unwrap_or_default();
    rows.iter().map(|r| r["source_key"].as_str().unwrap_or_default()).collect::<HashSet<_>>().len() == rows.len()
}

fn document_rows() -> S {
    let row = zod::object(vec![
        ("source_key", zod::string().min(1)),
        ("content", zod::string()),
        ("metadata", zod::record()),
        ("embedding", embedding()),
        ("content_hash", zod::string().min(1).optional()),
    ]);
    zod::array(row).refine(unique_keys, "duplicate source_key")
}

static VECTOR_SEARCH: LazyLock<S> = LazyLock::new(|| {
    zod::object(vec![("embedding", embedding()), ("k", zod::number().int().gte(1.0).lte(MAX_K).default(json!(6))), ("filter", zod::record().optional())])
});
static PUT_DOCUMENTS: LazyLock<S> = LazyLock::new(|| zod::object(vec![("documents", document_rows())]));
static PATCH_DOCUMENTS: LazyLock<S> =
    LazyLock::new(|| zod::object(vec![("upserts", document_rows().default(json!([]))), ("deletes", zod::array(zod::string().min(1)).default(json!([])))]));

/// 400 in the NestJS `BadRequestException(string[])` shape: the first five issues.
fn parse_body(schema: &S, body: Option<&Value>) -> Result<Value, ApiError> {
    schema.parse(body).map(|v| v.unwrap_or(Value::Null)).map_err(|issues| {
        let text: Vec<String> = issues.iter().take(5).map(|i| format!("{}: {}", i.path_str(), i.message)).collect();
        ApiError::nest(400, json!(text))
    })
}

/// pgvector text literal, e.g. `[0.1,0.2]`.
fn vector_literal(embedding: &Value) -> String {
    let parts: Vec<String> = embedding.as_array().into_iter().flatten().map(|n| n.as_f64().unwrap_or(0.0).to_string()).collect();
    format!("[{}]", parts.join(","))
}

/// persons (all columns except name_search), relationships, and the allow-listed private columns
/// used by ingest. Rows keep physical order (no ORDER BY). `?include=blog` adds published posts
/// with category/tag names.
pub async fn graph_snapshot(rq: Rq) -> ApiResult {
    let include_blog = rq.q("include").unwrap_or("").split(',').any(|s| js_trim(s) == "blog");
    let db = &rq.st.db;
    let person_cols = db::PERSON_COLS.replace(", name_search", "");
    let persons = db::all(db::dynamic(format!("SELECT {person_cols} FROM public.persons")), db).await?;
    let relationships = db::all(db::dynamic(format!("SELECT {} FROM public.relationships", db::RELATIONSHIP_COLS)), db).await?;
    let private = db::all(sqlx::query("SELECT person_id, phone_number, occupation, current_residence FROM public.person_details_private"), db).await?;
    let mut out = Map::new();
    out.insert("persons".into(), json!(persons));
    out.insert("relationships".into(), json!(relationships));
    out.insert("person_details_private".into(), json!(private));
    if include_blog {
        out.insert("blog_posts".into(), json!(blog_posts(db).await?));
    }
    Ok(Reply::ok(Value::Object(out)))
}

/// Join-table physical order, names via lookup maps.
async fn blog_posts(db: &sqlx::PgPool) -> Result<Vec<Value>, sqlx::Error> {
    let posts =
        db::all(sqlx::query("SELECT id, title, slug, excerpt, content, published_at, updated_at FROM public.blog_posts WHERE status = 'published'"), db)
            .await?;
    let names = |rows: Vec<Value>| -> HashMap<String, Value> {
        rows.into_iter().map(|r| (r["id"].as_str().unwrap_or_default().to_string(), r["name"].clone())).collect()
    };
    let categories = names(db::all(sqlx::query("SELECT id, name FROM public.blog_categories"), db).await?);
    let tags = names(db::all(sqlx::query("SELECT id, name FROM public.blog_tags"), db).await?);
    let group = |links: Vec<Value>, key: &str, lookup: &HashMap<String, Value>| -> HashMap<String, Vec<Value>> {
        let mut out: HashMap<String, Vec<Value>> = HashMap::new();
        for l in links {
            let name = lookup.get(l[key].as_str().unwrap_or_default()).cloned().unwrap_or_else(|| json!(""));
            out.entry(l["post_id"].as_str().unwrap_or_default().to_string()).or_default().push(name);
        }
        out
    };
    let post_categories = group(db::all(sqlx::query("SELECT post_id, category_id FROM public.blog_post_categories"), db).await?, "category_id", &categories);
    let post_tags = group(db::all(sqlx::query("SELECT post_id, tag_id FROM public.blog_post_tags"), db).await?, "tag_id", &tags);
    Ok(posts
        .into_iter()
        .map(|mut p| {
            let id = p["id"].as_str().unwrap_or_default().to_string();
            p["categories"] = json!(post_categories.get(&id).cloned().unwrap_or_default());
            p["tags"] = json!(post_tags.get(&id).cloned().unwrap_or_default());
            p
        })
        .collect())
}

/// Same SQL shape as match_documents. `exact` (default) disables index scans for the
/// transaction so the planner does a sequential scan with an exact sort; `hnsw` keeps the
/// index with ef_search = GREATEST(40, k).
pub async fn vector_search(rq: Rq) -> ApiResult {
    let input = parse_body(&VECTOR_SEARCH, rq.body.as_ref())?;
    let q = vector_literal(&input["embedding"]);
    let filter = json_body(input.get("filter").unwrap_or(&json!({})));
    let k = db::int_of(input.get("k")).unwrap_or(6);
    let mut tx = rq.st.db.begin().await?;
    if rq.st.cfg.ai_vector_search_hnsw {
        sqlx::query("SELECT set_config('hnsw.ef_search', GREATEST(40, $1::int)::text, true)").bind(k as i32).execute(&mut *tx).await?;
    } else {
        sqlx::query("SET LOCAL enable_indexscan = off").execute(&mut *tx).await?;
        sqlx::query("SET LOCAL enable_bitmapscan = off").execute(&mut *tx).await?;
    }
    let sql = "SELECT id, content, metadata,
                      1 - (embedding OPERATOR(public.<=>) $1::public.vector) AS similarity
                 FROM documents
                WHERE metadata @> $2::jsonb
                ORDER BY embedding OPERATOR(public.<=>) $1::public.vector
                LIMIT $3";
    let hits = db::all_tx(sqlx::query(sql).bind(q).bind(filter).bind(k), &mut tx).await?;
    tx.commit().await?;
    Ok(Reply::ok(json!(hits)))
}

pub async fn documents_index(rq: Rq) -> ApiResult {
    let sql = "SELECT source_key, content_hash FROM documents WHERE source_key IS NOT NULL ORDER BY source_key";
    Ok(Reply::ok(json!(db::all(sqlx::query(sql), &rq.st.db).await?)))
}

async fn write_rows(tx: &mut db::Tx, rows: &[Value], upsert: bool) -> Result<(), sqlx::Error> {
    let conflict = if upsert {
        "ON CONFLICT (source_key) DO UPDATE SET
           content = EXCLUDED.content, metadata = EXCLUDED.metadata,
           embedding = EXCLUDED.embedding, content_hash = EXCLUDED.content_hash"
    } else {
        ""
    };
    let sql = format!(
        "INSERT INTO documents (content, metadata, embedding, source_key, content_hash)
         SELECT c, m::jsonb, e::public.vector, k, h
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(c, m, e, k, h)
         {conflict}"
    );
    for batch in rows.chunks(INSERT_BATCH) {
        let text = |key: &str| -> Vec<String> { batch.iter().map(|r| r[key].as_str().unwrap_or_default().to_string()).collect() };
        let contents = text("content");
        let metadata: Vec<String> = batch.iter().map(|r| json_body(&r["metadata"])).collect();
        let embeddings: Vec<String> = batch.iter().map(|r| vector_literal(&r["embedding"])).collect();
        let hashes: Vec<String> = batch
            .iter()
            .map(|r| r["content_hash"].as_str().map(str::to_string).unwrap_or_else(|| sha256_hex(r["content"].as_str().unwrap_or_default())))
            .collect();
        db::dynamic(sql.clone()).bind(contents).bind(metadata).bind(embeddings).bind(text("source_key")).bind(hashes).execute(&mut **tx).await?;
    }
    Ok(())
}

/// Full replace in one transaction.
pub async fn replace_documents(rq: Rq) -> ApiResult {
    let input = parse_body(&PUT_DOCUMENTS, rq.body.as_ref())?;
    let rows = input["documents"].as_array().cloned().unwrap_or_default();
    let mut tx = rq.st.db.begin().await?;
    let deleted = sqlx::query("DELETE FROM documents").execute(&mut *tx).await?.rows_affected();
    write_rows(&mut tx, &rows, false).await?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "deleted": deleted, "inserted": rows.len() })))
}

/// Upserts (by source_key) + deletes in one transaction; keys outside the payload are untouched.
pub async fn patch_documents(rq: Rq) -> ApiResult {
    let input = parse_body(&PATCH_DOCUMENTS, rq.body.as_ref())?;
    let upserts = input["upserts"].as_array().cloned().unwrap_or_default();
    let deletes: Vec<String> = input["deletes"].as_array().into_iter().flatten().filter_map(|d| d.as_str().map(str::to_string)).collect();
    let mut tx = rq.st.db.begin().await?;
    let deleted = if deletes.is_empty() {
        0
    } else {
        sqlx::query("DELETE FROM documents WHERE source_key = ANY($1::text[])").bind(&deletes).execute(&mut *tx).await?.rows_affected()
    };
    write_rows(&mut tx, &upserts, true).await?;
    tx.commit().await?;
    Ok(Reply::ok(json!({ "upserted": upserts.len(), "deleted": deleted })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn messages(schema: &S, body: Value) -> Value {
        parse_body(schema, Some(&body)).expect_err("validation error").body["message"].clone()
    }

    fn doc(key: &str) -> Value {
        json!({ "source_key": key, "content": "c", "metadata": {}, "embedding": vec![0.5; EMBEDDING_DIM] })
    }

    #[test]
    fn vector_search_validates_embedding_and_k() {
        assert_eq!(
            messages(&VECTOR_SEARCH, json!({ "embedding": [1, 2], "k": 99 })),
            json!(["embedding: Array must contain exactly 384 element(s)", "k: Number must be less than or equal to 40"])
        );
        let ok = parse_body(&VECTOR_SEARCH, Some(&json!({ "embedding": vec![0.0; EMBEDDING_DIM] }))).unwrap();
        assert_eq!(ok["k"], json!(6));
        assert_eq!(parse_body(&VECTOR_SEARCH, None).err().unwrap().body["message"], json!([": Required"]));
    }

    #[test]
    fn documents_reject_duplicate_keys() {
        assert_eq!(messages(&PUT_DOCUMENTS, json!({ "documents": [doc("a"), doc("a")] })), json!(["documents: duplicate source_key"]));
        assert!(parse_body(&PUT_DOCUMENTS, Some(&json!({ "documents": [doc("a"), doc("b")] }))).is_ok());
        assert_eq!(parse_body(&PATCH_DOCUMENTS, Some(&json!({}))).unwrap(), json!({ "upserts": [], "deletes": [] }));
        assert_eq!(messages(&PATCH_DOCUMENTS, json!({ "deletes": [""] })), json!(["deletes.0: String must contain at least 1 character(s)"]));
    }

    #[test]
    fn vector_literal_is_a_pgvector_text_value() {
        assert_eq!(vector_literal(&json!([0.1, 2, -3.5])), "[0.1,2,-3.5]");
    }
}
