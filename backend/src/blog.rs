//! Blog (`/v1/blog`): published posts and taxonomy for everyone, management for editors/admins.

use std::sync::LazyLock;

use serde_json::{Map, Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::db::{self, BLOG_POST_COLS, Ty};
use crate::error::{ApiError, ApiResult, is_fk_violation, is_unique_violation};
use crate::http::{ADMIN, EDITOR, Reply, Rq};
use crate::util::{is_uuid, js_parse_int, js_trim};
use crate::zod::{self, S};

const CATEGORY_COLS: &str = "id, name, slug, color, created_at";
const TAG_COLS: &str = "id, name, created_at";
const NIL_UUID: &str = "00000000-0000-0000-0000-000000000000";

const POST_SPEC: &[(&str, Ty)] = &[
    ("title", Ty::Text),
    ("slug", Ty::Text),
    ("content", Ty::Text),
    ("excerpt", Ty::Text),
    ("cover_image_url", Ty::Text),
    ("status", Ty::Enum("public.blog_post_status")),
    ("is_featured", Ty::Bool),
    ("author_id", Ty::Uuid),
    ("published_at", Ty::Timestamp),
];

fn post_schema() -> S {
    let opt_text = || zod::string().nullable().optional();
    zod::object(vec![
        ("title", zod::string().trim().min(1)),
        ("slug", zod::string().trim().min(1)),
        ("content", opt_text()),
        ("excerpt", opt_text()),
        ("cover_image_url", opt_text()),
        ("status", zod::enumeration(&["draft", "review", "published"]).optional()),
        ("is_featured", zod::boolean().optional()),
        ("author_id", zod::string().uuid().nullable().optional()),
        ("published_at", zod::coerce_date().nullable().optional()),
    ])
}

fn write_schema(post: S) -> S {
    let ids = || zod::array(zod::string().uuid()).nullish();
    zod::object(vec![("post", post), ("categoryIds", ids()), ("tagIds", ids())])
}

static CREATE_POST: LazyLock<S> = LazyLock::new(|| write_schema(post_schema()));
static UPDATE_POST: LazyLock<S> = LazyLock::new(|| write_schema(post_schema().partial()));
static CREATE_TAG: LazyLock<S> = LazyLock::new(|| zod::object(vec![("name", zod::string().trim().min(1))]));

/// 400 `{ error }` listing the first five issues as `path: message`.
pub(crate) fn parse(schema: &S, body: Option<&Value>) -> Result<Value, ApiError> {
    schema.parse(body).map(|v| v.unwrap_or(Value::Null)).map_err(|issues| {
        let text: Vec<String> = issues.iter().take(5).map(|i| format!("{}: {}", i.path_str(), i.message)).collect();
        ApiError::bad_request(text.join("; "))
    })
}

fn int_param(v: Option<&str>, def: i64, max: i64) -> i64 {
    match js_parse_int(v.unwrap_or("")) {
        Some(n) if n > 0 => n.min(max),
        _ => def,
    }
}

/// Nest `ParseUUIDPipe` on `:id`.
fn id_param(rq: &Rq) -> Result<Uuid, ApiError> {
    db::parse_uuid(rq.param("id")).ok_or_else(|| ApiError::nest(400, json!("Validation failed (uuid is expected)")))
}

fn uuid_list(v: &Value) -> Vec<Uuid> {
    v.as_array().map(|a| a.iter().filter_map(|x| db::uuid_of(Some(x))).collect()).unwrap_or_default()
}

/// Adds `categories`, `tags` and `author` to post rows (the shape the frontend always rendered).
async fn with_details(db: &PgPool, posts: Vec<Value>) -> Result<Vec<Value>, sqlx::Error> {
    let ids: Vec<Uuid> = posts.iter().filter_map(|p| db::uuid_of(p.get("id"))).collect();
    if ids.is_empty() {
        return Ok(posts);
    }
    let post_categories = db::all(sqlx::query("SELECT post_id, category_id FROM public.blog_post_categories WHERE post_id = ANY($1)").bind(&ids), db).await?;
    let post_tags = db::all(sqlx::query("SELECT post_id, tag_id FROM public.blog_post_tags WHERE post_id = ANY($1)").bind(&ids), db).await?;
    let referenced = |rows: &[Value], key: &str| -> Vec<Uuid> { rows.iter().filter_map(|r| db::uuid_of(r.get(key))).collect() };
    let categories = db::all(
        db::dynamic(format!("SELECT {CATEGORY_COLS} FROM public.blog_categories WHERE id = ANY($1)")).bind(referenced(&post_categories, "category_id")),
        db,
    )
    .await?;
    let tags = db::all(db::dynamic(format!("SELECT {TAG_COLS} FROM public.blog_tags WHERE id = ANY($1)")).bind(referenced(&post_tags, "tag_id")), db).await?;
    let linked = |post_id: &Value, links: &[Value], key: &str, targets: &[Value]| -> Vec<Value> {
        links.iter().filter(|l| &l["post_id"] == post_id).filter_map(|l| targets.iter().find(|t| t["id"] == l[key]).cloned()).collect()
    };
    Ok(posts
        .into_iter()
        .map(|mut post| {
            let id = post["id"].clone();
            let author = if post["author_id"].is_string() { json!({ "id": post["author_id"] }) } else { Value::Null };
            let obj = post.as_object_mut().expect("post row");
            obj.insert("categories".into(), linked(&id, &post_categories, "category_id", &categories).into());
            obj.insert("tags".into(), linked(&id, &post_tags, "tag_id", &tags).into());
            obj.insert("author".into(), author);
            post
        })
        .collect())
}

async fn one_with_details(db: &PgPool, row: Option<Value>) -> ApiResult {
    let row = row.ok_or_else(|| ApiError::not_found("Post not found"))?;
    Ok(Reply::ok(with_details(db, vec![row]).await?.remove(0)))
}

// ---------------------------------------------------------------- public

/// Published posts that have at least one category, newest first.
pub async fn list(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    let page = int_param(rq.q("page"), 1, 100_000);
    let limit = int_param(rq.q("limit"), 9, 100);
    let category = rq.q("category").filter(|s| !s.is_empty());
    let search = rq.q("search").filter(|s| !s.is_empty());
    let filter = "p.status = 'published'
        AND EXISTS (SELECT 1 FROM public.blog_post_categories pc
                      JOIN public.blog_categories c ON c.id = pc.category_id
                     WHERE pc.post_id = p.id AND ($1::text IS NULL OR c.slug = $1))
        AND ($2::text IS NULL OR p.title ILIKE '%' || $2 || '%')";
    let rows = db::all(
        db::dynamic(format!("SELECT {BLOG_POST_COLS} FROM public.blog_posts p WHERE {filter} ORDER BY p.published_at DESC LIMIT $3 OFFSET $4"))
            .bind(category)
            .bind(search)
            .bind(limit)
            .bind((page - 1) * limit),
        db,
    )
    .await?;
    let total: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM public.blog_posts p WHERE {filter}")))
        .bind(category)
        .bind(search)
        .fetch_one(db)
        .await?;
    Ok(Reply::ok(json!({ "posts": with_details(db, rows).await?, "total": total })))
}

pub async fn categories(rq: Rq) -> ApiResult {
    let rows = db::all(db::dynamic(format!("SELECT {CATEGORY_COLS} FROM public.blog_categories ORDER BY name ASC")), &rq.st.db).await?;
    Ok(Reply::ok(rows.into()))
}

pub async fn tags(rq: Rq) -> ApiResult {
    let rows = db::all(db::dynamic(format!("SELECT {TAG_COLS} FROM public.blog_tags ORDER BY name ASC")), &rq.st.db).await?;
    Ok(Reply::ok(rows.into()))
}

pub async fn related(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    let category_ids: Vec<Uuid> = rq.q("categoryIds").unwrap_or("").split(',').map(js_trim).filter_map(db::parse_uuid).collect();
    let post_id = rq.q("postId").filter(|s| is_uuid(s)).unwrap_or(NIL_UUID);
    let limit = int_param(rq.q("limit"), 3, 100);
    if category_ids.is_empty() {
        return Ok(Reply::ok(json!([])));
    }
    let rows = db::all(
        db::dynamic(format!(
            "SELECT {BLOG_POST_COLS} FROM public.blog_posts p
              WHERE p.status = 'published' AND p.id <> $1
                AND EXISTS (SELECT 1 FROM public.blog_post_categories pc WHERE pc.post_id = p.id AND pc.category_id = ANY($2))
              ORDER BY p.published_at DESC LIMIT $3"
        ))
        .bind(db::parse_uuid(post_id))
        .bind(category_ids)
        .bind(limit),
        db,
    )
    .await?;
    Ok(Reply::ok(with_details(db, rows).await?.into()))
}

/// Published only, unless the caller's token says editor/admin.
pub async fn by_slug(rq: Rq) -> ApiResult {
    let can_see_drafts = rq.user.as_ref().is_some_and(|u| u.role == ADMIN || u.role == EDITOR);
    let row = db::opt(
        db::dynamic(format!("SELECT {BLOG_POST_COLS} FROM public.blog_posts WHERE slug = $1 AND ($2 OR status = 'published') LIMIT 1"))
            .bind(rq.param("slug"))
            .bind(can_see_drafts),
        &rq.st.db,
    )
    .await?;
    one_with_details(&rq.st.db, row).await
}

/// +1 on published posts only.
pub async fn views(rq: Rq) -> ApiResult {
    let id = id_param(&rq)?;
    sqlx::query("UPDATE public.blog_posts SET views = views + 1 WHERE id = $1 AND status = 'published'").bind(id).execute(&rq.st.db).await?;
    Ok(Reply::ok(json!({ "ok": true })))
}

// ---------------------------------------------------------------- admin (editor/admin)

pub async fn admin_list(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    let page = int_param(rq.q("page"), 1, 100_000);
    let limit = int_param(rq.q("limit"), 10, 100);
    let status = rq.q("status").filter(|s| ["draft", "review", "published"].contains(s));
    let search = rq.q("search").filter(|s| !s.is_empty());
    let filter = "($1::text IS NULL OR status = $1::public.blog_post_status) AND ($2::text IS NULL OR title ILIKE '%' || $2 || '%')";
    let rows = db::all(
        db::dynamic(format!("SELECT {BLOG_POST_COLS} FROM public.blog_posts WHERE {filter} ORDER BY updated_at DESC LIMIT $3 OFFSET $4"))
            .bind(status)
            .bind(search)
            .bind(limit)
            .bind((page - 1) * limit),
        db,
    )
    .await?;
    let total: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM public.blog_posts WHERE {filter}")))
        .bind(status)
        .bind(search)
        .fetch_one(db)
        .await?;
    Ok(Reply::ok(json!({ "posts": with_details(db, rows).await?, "total": total })))
}

pub async fn admin_get(rq: Rq) -> ApiResult {
    let id = id_param(&rq)?;
    let row = db::opt(db::dynamic(format!("SELECT {BLOG_POST_COLS} FROM public.blog_posts WHERE id = $1")).bind(id), &rq.st.db).await?;
    one_with_details(&rq.st.db, row).await
}

/// 409 on a duplicate, 400 on a dangling reference, otherwise 500; always `{ error: message }`.
fn write_error(e: sqlx::Error, message: &str) -> ApiError {
    if is_unique_violation(&e) {
        return ApiError::new(409, message);
    }
    if is_fk_violation(&e) {
        return ApiError::bad_request(message);
    }
    tracing::error!(target: "blog", "{message}: {e}");
    ApiError::new(500, message)
}

async fn link(tx: &mut db::Tx, post_id: Uuid, category_ids: &[Uuid], tag_ids: &[Uuid]) -> Result<(), sqlx::Error> {
    if !category_ids.is_empty() {
        sqlx::query("INSERT INTO public.blog_post_categories (post_id, category_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING")
            .bind(post_id)
            .bind(category_ids)
            .execute(&mut **tx)
            .await?;
    }
    if !tag_ids.is_empty() {
        sqlx::query("INSERT INTO public.blog_post_tags (post_id, tag_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING")
            .bind(post_id)
            .bind(tag_ids)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

fn post_fields(parsed: &Value) -> Map<String, Value> {
    parsed["post"].as_object().cloned().unwrap_or_default()
}

pub async fn create(rq: Rq) -> ApiResult {
    let parsed = parse(&CREATE_POST, rq.body.as_ref())?;
    let (categories, tags) = (uuid_list(&parsed["categoryIds"]), uuid_list(&parsed["tagIds"]));
    let run = async {
        let mut tx = rq.st.db.begin().await?;
        let created = db::insert_row(&mut tx, "public.blog_posts", POST_SPEC, &post_fields(&parsed), BLOG_POST_COLS).await?;
        link(&mut tx, db::uuid_of(created.get("id")).expect("post id"), &categories, &tags).await?;
        tx.commit().await?;
        Ok::<Value, sqlx::Error>(created)
    };
    Ok(Reply::created(run.await.map_err(|e| write_error(e, "Failed to create post"))?))
}

pub async fn update(rq: Rq) -> ApiResult {
    const MESSAGE: &str = "Failed to update post";
    let id = id_param(&rq)?;
    let parsed = parse(&UPDATE_POST, rq.body.as_ref())?;
    let (categories, tags) = (uuid_list(&parsed["categoryIds"]), uuid_list(&parsed["tagIds"]));
    let run = async {
        let mut tx = rq.st.db.begin().await?;
        let Some(updated) = db::update_row(&mut tx, "public.blog_posts", POST_SPEC, &post_fields(&parsed), "id", id, BLOG_POST_COLS).await? else {
            return Ok(None);
        };
        sqlx::query("DELETE FROM public.blog_post_categories WHERE post_id = $1").bind(id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM public.blog_post_tags WHERE post_id = $1").bind(id).execute(&mut *tx).await?;
        link(&mut tx, id, &categories, &tags).await?;
        tx.commit().await?;
        Ok::<Option<Value>, sqlx::Error>(Some(updated))
    };
    let updated = run.await.map_err(|e| write_error(e, MESSAGE))?.ok_or_else(|| ApiError::not_found(MESSAGE))?;
    Ok(Reply::ok(updated))
}

pub async fn remove(rq: Rq) -> ApiResult {
    let id = id_param(&rq)?;
    let deleted = sqlx::query("DELETE FROM public.blog_posts WHERE id = $1").bind(id).execute(&rq.st.db).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::not_found("Failed to delete post"));
    }
    Ok(Reply::ok(json!({ "ok": true })))
}

pub async fn create_tag(rq: Rq) -> ApiResult {
    let parsed = parse(&CREATE_TAG, rq.body.as_ref())?;
    let created =
        db::opt(db::dynamic(format!("INSERT INTO public.blog_tags (name) VALUES ($1) RETURNING {TAG_COLS}")).bind(parsed["name"].as_str()), &rq.st.db)
            .await
            .map_err(|e| write_error(e, "Failed to create tag"))?;
    Ok(Reply::created(created.unwrap_or(Value::Null)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issues_are_listed_as_path_and_message() {
        let err = |schema: &S, body: Option<Value>| parse(schema, body.as_ref()).err().unwrap().body["error"].as_str().unwrap().to_string();
        assert_eq!(err(&CREATE_POST, Some(json!({}))), "post: Required");
        assert_eq!(err(&CREATE_POST, None), ": Required");
        assert_eq!(
            err(&CREATE_POST, Some(json!({ "post": { "title": " ", "slug": "a" }, "categoryIds": ["x"] }))),
            "post.title: String must contain at least 1 character(s); categoryIds.0: Invalid uuid"
        );
        assert_eq!(err(&CREATE_TAG, Some(json!({ "name": 1 }))), "name: Expected string, received number");
        let ok = parse(&UPDATE_POST, Some(&json!({ "post": { "status": "review", "extra": 1 }, "tagIds": null }))).unwrap();
        assert_eq!(ok["post"], json!({ "status": "review" }));
        assert!(uuid_list(&ok["tagIds"]).is_empty());
    }

    #[test]
    fn int_params_fall_back_and_clamp() {
        assert_eq!(int_param(None, 9, 100), 9);
        assert_eq!(int_param(Some("0"), 9, 100), 9);
        assert_eq!(int_param(Some("12abc"), 9, 100), 12);
        assert_eq!(int_param(Some("500"), 9, 100), 100);
        assert_eq!(int_param(Some("-3"), 1, 100_000), 1);
    }
}
