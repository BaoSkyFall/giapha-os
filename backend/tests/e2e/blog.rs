//! Blog (port of `test/blog.e2e-spec.ts`): public published reads, view counter, editor/admin
//! CRUD notifying the AI reload, blog stats.

use serde_json::json;

use crate::support::{App, Route, assert_matches, keys, pluck, routes};

const PUBLISHED: &str = "32000000-0000-4000-8000-000000000001";
const DRAFT: &str = "32000000-0000-4000-8000-000000000002";
const CATEGORY: &str = "30000000-0000-4000-8000-000000000001";
const TAG: &str = "31000000-0000-4000-8000-000000000001";
const SLUG_PREFIX: &str = "e2e-blog-";

async fn cleanup(app: &App) {
    app.exec(&format!("DELETE FROM public.blog_posts WHERE slug LIKE '{SLUG_PREFIX}%'")).await;
    app.exec(&format!("DELETE FROM public.blog_tags WHERE name LIKE '{SLUG_PREFIX}%'")).await;
}

async fn views(app: &App, id: &str) -> i64 {
    app.count(&format!("SELECT views FROM public.blog_posts WHERE id = '{id}'")).await
}

#[tokio::test]
async fn public_reads() {
    let Some(app) = App::boot().await else { return };
    // anonymous list returns only published posts in the mapPostsWithDetails shape
    let r = app.get("/v1/blog", "").await;
    assert_eq!(r.status, 200);
    let ids = pluck(&r.body["posts"], "id");
    assert!(ids.iter().any(|i| i == PUBLISHED));
    assert!(!ids.iter().any(|i| i == DRAFT));
    assert!(r.body["total"].as_i64() >= Some(1));
    let post = r.body["posts"].as_array().and_then(|a| a.iter().find(|p| p["id"] == PUBLISHED)).expect("published post");
    assert_eq!(
        keys(post),
        [
            "author",
            "author_id",
            "categories",
            "content",
            "cover_image_url",
            "created_at",
            "excerpt",
            "id",
            "is_featured",
            "published_at",
            "slug",
            "status",
            "tags",
            "title",
            "updated_at",
            "views"
        ]
    );
    assert_matches(&post["categories"][0], json!({ "id": CATEGORY, "slug": "tin-tuc" }));
    assert_matches(&post["tags"][0], json!({ "id": TAG }));
    assert_eq!(post["author"], json!({ "id": post["author_id"] }));
    assert_eq!(app.get("/v1/blog?category=no-such-category", "").await.body, json!({ "posts": [], "total": 0 }));
    let searched = app.get("/v1/blog?search=%C4%91%C3%A3%20%C4%91%C4%83ng", "").await; // "đã đăng"
    assert_eq!(pluck(&searched.body["posts"], "id"), [PUBLISHED]);

    // slug: drafts are 404 for anon/member, visible to editors
    assert_eq!(app.get("/v1/blog/slug/bai-da-dang", "").await.status, 200);
    assert_eq!(app.get("/v1/blog/slug/ban-nhap", "").await.status, 404);
    assert_eq!(app.get("/v1/blog/slug/ban-nhap", "member").await.status, 404);
    let draft = app.get("/v1/blog/slug/ban-nhap", "editor").await;
    assert_eq!(draft.status, 200);
    assert_matches(&draft.body, json!({ "id": DRAFT, "status": "draft" }));

    // categories, tags and related posts are public
    assert!(pluck(&app.get("/v1/blog/categories", "").await.body, "id").iter().any(|i| i == CATEGORY));
    assert!(pluck(&app.get("/v1/blog/tags", "").await.body, "id").iter().any(|i| i == TAG));
    let related = app.get(&format!("/v1/blog/related?postId={DRAFT}&categoryIds={CATEGORY}"), "").await;
    assert_eq!(pluck(&related.body, "id"), [PUBLISHED]);
    assert_eq!(app.get(&format!("/v1/blog/related?postId={PUBLISHED}&categoryIds={CATEGORY}"), "").await.body, json!([]));
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn views_increment_published_posts_only_and_never_notify_the_ai() {
    let Some(app) = App::boot_spy().await else { return };
    let (published, draft) = (views(&app, PUBLISHED).await, views(&app, DRAFT).await);
    assert_eq!(app.send("POST", &format!("/v1/blog/{PUBLISHED}/views"), "", None).await.body, json!({ "ok": true }));
    assert_eq!(app.send("POST", &format!("/v1/blog/{DRAFT}/views"), "", None).await.status, 200);
    assert_eq!(app.send("POST", "/v1/blog/not-a-uuid/views", "", None).await.status, 400);
    assert_eq!(views(&app, PUBLISHED).await, published + 1);
    assert_eq!(views(&app, DRAFT).await, draft);
    assert_eq!(app.take_reloads().await, 0);
    app.exec(&format!("UPDATE public.blog_posts SET views = {published} WHERE id = '{PUBLISHED}'")).await;
}

#[tokio::test]
async fn editor_crud_with_category_and_tag_links_every_write_notifies() {
    let Some(app) = App::boot_spy().await else { return };
    cleanup(&app).await;
    let (editor, admin) = (app.cookie("editor").await, app.cookie("admin").await);
    let slug = format!("{SLUG_PREFIX}1");
    let created = app
        .send(
            "POST",
            "/v1/blog",
            &editor,
            Some(json!({
                "post": { "title": "E2E bài", "slug": slug, "content": "<p>x</p>", "status": "published", "author_id": null },
                "categoryIds": [CATEGORY],
                "tagIds": [TAG],
            })),
        )
        .await;
    assert_eq!(created.status, 201, "{}", created.text);
    assert_matches(&created.body, json!({ "slug": slug, "status": "published", "views": 0 }));
    assert!(created.body["published_at"].is_string()); // handle_blog_publish trigger
    assert_eq!(app.take_reloads().await, 1);
    let id = created.body["id"].as_str().expect("id");

    let dup = app.send("POST", "/v1/blog", &editor, Some(json!({ "post": { "title": "x", "slug": slug } }))).await;
    assert_eq!(dup.status, 409);
    assert_eq!(dup.body, json!({ "error": "Failed to create post" }));
    assert_eq!(app.take_reloads().await, 0);

    let updated = app
        .send(
            "PUT",
            &format!("/v1/blog/{id}"),
            &admin,
            Some(json!({ "post": { "title": "E2E bài (sửa)", "status": "draft" }, "categoryIds": [], "tagIds": [TAG] })),
        )
        .await;
    assert_eq!(updated.status, 200);
    assert_eq!(updated.body["title"], "E2E bài (sửa)");
    assert_eq!(app.take_reloads().await, 1);
    let detail = app.get(&format!("/v1/blog/admin/{id}"), &editor).await;
    assert_eq!(detail.body["categories"], json!([]));
    assert_eq!(pluck(&detail.body["tags"], "id"), [TAG]);
    let list = app.get("/v1/blog/admin?status=draft&search=(s%E1%BB%ADa)", &editor).await; // "(sửa)"
    assert_eq!(pluck(&list.body["posts"], "id"), [id]);

    let tag = app.send("POST", "/v1/blog/tags", &editor, Some(json!({ "name": format!("{SLUG_PREFIX}tag") }))).await;
    assert_eq!(tag.status, 201);
    assert_eq!(tag.body["name"], format!("{SLUG_PREFIX}tag"));
    assert_eq!(app.take_reloads().await, 1);

    assert_eq!(app.send("DELETE", &format!("/v1/blog/{id}"), &editor, None).await.body, json!({ "ok": true }));
    assert_eq!(app.take_reloads().await, 1);
    // failed writes do not notify
    assert_eq!(app.send("DELETE", &format!("/v1/blog/{id}"), &editor, None).await.status, 404);
    assert_eq!(app.send("PUT", &format!("/v1/blog/{id}"), &editor, Some(json!({ "post": { "title": "x" } }))).await.status, 404);
    assert_eq!(app.take_reloads().await, 0);
    cleanup(&app).await;
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn members_and_anonymous_callers_cannot_write() {
    let Some(app) = App::boot().await else { return };
    let body = json!({ "post": { "title": "x", "slug": format!("{SLUG_PREFIX}denied") } });
    assert_eq!(app.send("POST", "/v1/blog", "member", Some(body.clone())).await.status, 403);
    assert_eq!(app.send("POST", "/v1/blog", "", Some(body)).await.status, 401);
    assert_eq!(app.get("/v1/blog/admin", "member").await.status, 403);
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.blog_posts WHERE slug = '{SLUG_PREFIX}denied'")).await, 0);
    app.cleanup_sessions().await;
}

#[test]
fn every_blog_management_write_route_notifies() {
    let silent: Vec<String> =
        routes().iter().filter(|r| r.path.starts_with("/blog") && r.method != "GET" && !r.notifies && r.path != "/blog/:id/views").map(Route::label).collect();
    assert_eq!(silent, Vec::<String>::new());
}

#[tokio::test]
async fn stats_blog_returns_sql_aggregates() {
    let Some(app) = App::boot().await else { return };
    let r = app.get("/v1/stats/blog", "editor").await;
    assert_eq!(r.status, 200);
    let total = app.count("SELECT count(*) FROM public.blog_posts").await;
    let published = app.count("SELECT count(*) FROM public.blog_posts WHERE status = 'published'").await;
    let draft = app.count("SELECT count(*) FROM public.blog_posts WHERE status = 'draft'").await;
    assert_eq!(r.body, json!({ "total": total, "published": published, "draft": draft }));
    assert_eq!(app.get("/v1/stats/blog", "member").await.status, 403);
    app.cleanup_sessions().await;
}

/// Express matched `POST /blog/slug/views` and `/blog/admin/views` with `:id/views` (400: the id
/// is not a UUID); nothing else below those prefixes accepts POST.
#[tokio::test]
async fn views_route_also_answers_the_literal_slug_and_admin_ids() {
    let Some(app) = App::boot().await else { return };
    for id in ["slug", "admin"] {
        let r = app.send("POST", &format!("/v1/blog/{id}/views"), "", None).await;
        assert_eq!((r.status, &r.body["message"]), (400, &json!("Validation failed (uuid is expected)")));
        let r = app.send("POST", &format!("/v1/blog/{id}/other"), "", None).await;
        assert_eq!((r.status, &r.body["message"]), (404, &json!(format!("Cannot POST /v1/blog/{id}/other"))));
    }
}
