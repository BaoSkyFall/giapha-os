//! chat_sessions (port of `test/chat-sessions.e2e-spec.ts`): owner-only CRUD (foreign -> 404,
//! never reassigned), scoped chat grant mint (cookie) + grant-only internal upsert, legacy
//! session_source "supabase", list filters, PATCH, append / replace_last, sanitising.

use chrono::Utc;
use giapha_backend::tokens;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::support::{App, EDITOR, MEMBER, Res, assert_matches, fixture, jwt_claims, keys, pluck, sign_jwt};

const INACTIVE_MEMBER: &str = "00000000-0000-4000-8000-000000000004";
const TS: &str = "2026-02-01T00:00:00.000Z";

fn msgs(text: &str) -> Value {
    json!([{ "role": "user", "content": text, "timestamp": "2026-01-01T00:00:00.000Z" }])
}

fn structured(name: &str) -> Value {
    fixture(&format!("structured/{name}.json"))
}

fn pair(q: &str, a: &str, structured: Option<Value>) -> Value {
    let mut assistant = json!({ "role": "assistant", "content": a, "timestamp": TS, "mode": "genealogy" });
    if let Some(s) = structured {
        assistant["structured"] = s;
    }
    json!([{ "role": "user", "content": q, "timestamp": TS, "mode": "genealogy" }, assistant])
}

async fn cleanup(app: &App) {
    app.exec("DELETE FROM public.chat_sessions WHERE user_id::text LIKE '00000000-0000-4000-8000-00000000000_'").await;
}

async fn internal(app: &App, path: &str, auth: Option<&str>, cookie: &str, body: Value) -> Res {
    let mut req = app.request("POST", path).json(&body);
    if let Some(auth) = auth {
        req = req.header("Authorization", auth);
    }
    if !cookie.is_empty() {
        req = req.header("Cookie", cookie);
    }
    Res::of(req.send().await.expect("request")).await
}

async fn upsert_internal(app: &App, grant: &str, body: Value) -> Res {
    internal(app, "/v1/internal/chat-sessions", Some(&format!("Bearer {grant}")), "", body).await
}

async fn append(app: &App, grant: &str, body: Value) -> Res {
    internal(app, "/v1/internal/chat-sessions/append", Some(&format!("Bearer {grant}")), "", body).await
}

async fn grant_for(app: &App, cookie: &str, session_id: Option<&str>) -> String {
    let body = session_id.map(|id| json!({ "sessionId": id })).unwrap_or_else(|| json!({}));
    let r = app.send("POST", "/v1/chat-sessions/grant", cookie, Some(body)).await;
    r.body["grant"].as_str().unwrap_or_else(|| panic!("grant: {}", r.text)).to_string()
}

async fn row_of(app: &App, id: &str) -> Value {
    app.rows(&format!("SELECT * FROM public.chat_sessions WHERE id = '{id}'")).await.into_iter().next().unwrap_or_else(|| panic!("no chat session {id}"))
}

async fn create(app: &App, cookie: &str, title: &str) -> String {
    let r = app.send("POST", "/v1/chat-sessions", cookie, Some(json!({ "messages": msgs(title), "title": title }))).await;
    r.body["id"].as_str().unwrap_or_else(|| panic!("create: {}", r.text)).to_string()
}

fn grant_claims(sub: &str, iat: i64, ttl: i64) -> Value {
    json!({ "scope": "chat:upsert", "sub": sub, "iat": iat, "exp": iat + ttl })
}

#[tokio::test]
async fn owner_crud_and_scoped_grant() {
    let Some(app) = App::boot().await else { return };
    let (member, editor) = (app.cookie("member").await, app.cookie("editor").await);
    cleanup(&app).await;
    let cfg = app.cfg();

    // ---------------------------------------------------------------- owner-only CRUD (cookie)
    // upsert creates, then updates the caller's own session
    let r = app.send("POST", "/v1/chat-sessions", &member, Some(json!({ "messages": msgs("xin chào"), "title": "Phiên 1" }))).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let member_session = r.body["id"].as_str().expect("id").to_string();
    let u = app.send("POST", "/v1/chat-sessions", &member, Some(json!({ "id": member_session, "messages": msgs("lần 2") }))).await;
    assert_eq!(u.body, json!({ "id": member_session }));
    assert_matches(&row_of(&app, &member_session).await, json!({ "user_id": MEMBER, "title": "Phiên 1", "messages": msgs("lần 2"), "scratchpad": {} }));
    let editor_session = create(&app, &editor, "editor").await;
    app.exec(&format!("UPDATE public.chat_sessions SET title = NULL WHERE id = '{editor_session}'")).await;

    // list (no messages) and get (full) are scoped to the owner
    let list = app.get("/v1/chat-sessions", &member).await;
    assert_eq!(pluck(&list.body["sessions"], "id"), std::slice::from_ref(&member_session));
    assert_eq!(keys(&list.body["sessions"][0]), ["archived", "created_at", "id", "pinned", "title", "updated_at"]);
    let one = app.get(&format!("/v1/chat-sessions/{member_session}"), &member).await;
    assert_matches(&one.body["session"], json!({ "id": member_session, "messages": msgs("lần 2"), "scratchpad": {} }));

    // foreign session -> 404 on get, delete and upsert; the row is never reassigned
    for method in ["GET", "DELETE"] {
        let r = app.send(method, &format!("/v1/chat-sessions/{member_session}"), &editor, None).await;
        assert_eq!(r.status, 404);
        assert_eq!(r.body, json!({ "error": "Session not found" }));
    }
    let hijack = app.send("POST", "/v1/chat-sessions", &editor, Some(json!({ "id": member_session, "messages": msgs("hijack") }))).await;
    assert_eq!(hijack.status, 404);
    assert_matches(&row_of(&app, &member_session).await, json!({ "user_id": MEMBER, "messages": msgs("lần 2") }));
    assert_eq!(app.get("/v1/chat-sessions/not-a-uuid", &member).await.status, 404);

    // anonymous callers have no persistence
    assert_eq!(app.get("/v1/chat-sessions", "").await.status, 401);
    assert_eq!(app.send("POST", "/v1/chat-sessions", "", Some(json!({ "messages": [] }))).await.status, 401);

    // ---------------------------------------------------------------- scoped chat grant
    // mint with cookie: {scope:"chat:upsert", sub, sessionId?, exp ≈ 1h}
    let r = app.send("POST", "/v1/chat-sessions/grant", &member, Some(json!({ "sessionId": member_session }))).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let grant = r.body["grant"].as_str().expect("grant");
    assert!(tokens::verify_grant(cfg, grant).is_some());
    let claims = jwt_claims(grant);
    assert_matches(&claims, json!({ "scope": "chat:upsert", "sub": MEMBER, "sessionId": member_session }));
    let (iat, exp) = (claims["iat"].as_i64().expect("iat"), claims["exp"].as_i64().expect("exp"));
    assert!((exp - iat - cfg.chat_grant_ttl_seconds).abs() <= 1);
    let expires_at = chrono::DateTime::parse_from_rfc3339(r.body["expiresAt"].as_str().expect("expiresAt")).expect("date");
    assert_eq!(expires_at.timestamp_millis(), exp * 1000);
    let no_session = grant_for(&app, &member, None).await;
    assert!(tokens::verify_grant(cfg, &no_session).is_some_and(|c| c.session_id.is_none()));
    assert!(jwt_claims(&no_session).get("sessionId").is_none());
    let unused = app.send("POST", "/v1/chat-sessions/grant", &member, Some(json!({ "sessionId": Uuid::new_v4().to_string() }))).await;
    assert_eq!(unused.status, 200);

    // mint for a foreign sessionId -> 404; anonymous -> 401; bad id -> 400
    assert_eq!(app.send("POST", "/v1/chat-sessions/grant", &member, Some(json!({ "sessionId": editor_session }))).await.status, 404);
    assert_eq!(app.send("POST", "/v1/chat-sessions/grant", "", Some(json!({}))).await.status, 401);
    assert_eq!(app.send("POST", "/v1/chat-sessions/grant", &member, Some(json!({ "sessionId": "x" }))).await.status, 400);

    // internal upsert: missing / wrong / expired / non-grant credentials -> 401
    let body = json!({ "messages": msgs("x"), "session_source": "supabase" });
    let now = Utc::now().timestamp();
    let access_token = member.trim_start_matches("gp_at=").to_string();
    let expired = sign_jwt(&cfg.chat_grant_secret, &grant_claims(MEMBER, now - 2 * 3600, cfg.chat_grant_ttl_seconds));
    let forged = sign_jwt(&"x".repeat(40), &grant_claims(MEMBER, now, 3600));
    let valid = tokens::sign_grant(cfg, MEMBER, None).0;
    let cases: [(Option<String>, &str); 7] = [
        (None, ""),                                   // missing
        (None, member.as_str()),                      // cookie session only
        (Some(format!("Bearer {access_token}")), ""), // a user access token is not a grant
        (Some("Bearer not.a.jwt".into()), ""),
        (Some(format!("Bearer {expired}")), ""),
        (Some(format!("Bearer {forged}")), ""),
        (Some(format!("Basic {valid}")), ""),
    ];
    for (auth, cookie) in &cases {
        let r = internal(&app, "/v1/internal/chat-sessions", auth.as_deref(), cookie, body.clone()).await;
        assert_eq!(r.status, 401, "{:?}", auth.as_deref().map(|a| &a[..a.len().min(12)]));
    }
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.chat_sessions WHERE user_id = '{MEMBER}'")).await, 1);

    // internal upsert with a valid grant (legacy session_source "supabase") creates/updates own rows
    let grant = grant_for(&app, &member, None).await;
    let id = Uuid::new_v4().to_string();
    let r =
        upsert_internal(&app, &grant, json!({ "session_id": id, "messages": msgs("qua grant"), "title": "G", "scratchpad": {}, "session_source": "supabase" }))
            .await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(r.body, json!({ "id": id }));
    assert_matches(&row_of(&app, &id).await, json!({ "user_id": MEMBER, "title": "G" }));
    let fresh = upsert_internal(&app, &grant, json!({ "messages": msgs("id do server sinh") })).await;
    assert_eq!(fresh.status, 200);
    assert_ne!(fresh.body["id"], id.as_str());
    assert_eq!(upsert_internal(&app, &grant, json!({ "messages": [], "session_source": "bogus" })).await.status, 400);

    // internal upsert of a foreign id -> 404, row untouched
    let r = upsert_internal(&app, &grant, json!({ "session_id": editor_session, "messages": msgs("hijack") })).await;
    assert_eq!(r.status, 404);
    assert_matches(&row_of(&app, &editor_session).await, json!({ "user_id": EDITOR, "messages": msgs("editor") }));

    // a session-scoped grant only covers that session
    let scoped = grant_for(&app, &member, Some(&member_session)).await;
    let implicit = upsert_internal(&app, &scoped, json!({ "messages": msgs("lần 3") })).await;
    assert_eq!(implicit.body, json!({ "id": member_session }));
    assert_eq!(upsert_internal(&app, &scoped, json!({ "session_id": Uuid::new_v4().to_string(), "messages": [] })).await.status, 401);

    // re-checks the user at upsert time: inactive user -> 401
    let inactive = tokens::sign_grant(cfg, INACTIVE_MEMBER, None).0;
    assert_eq!(upsert_internal(&app, &inactive, json!({ "messages": msgs("x") })).await.status, 401);
    let ghost = tokens::sign_grant(cfg, &Uuid::new_v4().to_string(), None).0;
    assert_eq!(upsert_internal(&app, &ghost, json!({ "messages": msgs("x") })).await.status, 401);
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.chat_sessions WHERE user_id = '{INACTIVE_MEMBER}'")).await, 0);

    // owner can delete
    assert_eq!(app.send("DELETE", &format!("/v1/chat-sessions/{member_session}"), &member, None).await.body, json!({ "ok": true }));
    assert_eq!(app.get(&format!("/v1/chat-sessions/{member_session}"), &member).await.status, 404);

    cleanup(&app).await;
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn list_filters_patch_append_replace_last_sanitising() {
    let Some(app) = App::boot().await else { return };
    let (member, editor) = (app.cookie("member").await, app.cookie("editor").await);
    cleanup(&app).await;

    // legacy text-only row: GET works and reads pinned=false, archived=false
    let id = create(&app, &member, "Văn bản cũ").await;
    let r = app.get(&format!("/v1/chat-sessions/{id}"), &member).await;
    assert_eq!(r.status, 200);
    assert_matches(&r.body["session"], json!({ "id": id, "pinned": false, "archived": false, "messages": msgs("Văn bản cũ") }));

    // PATCH rename / pin / archive; does not bump updated_at; foreign -> 404, row untouched
    let id = create(&app, &member, "Tên cũ").await;
    let before = row_of(&app, &id).await;
    let path = format!("/v1/chat-sessions/{id}");
    let r = app.send("PATCH", &path, &member, Some(json!({ "title": "  Tên mới ", "pinned": true }))).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_matches(&r.body["session"], json!({ "id": id, "title": "Tên mới", "pinned": true, "archived": false }));
    assert_eq!(row_of(&app, &id).await["updated_at"], before["updated_at"]);
    assert_eq!(app.send("PATCH", &path, &member, Some(json!({}))).await.status, 400);
    assert_eq!(app.send("PATCH", &path, &member, Some(json!({ "title": "" }))).await.status, 400);
    assert_eq!(app.send("PATCH", &path, &member, Some(json!({ "user_id": EDITOR }))).await.status, 400);
    let foreign = app.send("PATCH", &path, &editor, Some(json!({ "title": "hijack", "archived": true }))).await;
    assert_eq!(foreign.status, 404);
    assert_matches(&row_of(&app, &id).await, json!({ "user_id": MEMBER, "title": "Tên mới", "pinned": true, "archived": false }));
    assert_eq!(app.send("PATCH", "/v1/chat-sessions/not-a-uuid", &member, Some(json!({ "pinned": true }))).await.status, 404);

    // list: pinned first then updated_at desc; archived filter; q is accent-insensitive
    cleanup(&app).await;
    let a = create(&app, &member, "Hỏi về Phạm Phú Thứ").await;
    let b = create(&app, &member, "Giỗ tổ").await;
    let c = create(&app, &member, "Lưu trữ").await;
    app.send("PATCH", &format!("/v1/chat-sessions/{a}"), &member, Some(json!({ "pinned": true }))).await;
    app.send("PATCH", &format!("/v1/chat-sessions/{c}"), &member, Some(json!({ "archived": true }))).await;
    assert_eq!(pluck(&app.get("/v1/chat-sessions", &member).await.body["sessions"], "id"), [a.clone(), b]);
    assert_eq!(pluck(&app.get("/v1/chat-sessions?archived=true", &member).await.body["sessions"], "id"), [c]);
    assert_eq!(pluck(&app.get("/v1/chat-sessions?q=pham", &member).await.body["sessions"], "id"), [a]);
    assert_eq!(app.get("/v1/chat-sessions?q=%25_", &member).await.status, 200);
    assert_eq!(app.get(&format!("/v1/chat-sessions?q={}", "x".repeat(101)), &member).await.status, 400);
    assert_eq!(app.get("/v1/chat-sessions", &editor).await.body["sessions"], json!([]));

    // foreign DELETE -> 404, row kept
    let id = create(&app, &member, "Giữ lại").await;
    assert_eq!(app.send("DELETE", &format!("/v1/chat-sessions/{id}"), &editor, None).await.status, 404);
    row_of(&app, &id).await;

    // append creates, then appends and preserves an earlier structured
    let grant = grant_for(&app, &member, None).await;
    let first =
        append(&app, &grant, json!({ "op": "append", "title": "Phiên AI", "messages": pair("ai là cụ A?", "Cụ A...", Some(structured("person"))) })).await;
    assert_eq!(first.status, 200, "{}", first.text);
    let id = first.body["id"].as_str().expect("id").to_string();
    let second = append(
        &app,
        &grant,
        json!({ "id": id, "op": "append", "title": "Bỏ qua", "messages": pair("giỗ khi nào?", "Ngày...", Some(structured("lunar_anniversaries"))) }),
    )
    .await;
    assert_eq!(second.body, json!({ "id": id }));
    let row = row_of(&app, &id).await;
    let m = row["messages"].as_array().expect("messages");
    assert_eq!(m.len(), 4);
    assert_eq!(row["title"], "Phiên AI");
    assert_eq!(m[1]["structured"], structured("person"));
    assert_eq!(m[3]["structured"], structured("lunar_anniversaries"));
    assert!(m[0].get("structured").is_none());

    // append: grant sessionId != body id -> 401; foreign id -> 404; invalid op -> 400
    let own = create(&app, &member, "Own").await;
    let other = create(&app, &member, "Other").await;
    let scoped = grant_for(&app, &member, Some(&own)).await;
    assert_eq!(append(&app, &scoped, json!({ "id": other, "op": "append", "messages": pair("q", "a", None) })).await.status, 401);
    assert_eq!(row_of(&app, &other).await["messages"], msgs("Other"));
    let editor_session = create(&app, &editor, "Editor").await;
    let grant = grant_for(&app, &member, None).await;
    assert_eq!(append(&app, &grant, json!({ "id": editor_session, "op": "append", "messages": pair("q", "a", None) })).await.status, 404);
    assert_matches(&row_of(&app, &editor_session).await, json!({ "user_id": EDITOR, "messages": msgs("Editor") }));
    assert_eq!(append(&app, &grant, json!({ "op": "genealogy", "messages": pair("q", "a", None) })).await.status, 400);
    assert_eq!(append(&app, &grant, json!({ "op": "append", "messages": [pair("q", "a", None)[0]] })).await.status, 400);
    let anonymous = internal(&app, "/v1/internal/chat-sessions/append", None, "", json!({ "op": "append", "messages": pair("q", "a", None) })).await;
    assert_eq!(anonymous.status, 401);

    // append with oversized or invalid structured -> 200, text kept, no structured
    let mut big = structured("answer_llm_fallback");
    let related: Vec<Value> =
        (0..100).map(|i| json!({ "id": format!("p{i}"), "full_name": "z".repeat(200), "than_chu": "t".repeat(300), "other_names": "o".repeat(300) })).collect();
    big["data"] = json!({ "related_persons": related });
    let r = append(&app, &grant, json!({ "op": "append", "messages": pair("to", "văn bản vẫn lưu", Some(big)) })).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let id = r.body["id"].as_str().expect("id").to_string();
    let bad = append(&app, &grant, json!({ "id": id, "op": "append", "messages": pair("x", "y", Some(structured("bad_version"))) })).await;
    assert_eq!(bad.status, 200);
    let row = row_of(&app, &id).await;
    let m = row["messages"].as_array().expect("messages");
    assert_matches(&m[1], json!({ "role": "assistant", "content": "văn bản vẫn lưu" }));
    assert!(m[1].get("structured").is_none());
    assert!(m[3].get("structured").is_none());

    // replace_last swaps only the last assistant; mismatched user content -> 409, row unchanged
    let r = append(&app, &grant, json!({ "op": "append", "messages": pair("q1", "a1", Some(structured("person"))) })).await;
    let id = r.body["id"].as_str().expect("id").to_string();
    append(&app, &grant, json!({ "id": id, "op": "append", "messages": pair("q2", "a2", None) })).await;
    let r = append(&app, &grant, json!({ "id": id, "op": "replace_last", "messages": pair("q2", "a2-regen", Some(structured("relationship"))) })).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let before = row_of(&app, &id).await;
    let m = before["messages"].as_array().expect("messages");
    assert_eq!(pluck(&before["messages"], "content"), ["q1", "a1", "q2", "a2-regen"]);
    assert_eq!(m[1]["structured"], structured("person"));
    assert_eq!(m[3]["structured"], structured("relationship"));
    let mismatch = append(&app, &grant, json!({ "id": id, "op": "replace_last", "messages": pair("not q2", "zzz", None) })).await;
    assert_eq!(mismatch.status, 409);
    assert_eq!(row_of(&app, &id).await["messages"], before["messages"]);

    // replace_last with no prior pair -> 409; foreign id -> 409 too (no oracle), row untouched
    let empty = app.send("POST", "/v1/chat-sessions", &member, Some(json!({ "messages": [] }))).await.body["id"].as_str().expect("id").to_string();
    let replace = |id: Option<String>, a: &'static str| {
        let (app, grant) = (&app, &grant);
        let mut body = json!({ "op": "replace_last", "messages": pair("q", a, None) });
        if let Some(id) = id {
            body["id"] = json!(id);
        }
        async move { append(app, grant, body).await.status }
    };
    assert_eq!(replace(Some(empty), "a").await, 409);
    assert_eq!(replace(Some(Uuid::new_v4().to_string()), "a").await, 409);
    assert_eq!(replace(None, "a").await, 409);
    let editor_session =
        app.send("POST", "/v1/chat-sessions", &editor, Some(json!({ "messages": pair("q", "a", None) }))).await.body["id"].as_str().expect("id").to_string();
    assert_eq!(replace(Some(editor_session.clone()), "b").await, 409);
    assert_eq!(row_of(&app, &editor_session).await["messages"][1]["content"], "a");

    // legacy upsert: malformed structured stripped; no-timestamp + extra keys + non-object kept (200)
    let messages = json!([
        { "role": "user", "content": "không có timestamp", "subject_id": "abc", "metadata": { "query_type": "x" } },
        { "role": "assistant", "content": "trả lời", "timestamp": TS, "structured": { "schema_version": 1, "type": "Bad Type" } },
        "chuỗi lạ",
        { "role": "assistant", "content": "hợp lệ", "timestamp": TS, "structured": structured("not_found") },
    ]);
    let r = app.send("POST", "/v1/chat-sessions", &member, Some(json!({ "messages": messages }))).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(
        row_of(&app, r.body["id"].as_str().expect("id")).await["messages"],
        json!([messages[0], { "role": "assistant", "content": "trả lời", "timestamp": TS }, "chuỗi lạ", messages[3]])
    );

    cleanup(&app).await;
    app.cleanup_sessions().await;
}
