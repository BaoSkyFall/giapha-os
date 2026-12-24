//! Authorization matrix (port of `src/common/authz/matrix.ts` + `test/authz.e2e-spec.ts`).
//! For every row and every principal (anon/member/editor/admin):
//!   allowed -> neither 401 nor 403, the route exists and does not fail;
//!   anon    -> 401 when not allowed; signed-in role -> 403 when not allowed.
//! Every `:param` is a random uuid and bodies are empty/invalid, so allowed calls end in
//! 2xx/400/404/409 without touching fixture data.

use uuid::Uuid;

use crate::support::{App, PRINCIPALS, routes};

const ANY: &[&str] = &["anon", "member", "editor", "admin"];
const SIGNED_IN: &[&str] = &["member", "editor", "admin"];
const EDITORS: &[&str] = &["editor", "admin"];
const ADMINS: &[&str] = &["admin"];

/// (allowed principals, method, path under /v1, JSON body)
pub const AUTHZ_ROUTES: &[(&[&str], &str, &str, Option<&str>)] = &[
    (ADMINS, "GET", "/users", None),
    (ADMINS, "POST", "/users/phone", Some(r#"{}"#)),
    (ADMINS, "PATCH", "/users/:id/role", Some(r#"{ "role": "member" }"#)),
    (ADMINS, "PATCH", "/users/:id/active", Some(r#"{ "is_active": true }"#)),
    (ADMINS, "POST", "/users/:id/reset-password", None),
    (ADMINS, "DELETE", "/users/:id", None),
    (SIGNED_IN, "GET", "/persons?page=1", None),
    (SIGNED_IN, "GET", "/persons?all=1", None),
    (SIGNED_IN, "GET", "/persons/search?q=pham", None),
    (SIGNED_IN, "GET", "/persons/lookup?q=pham", None),
    (SIGNED_IN, "GET", "/persons/:id", None),
    (EDITORS, "GET", "/persons/:id/private", None),
    (EDITORS, "POST", "/persons", Some(r#"{}"#)),
    (EDITORS, "PATCH", "/persons/:id", Some(r#"{}"#)),
    (EDITORS, "DELETE", "/persons/:id", None),
    (EDITORS, "PUT", "/persons/:id/private", Some(r#"{}"#)),
    (EDITORS, "PATCH", "/persons/bulk", Some(r#"{ "updates": [] }"#)),
    (EDITORS, "POST", "/persons/:id/sync-family", None),
    (EDITORS, "POST", "/persons/:id/children", Some(r#"{ "children": [] }"#)),
    (EDITORS, "POST", "/persons/:id/spouse", Some(r#"{}"#)),
    (SIGNED_IN, "GET", "/relationships", None),
    (SIGNED_IN, "GET", "/persons/:id/relationships", None),
    (EDITORS, "POST", "/relationships", Some(r#"{}"#)),
    (EDITORS, "DELETE", "/relationships/:id", None),
    (SIGNED_IN, "GET", "/genealogy/graph", None),
    (SIGNED_IN, "GET", "/events", None),
    (EDITORS, "POST", "/events", Some(r#"{}"#)),
    (EDITORS, "PATCH", "/events/:id", Some(r#"{}"#)),
    (EDITORS, "DELETE", "/events/:id", None),
    (ANY, "GET", "/public/landing", None),
    (ANY, "GET", "/public/events", None),
    (ANY, "GET", "/blog", None),
    (ANY, "GET", "/blog/categories", None),
    (ANY, "GET", "/blog/tags", None),
    (ANY, "GET", "/blog/related?postId=:id", None),
    (ANY, "GET", "/blog/slug/no-such-post", None),
    (ANY, "POST", "/blog/:id/views", None),
    (EDITORS, "GET", "/blog/admin", None),
    (EDITORS, "GET", "/blog/admin/:id", None),
    (EDITORS, "POST", "/blog", Some(r#"{}"#)),
    (EDITORS, "PUT", "/blog/:id", Some(r#"{}"#)),
    (EDITORS, "DELETE", "/blog/:id", None),
    (EDITORS, "POST", "/blog/tags", Some(r#"{}"#)),
    (EDITORS, "GET", "/stats/blog", None),
    (SIGNED_IN, "POST", "/data-requests", Some(r#"{}"#)),
    (SIGNED_IN, "GET", "/data-requests", None),
    (SIGNED_IN, "GET", "/data-requests/:id", None),
    (EDITORS, "POST", "/data-requests/:id/approve", Some(r#"{}"#)),
    (EDITORS, "POST", "/data-requests/:id/reject", Some(r#"{}"#)),
    (ADMINS, "POST", "/data-requests/sms-test", None),
    (ADMINS, "GET", "/data-transfer/export?root=:id", None),
    (ADMINS, "POST", "/data-transfer/import", Some(r#"{}"#)),
    (SIGNED_IN, "GET", "/chat-sessions", None),
    (SIGNED_IN, "GET", "/chat-sessions/:id", None),
    (SIGNED_IN, "GET", "/chat-sessions?q=pham&archived=true", None),
    (SIGNED_IN, "PATCH", "/chat-sessions/:id", Some(r#"{}"#)),
    (SIGNED_IN, "DELETE", "/chat-sessions/:id", None),
    (SIGNED_IN, "POST", "/chat-sessions", Some(r#"{ "messages": "not-an-array" }"#)),
    (SIGNED_IN, "POST", "/chat-sessions/grant", Some(r#"{}"#)),
    (SIGNED_IN, "GET", "/stats/family", None),
    (ADMINS, "GET", "/admin/chat-history/members?limit=1", None),
    (ADMINS, "GET", "/admin/chat-history/members/:id/sessions", None),
    (ADMINS, "GET", "/admin/chat-history/sessions/:id", None),
    (ADMINS, "DELETE", "/admin/chat-history/sessions/:id", None),
    (ADMINS, "GET", "/admin/chat-history/stats?days=7", None),
    (ADMINS, "GET", "/admin/login-history/events?limit=1", None),
    (ADMINS, "GET", "/admin/login-history/users/:userId", None),
    (ADMINS, "POST", "/admin/login-history/users/:userId/sessions/:familyId/revoke", None),
    (ADMINS, "POST", "/admin/login-history/users/:userId/sessions/revoke-all", None),
    (ADMINS, "POST", "/admin/login-history/users/:userId/lock", None),
    (ADMINS, "POST", "/admin/login-history/users/:userId/unlock", None),
];

/// Route prefixes whose every route must have a matrix row.
const COVERED: [&str; 8] = ["/users", "/persons", "/relationships", "/genealogy", "/events", "/public", "/admin/login-history", "/chat-sessions"];

#[test]
fn every_route_of_the_covered_modules_has_a_matrix_row() {
    let in_matrix: Vec<String> = AUTHZ_ROUTES.iter().map(|(_, method, path, _)| format!("{method} {}", path.split('?').next().unwrap_or(path))).collect();
    let missing: Vec<String> = routes()
        .iter()
        // the avatar routes belong to the media module (covered by the media suite)
        .filter(|r| COVERED.iter().any(|p| r.path == *p || r.path.starts_with(&format!("{p}/"))) && !r.path.ends_with("/avatar"))
        .map(|r| r.label())
        .filter(|label| !in_matrix.contains(label))
        .collect();
    assert_eq!(missing, Vec::<String>::new());
}

#[tokio::test]
async fn authz_matrix() {
    let Some(app) = App::boot().await else { return };
    let param = regex::Regex::new(":[A-Za-z]+").expect("regex");
    let mut failures = Vec::new();
    for (allowed, method, path, body) in AUTHZ_ROUTES {
        for who in PRINCIPALS {
            let url = format!("/v1{}", param.replace_all(path, Uuid::new_v4().to_string().as_str()));
            let body = body.map(|b| serde_json::from_str(b).expect("matrix body"));
            let r = app.send(method, &url, who, body).await;
            let ok = if allowed.contains(&who) {
                let message = r.body["message"].as_str().unwrap_or("");
                ![401, 403].contains(&r.status) && !message.starts_with("Cannot ") && r.status < 500
            } else {
                r.status == if who == "anon" { 401 } else { 403 }
            };
            if !ok {
                failures.push(format!("{method} {path} as {who} -> {} {}", r.status, r.text));
            }
        }
    }
    app.cleanup_sessions().await;
    assert_eq!(failures, Vec::<String>::new());
}
