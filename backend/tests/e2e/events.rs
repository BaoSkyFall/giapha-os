//! custom_events CRUD + anonymous public façade (port of `test/events.e2e-spec.ts`).
//! Created events are named "E2E-TMP …" and removed before and after the run.

use serde_json::json;

use crate::support::{ADMIN, App, EDITOR, assert_matches, keys, pluck};

const TMP: &str = "E2E-TMP";
const PUBLISHED: &str = "20000000-0000-4000-8000-000000000001";
const DRAFT: &str = "20000000-0000-4000-8000-000000000002";

async fn cleanup(app: &App) {
    app.exec(&format!("DELETE FROM public.custom_events WHERE name LIKE '{TMP}%'")).await;
}

#[tokio::test]
async fn members_see_published_events_only_editors_also_see_drafts() {
    let Some(app) = App::boot().await else { return };
    let m = app.get("/v1/events", "member").await;
    assert_eq!(m.status, 200);
    let ids = pluck(&m.body["events"], "id");
    assert!(ids.iter().any(|i| i == PUBLISHED));
    assert!(!ids.iter().any(|i| i == DRAFT));
    let published = m.body["events"].as_array().and_then(|a| a.iter().find(|e| e["id"] == PUBLISHED)).expect("published event");
    assert_eq!(keys(published), ["content", "created_by", "event_date", "id", "location", "name", "status"]);
    assert_matches(published, json!({ "name": "Giỗ Tổ", "event_date": "2026-04-10", "status": "published", "created_by": ADMIN }));

    let e = app.get("/v1/events", "editor").await;
    let ids = pluck(&e.body["events"], "id");
    assert!(ids.iter().any(|i| i == PUBLISHED) && ids.iter().any(|i| i == DRAFT));
    let dates = pluck(&e.body["events"], "event_date");
    let mut sorted = dates.clone();
    sorted.sort();
    assert_eq!(sorted, dates);

    let only_published = app.get("/v1/events?status=published", "editor").await;
    assert!(!pluck(&only_published.body["events"], "id").iter().any(|i| i == DRAFT));
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn create_sets_created_by_from_the_session_update_delete() {
    let Some(app) = App::boot().await else { return };
    cleanup(&app).await;
    let c = app
        .send(
            "POST",
            "/v1/events",
            "editor",
            Some(json!({ "name": format!("  {TMP} Họp mặt "), "event_date": "2027-01-15", "location": " ", "content": " Nội dung ", "status": "draft", "created_by": ADMIN })),
        )
        .await;
    assert_eq!(c.status, 201);
    assert_eq!(c.body["success"], true);
    assert_matches(
        &c.body["event"],
        json!({ "name": format!("{TMP} Họp mặt"), "event_date": "2027-01-15", "location": null, "content": "Nội dung", "status": "draft", "created_by": EDITOR }),
    );
    let id = c.body["event"]["id"].as_str().expect("id");

    let u = app
        .send("PATCH", &format!("/v1/events/{id}"), "editor", Some(json!({ "name": format!("{TMP} Họp mặt 2"), "event_date": "2027-02-28", "status": "x" })))
        .await;
    assert_eq!(u.status, 200);
    assert_matches(&u.body["event"], json!({ "name": format!("{TMP} Họp mặt 2"), "event_date": "2027-02-28", "status": "published", "created_by": EDITOR }));

    assert_eq!(app.send("DELETE", &format!("/v1/events/{id}"), "editor", None).await.status, 200);
    assert_eq!(app.send("DELETE", &format!("/v1/events/{id}"), "editor", None).await.status, 404);
    cleanup(&app).await;
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn validation_messages() {
    let Some(app) = App::boot().await else { return };
    let missing = app.send("POST", "/v1/events", "editor", Some(json!({ "name": " ", "event_date": "2027-01-01" }))).await;
    assert_eq!(missing.status, 400);
    assert_eq!(missing.body["error"], "Thiếu tên sự kiện hoặc ngày diễn ra.");
    let bad = app.send("POST", "/v1/events", "editor", Some(json!({ "name": format!("{TMP} x"), "event_date": "2027-02-30" }))).await;
    assert_eq!(bad.status, 400);
    assert_eq!(bad.body["error"], "Ngày diễn ra không hợp lệ.");
    assert_eq!(app.send("POST", "/v1/events", "member", Some(json!({ "name": format!("{TMP} x"), "event_date": "2027-01-01" }))).await.status, 403);
    cleanup(&app).await;
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn public_landing_and_events_are_anonymous_and_expose_minimal_fields_only() {
    let Some(app) = App::boot().await else { return };
    let landing = app.get("/v1/public/landing", "").await;
    assert_eq!(landing.status, 200);
    let persons = landing.body["persons"].as_array().expect("persons");
    assert_eq!(persons.len() as i64, app.count("SELECT count(*) FROM public.persons WHERE is_deceased").await);
    // Living members' names/birth dates are never exposed anonymously.
    assert!(persons.iter().all(|p| p["is_deceased"] == true));
    assert_eq!(keys(&persons[0]), ["birth_day", "birth_month", "birth_year", "death_day", "death_month", "death_year", "full_name", "id", "is_deceased"]);
    let ids = pluck(&landing.body["customEvents"], "id");
    assert!(ids.iter().any(|i| i == PUBLISHED));
    assert!(!ids.iter().any(|i| i == DRAFT));
    for leaked in ["phone_number", "occupation", "note", "other_names"] {
        assert!(!landing.text.contains(leaked), "{leaked} leaked");
    }

    let events = app.get("/v1/public/events", "").await;
    assert_eq!(events.status, 200);
    let persons = events.body["persons"].as_array().expect("persons");
    assert!(keys(&persons[0]).iter().any(|k| k == "avatar_url"));
    assert!(persons.iter().all(|p| p["is_deceased"] == true));
    assert!(!pluck(&events.body["customEvents"], "id").iter().any(|i| i == DRAFT));
}
