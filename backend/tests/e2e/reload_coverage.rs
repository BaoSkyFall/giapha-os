//! AI reload coverage (port of `test/ai-reload-coverage.e2e-spec.ts`): every write route that
//! changes persons, relationships, person_details_private, blog or avatars notifies the AI
//! service; anything else needs an entry (with a reason) in `ALLOW_UNDECORATED`.

use serde_json::json;

use crate::support::{App, PNG, Route, file_part, routes};

const COVERED: [&str; 6] = ["/persons", "/relationships", "/blog", "/data-requests", "/data-transfer", "/media"];

/// (route, reason)
const ALLOW_UNDECORATED: [(&str, &str); 5] = [
    ("POST /blog/:id/views", "view counter only; not part of the AI vector content"),
    ("POST /data-requests", "submits a pending request; no graph data changes until approve"),
    ("POST /data-requests/sms-test", "sends a test SMS; no data written"),
    ("POST /data-requests/:id/reject", "reject only flips request status; approve is the graph write"),
    ("POST /media/upload", "uploads an unattached blog image; the blog write that uses it notifies"),
];

const TMP: &str = "E2E-TMP reload-coverage";

fn writes() -> Vec<Route> {
    routes().into_iter().filter(|r| r.method != "GET" && COVERED.iter().any(|p| r.path == *p || r.path.starts_with(&format!("{p}/")))).collect()
}

fn allowed(label: &str) -> bool {
    ALLOW_UNDECORATED.iter().any(|(l, _)| *l == label)
}

#[test]
fn enumerates_the_write_routes_of_every_covered_module() {
    let labels: Vec<String> = writes().iter().map(Route::label).collect();
    for expected in [
        "POST /persons",
        "PATCH /persons/bulk",
        "PUT /persons/:id/private",
        "PUT /persons/:id/avatar",
        "DELETE /persons/:id/avatar",
        "POST /relationships",
        "DELETE /relationships/:id",
        "POST /blog",
        "POST /data-requests/:id/approve",
        "POST /data-transfer/import",
    ] {
        assert!(labels.iter().any(|l| l == expected), "{expected} missing from {labels:?}");
    }
}

#[test]
fn every_write_route_notifies_or_is_explicitly_allow_listed() {
    let missing: Vec<String> = writes().iter().filter(|r| !r.notifies && !allowed(&r.label())).map(Route::label).collect();
    assert_eq!(missing, Vec::<String>::new());
}

#[test]
fn allow_list_has_no_stale_or_already_notifying_entries() {
    let writes = writes();
    for (label, _) in ALLOW_UNDECORATED {
        let route = writes.iter().find(|r| r.label() == label).unwrap_or_else(|| panic!("stale allow-list entry {label}"));
        assert!(!route.notifies, "{label} notifies");
    }
}

#[tokio::test]
async fn notify_fires_for_a_sample_of_notifying_routes_and_not_for_a_failed_one() {
    let Some(app) = App::boot_spy().await else { return };
    let editor = app.cookie("editor").await;
    let created = app.send("POST", "/v1/persons", &editor, Some(json!({ "full_name": format!("{TMP} person"), "gender": "male" }))).await;
    assert_eq!(created.status, 201, "{}", created.text);
    assert_eq!(app.take_reloads().await, 1);
    let id = created.body["id"].as_str().expect("id").to_string();

    let notifying: Vec<String> = routes().iter().filter(|r| r.notifies).map(Route::label).collect();
    for name in ["PUT /persons/:id/private", "PUT /persons/:id/avatar", "DELETE /persons/:id/avatar", "POST /blog/tags", "PATCH /persons/:id"] {
        assert!(notifying.iter().any(|l| l == name), "{name} is not a notifying route");
        let res = match name {
            "PUT /persons/:id/private" => app.send("PUT", &format!("/v1/persons/{id}/private"), &editor, Some(json!({}))).await,
            "PUT /persons/:id/avatar" => {
                let form = reqwest::multipart::Form::new().part("file", file_part(PNG.to_vec(), "a.png", "image/png"));
                let req = app.request("PUT", &format!("/v1/persons/{id}/avatar")).header("Cookie", &editor).multipart(form);
                crate::support::Res::of(req.send().await.expect("request")).await
            }
            "DELETE /persons/:id/avatar" => app.send("DELETE", &format!("/v1/persons/{id}/avatar"), &editor, None).await,
            "POST /blog/tags" => app.send("POST", "/v1/blog/tags", &editor, Some(json!({ "name": format!("{TMP} tag") }))).await,
            _ => app.send("PATCH", &format!("/v1/persons/{id}"), &editor, Some(json!({ "full_name": format!("{TMP} renamed") }))).await,
        };
        assert!(res.status < 300, "{name} -> {} {}", res.status, res.text);
        assert_eq!(app.take_reloads().await, 1, "{name}");
    }
    // a rejected write must not notify
    let bad = app.send("POST", "/v1/persons", &editor, Some(json!({}))).await;
    assert_eq!(bad.status, 400);
    assert_eq!(app.take_reloads().await, 0);
    // allow-listed routes and reads never notify
    let view = app.send("POST", "/v1/blog/00000000-0000-4000-8000-0000000000ff/views", "", None).await;
    assert!(view.status < 500);
    assert_eq!(app.get("/v1/persons?page=1", &editor).await.status, 200);
    assert_eq!(app.take_reloads().await, 0);

    app.exec(&format!("DELETE FROM public.persons WHERE full_name LIKE '{TMP}%'")).await;
    app.exec(&format!("DELETE FROM public.blog_tags WHERE name LIKE '{TMP}%'")).await;
    app.cleanup_sessions().await;
}
