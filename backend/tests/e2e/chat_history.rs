//! Admin AI chat history + stats (port of `test/admin-chat-history.e2e-spec.ts`). Seeds three
//! throwaway users (deleted afterwards; sessions/profiles cascade) whose messages carry
//! timestamps relative to "today" in Asia/Ho_Chi_Minh. Stats are global, so they are asserted
//! as deltas against a baseline taken before seeding.

use chrono::{Duration, NaiveDate, Utc};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::support::{App, Res, assert_matches, fixture, keys, pluck};

const BASE: &str = "/v1/admin/chat-history";

fn today() -> NaiveDate {
    (Utc::now() + Duration::hours(7)).date_naive()
}

/// ISO instant for local VN time `hh:mm` on (today - days_ago).
fn vn(days_ago: i64, hh: i64, mm: i64) -> String {
    let at = (today() - Duration::days(days_ago)).and_hms_opt(0, 0, 0).expect("midnight") + Duration::hours(hh - 7) + Duration::minutes(mm);
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// 'YYYY-MM-DD' of (today - days_ago).
fn day(days_ago: i64) -> String {
    (today() - Duration::days(days_ago)).format("%Y-%m-%d").to_string()
}

fn user(content: &str, timestamp: Option<String>) -> Value {
    match timestamp {
        Some(t) => json!({ "role": "user", "content": content, "timestamp": t }),
        None => json!({ "role": "user", "content": content }),
    }
}

fn sql_json(v: &Value) -> String {
    format!("'{}'::jsonb", v.to_string().replace('\'', "''"))
}

async fn session(app: &App, id: &str, user_id: &str, title: Option<&str>, created: &str, updated: &str, messages: Value) {
    let title = title.map(|t| format!("'{t}'")).unwrap_or_else(|| "NULL".into());
    app.exec(&format!(
        "INSERT INTO public.chat_sessions (id, user_id, title, created_at, updated_at, messages)
         VALUES ('{id}', '{user_id}', {title}, now() - interval '{created}', now() - interval '{updated}', {})",
        sql_json(&messages)
    ))
    .await;
}

/// (value, previous or activeAccounts) of a KPI.
fn kpi(stats: &Value, name: &str, second: &str) -> [i64; 2] {
    [stats["kpis"][name]["value"].as_i64().expect("kpi value"), stats["kpis"][name][second].as_i64().expect("kpi comparison")]
}

fn delta(after: &Value, before: &Value, name: &str, second: &str) -> [i64; 2] {
    let (a, b) = (kpi(after, name, second), kpi(before, name, second));
    [a[0] - b[0], a[1] - b[1]]
}

fn bucket(stats: &Value, list: &str, key: &str, value: &Value) -> i64 {
    stats[list]
        .as_array()
        .and_then(|a| a.iter().find(|x| &x[key] == value))
        .and_then(|x| x["questions"].as_i64())
        .unwrap_or_else(|| panic!("no {list} bucket {value}"))
}

#[tokio::test]
async fn admin_chat_history() {
    let Some(app) = App::boot().await else { return };
    let admin = app.cookie("admin").await;
    let ids: Vec<String> = (0..7).map(|_| Uuid::new_v4().to_string()).collect();
    // A: "Phạm Văn Chat", 2 sessions, newest; B: "Nguyễn Thị Hỏi", 1 session;
    // C: no profile (fullName null), phone only on users, old session
    let (a, b, c, a1, a2, b1, c1) = (&ids[0], &ids[1], &ids[2], &ids[3], &ids[4], &ids[5], &ids[6]);
    let seeded = [a.clone(), b.clone(), c.clone()];
    let cleanup = "DELETE FROM public.users WHERE email LIKE 'chat-history-_-%@fixture.test'";
    app.exec(cleanup).await;
    let get = |path: String| {
        let (app, admin) = (&app, &admin);
        async move { app.get(&format!("{BASE}{path}"), admin).await }
    };
    let stats = |days: i64| {
        let get = &get;
        async move {
            let r: Res = get(format!("/stats?days={days}")).await;
            assert_eq!(r.status, 200, "{}", r.text);
            r.body
        }
    };
    let (base30, base7) = (stats(30).await, stats(7).await);

    app.exec(&format!("INSERT INTO public.users (id, email, phone) VALUES ('{a}', 'chat-history-a-{a}@fixture.test', '+84966660001')")).await;
    app.exec(&format!("INSERT INTO public.profiles (id, full_name, phone_number, is_active) VALUES ('{a}', 'Phạm Văn Chat', '+84966660001', true)")).await;
    app.exec(&format!("INSERT INTO public.users (id, email) VALUES ('{b}', 'chat-history-b-{b}@fixture.test')")).await;
    app.exec(&format!("INSERT INTO public.profiles (id, full_name, phone_number, is_active) VALUES ('{b}', 'Nguyễn Thị Hỏi', '+84966660002', true)")).await;
    app.exec(&format!("INSERT INTO public.users (id, email, phone) VALUES ('{c}', 'chat-history-c-{c}@fixture.test', '+84966660003')")).await;
    let long = "x".repeat(300);
    session(
        &app,
        a1,
        a,
        Some("Phiên A1"),
        "3 days",
        "1 minute",
        json!([
            user("A hỏi 1", Some(vn(1, 9, 15))),
            { "role": "assistant", "content": "Trả lời", "timestamp": vn(1, 9, 16) },
            user("A hỏi 2", Some(vn(1, 9, 40))),
            user("A hỏi 3", Some(vn(3, 21, 5))),
            user("ngày hỏng", Some("not-a-date".into())),
            user("không có giờ", None),
            user("A hỏi cũ", Some(vn(40, 10, 0))),
        ]),
    )
    .await;
    session(&app, a2, a, Some("Phiên A2"), "10 days", "2 days", json!([user("A2 hỏi", Some(vn(2, 9, 30))), user("A2 cũ", Some(vn(10, 8, 0)))])).await;
    session(&app, b1, b, None, "1 day", "5 minutes", json!([user(&long, Some(vn(1, 14, 0)))])).await;
    session(&app, c1, c, Some("Phiên C1"), "45 days", "45 days", json!([user("C hỏi", Some(vn(45, 9, 0)))])).await;

    // ---------------------------------------------------------------- authz (admin only)
    let random = Uuid::new_v4();
    for (method, path) in [
        ("GET", "/members".to_string()),
        ("GET", format!("/members/{random}/sessions")),
        ("GET", format!("/sessions/{random}")),
        ("DELETE", format!("/sessions/{random}")),
        ("GET", "/stats".to_string()),
    ] {
        for (who, status) in [("", 401), ("member", 403), ("editor", 403)] {
            assert_eq!(app.send(method, &format!("{BASE}{path}"), who, None).await.status, status, "{method} {path} as {who:?}");
        }
    }
    // admin reaches every route
    assert_eq!(get("/members".into()).await.status, 200);
    assert_eq!(get(format!("/members/{a}/sessions")).await.status, 200);
    assert_eq!(get(format!("/sessions/{a1}")).await.status, 200);
    assert_eq!(get("/stats".into()).await.status, 200);
    assert_eq!(app.send("DELETE", &format!("{BASE}/sessions/{random}"), &admin, None).await.status, 404);

    // ---------------------------------------------------------------- members
    // lists only users with sessions, newest chat first, with counts
    let r = get("/members?limit=100".into()).await;
    assert_eq!(r.status, 200);
    let ours: Vec<&Value> = r.body["items"].as_array().expect("items").iter().filter(|m| seeded.iter().any(|s| m["userId"] == s.as_str())).collect();
    assert_eq!(ours.iter().map(|m| m["userId"].as_str().expect("userId")).collect::<Vec<_>>(), [a, b, c]);
    assert!(ours[0]["lastChatAt"].is_string());
    assert_eq!(*ours[0], json!({ "userId": a, "fullName": "Phạm Văn Chat", "phone": "+84966660001", "sessionCount": 2, "lastChatAt": ours[0]["lastChatAt"] }));
    assert_matches(ours[2], json!({ "userId": c, "fullName": null, "phone": "+84966660003", "sessionCount": 1 }));
    assert!(r.body["total"].as_i64() >= Some(3));

    // search is accent/case-insensitive on the name
    for q in ["pham", "PH%E1%BA%A0M%20v%C4%83n", "van%20chat"] {
        let found = pluck(&get(format!("/members?search={q}")).await.body["items"], "userId");
        assert!(found.contains(a) && !found.contains(b), "{q}");
    }
    assert_eq!(pluck(&get("/members?search=nguyen%20thi%20hoi".into()).await.body["items"], "userId"), std::slice::from_ref(b));

    // search by phone digits matches local 0xxx and stored +84 formats, and paginates
    let local = get("/members?search=0966660002".into()).await.body;
    assert_matches(&local, json!({ "items": [{ "userId": b }], "total": 1, "nextOffset": null }));
    assert_eq!(pluck(&get("/members?search=%2B84%20966%20660%20003".into()).await.body["items"], "userId"), std::slice::from_ref(c));
    let p1 = get("/members?search=096666000&limit=2".into()).await.body;
    assert_eq!(pluck(&p1["items"], "userId"), [a.clone(), b.clone()]);
    assert_matches(&p1, json!({ "total": 3, "nextOffset": 2 }));
    let p2 = get("/members?search=096666000&limit=2&offset=2".into()).await.body;
    assert_matches(&p2, json!({ "items": [{ "userId": c }], "total": 3, "nextOffset": null }));

    // validates offset/limit
    for q in ["limit=0", "limit=101", "limit=abc", "offset=-1", "offset=1.5"] {
        assert_eq!(get(format!("/members?{q}")).await.status, 400, "{q}");
    }

    // ---------------------------------------------------------------- sessions
    // member's sessions: newest first, never messages, messageCount
    let r = get(format!("/members/{a}/sessions")).await;
    assert_eq!(r.status, 200);
    assert_matches(&r.body["member"], json!({ "userId": a, "fullName": "Phạm Văn Chat", "sessionCount": 2 }));
    assert_eq!(pluck(&r.body["sessions"], "id"), [a1.clone(), a2.clone()]);
    assert_eq!(keys(&r.body["sessions"][0]), ["createdAt", "id", "messageCount", "title", "updatedAt"]);
    assert_eq!((r.body["sessions"][0]["messageCount"].as_i64(), r.body["sessions"][1]["messageCount"].as_i64()), (Some(7), Some(2)));
    assert_eq!(r.body["sessions"][0]["title"], "Phiên A1");

    // unknown member -> 404, malformed uuid -> 400
    assert_eq!(get(format!("/members/{}/sessions", Uuid::new_v4())).await.status, 404);
    assert_eq!(get("/members/not-a-uuid/sessions".into()).await.status, 400);

    // session detail has messages and owner
    let r = get(format!("/sessions/{b1}")).await;
    assert_eq!(r.status, 200);
    assert!(r.body["createdAt"].is_string() && r.body["updatedAt"].is_string());
    assert_eq!(
        r.body,
        json!({
            "id": b1,
            "title": null,
            "createdAt": r.body["createdAt"],
            "updatedAt": r.body["updatedAt"],
            "messages": [{ "role": "user", "content": long, "timestamp": vn(1, 14, 0) }],
            "owner": { "userId": b, "fullName": "Nguyễn Thị Hỏi", "phone": "+84966660002" },
        })
    );
    let detail = get(format!("/sessions/{a1}")).await.body;
    let messages = detail["messages"].as_array().expect("messages");
    assert_eq!(messages.len(), 7);
    assert_eq!(messages[1], json!({ "role": "assistant", "content": "Trả lời", "timestamp": vn(1, 9, 16) }));
    assert_eq!(get(format!("/sessions/{}", Uuid::new_v4())).await.status, 404);
    assert_eq!(get("/sessions/nope".into()).await.status, 400);

    // session detail normalises malformed messages (bad timestamp, non-string content, unknown role)
    assert_eq!(messages[4], json!({ "role": "user", "content": "ngày hỏng", "timestamp": null }));
    assert_eq!(messages[5], json!({ "role": "user", "content": "không có giờ", "timestamp": null }));
    let odd = Uuid::new_v4().to_string();
    session(
        &app,
        &odd,
        c,
        Some("Hỏng"),
        "0",
        "0",
        json!([{ "role": "assistant", "content": 123 }, { "role": "system", "content": { "x": 1 }, "timestamp": 42 }, "rác", null]),
    )
    .await;
    let r = get(format!("/sessions/{odd}")).await;
    app.exec(&format!("DELETE FROM public.chat_sessions WHERE id = '{odd}'")).await;
    assert_eq!(r.status, 200);
    assert_eq!(
        r.body["messages"],
        json!([{ "role": "assistant", "content": "123", "timestamp": null }, { "role": "assistant", "content": "{\"x\":1}", "timestamp": null }])
    );

    // session detail passes a valid structured + mode through, omits an invalid one; question stats unchanged
    let structured = |name: &str| fixture(&format!("structured/{name}.json"));
    let before = stats(30).await["kpis"]["totalQuestions"]["value"].clone();
    let with_structured = Uuid::new_v4().to_string();
    session(
        &app,
        &with_structured,
        c,
        Some("Structured"),
        "0",
        "0",
        json!([
            { "role": "assistant", "content": "ok", "mode": "lunar", "structured": structured("lunar_conversion") },
            { "role": "assistant", "content": "hỏng", "mode": "chat", "structured": structured("bad_version") },
            { "role": "assistant", "content": "rác", "structured": { "schema_version": 1, "type": "person" } },
        ]),
    )
    .await;
    let r = get(format!("/sessions/{with_structured}")).await;
    let after = stats(30).await["kpis"]["totalQuestions"]["value"].clone();
    app.exec(&format!("DELETE FROM public.chat_sessions WHERE id = '{with_structured}'")).await;
    assert_eq!(r.status, 200);
    assert_eq!(
        r.body["messages"],
        json!([
            { "role": "assistant", "content": "ok", "timestamp": null, "mode": "lunar", "structured": structured("lunar_conversion") },
            { "role": "assistant", "content": "hỏng", "timestamp": null },
            { "role": "assistant", "content": "rác", "timestamp": null },
        ])
    );
    assert_eq!(after, before);

    // ---------------------------------------------------------------- stats
    // 30 days: range, kpis, daily, hourly (Asia/Ho_Chi_Minh)
    let st = stats(30).await;
    assert_matches(&st, json!({ "days": 30, "from": day(29), "to": day(0) }));
    assert_eq!(delta(&st, &base30, "totalSessions", "previous"), [3, 1]);
    assert_eq!(delta(&st, &base30, "totalQuestions", "previous"), [6, 2]);
    assert_eq!(delta(&st, &base30, "membersUsedAi", "activeAccounts"), [3, 2]);
    assert_eq!(delta(&st, &base30, "active7d", "previous"), [2, 1]);
    let daily = st["daily"].as_array().expect("daily");
    assert_eq!(daily.len(), 30);
    assert_eq!((daily[0]["date"].as_str(), daily[29]["date"].as_str()), (Some(day(29).as_str()), Some(day(0).as_str())));
    let daily_delta: Vec<i64> =
        [1, 2, 3, 10].iter().map(|n| bucket(&st, "daily", "date", &json!(day(*n))) - bucket(&base30, "daily", "date", &json!(day(*n)))).collect();
    assert_eq!(daily_delta, [3, 1, 1, 1]);
    assert_eq!(st["hourly"].as_array().expect("hourly").iter().map(|x| x["hour"].as_i64().expect("hour")).collect::<Vec<_>>(), (0..24).collect::<Vec<_>>());
    let hourly_delta: Vec<i64> =
        [8, 9, 14, 21].iter().map(|h| bucket(&st, "hourly", "hour", &json!(h)) - bucket(&base30, "hourly", "hour", &json!(h))).collect();
    assert_eq!(hourly_delta, [1, 3, 1, 1]);

    // top: questions desc within the period, total sessions per user
    let top = st["top"].as_array().expect("top");
    let ours: Vec<&Value> = top.iter().filter(|t| seeded.iter().any(|s| t["userId"] == s.as_str())).collect();
    assert_eq!(ours.len(), 2);
    assert_matches(ours[0], json!({ "userId": a, "fullName": "Phạm Văn Chat", "phone": "+84966660001", "questions": 5, "sessions": 2 }));
    assert_matches(ours[1], json!({ "userId": b, "fullName": "Nguyễn Thị Hỏi", "phone": "+84966660002", "questions": 1, "sessions": 1 }));
    assert_eq!(keys(ours[0]), ["fullName", "lastChatAt", "phone", "questions", "sessions", "userId"]);
    let questions: Vec<i64> = top.iter().map(|t| t["questions"].as_i64().expect("questions")).collect();
    let mut desc = questions.clone();
    desc.sort_by(|x, y| y.cmp(x));
    assert_eq!(questions, desc);

    // recent: newest user questions first, text truncated to 200 chars
    let recent = st["recent"].as_array().expect("recent");
    assert!(recent.len() <= 10);
    let ours: Vec<&Value> = recent.iter().filter(|x| seeded.iter().any(|s| x["userId"] == s.as_str())).take(5).collect();
    let summary: Vec<Value> =
        ours.iter().map(|x| json!([x["sessionId"], x["question"].as_str().expect("question").chars().take(10).collect::<String>(), x["at"]])).collect();
    assert_eq!(
        Value::Array(summary),
        json!([
            [b1, "x".repeat(10), vn(1, 14, 0)],
            [a1, "A hỏi 2", vn(1, 9, 40)],
            [a1, "A hỏi 1", vn(1, 9, 15)],
            [a2, "A2 hỏi", vn(2, 9, 30)],
            [a1, "A hỏi 3", vn(3, 21, 5)],
        ])
    );
    assert_eq!(ours[0]["question"].as_str().expect("question").chars().count(), 200);
    assert_eq!(ours[1]["fullName"], "Phạm Văn Chat");

    // 7 days: period-scoped counts
    let st = stats(7).await;
    assert_matches(&st, json!({ "days": 7, "from": day(6), "to": day(0) }));
    assert_eq!(st["daily"].as_array().map(Vec::len), Some(7));
    assert_eq!(st["hourly"].as_array().map(Vec::len), Some(24));
    assert_eq!(delta(&st, &base7, "totalQuestions", "previous"), [5, 1]);
    assert_eq!(delta(&st, &base7, "totalSessions", "previous"), [3, 0]);

    // days must be 7, 30 or 90
    assert_eq!(stats(90).await["daily"].as_array().map(Vec::len), Some(90));
    for q in ["14", "abc", "0"] {
        assert_eq!(get(format!("/stats?days={q}")).await.status, 400);
    }
    assert_eq!(get("/stats".into()).await.body["days"], 30);

    // ---------------------------------------------------------------- delete
    // hard-deletes the session; a second delete is 404
    assert_eq!(app.send("DELETE", &format!("{BASE}/sessions/{a2}"), &admin, None).await.status, 204);
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.chat_sessions WHERE id = '{a2}'")).await, 0);
    assert_eq!(app.send("DELETE", &format!("{BASE}/sessions/{a2}"), &admin, None).await.status, 404);
    let after = get(format!("/members/{a}/sessions")).await.body;
    assert_eq!(after["member"]["sessionCount"], 1);
    assert_eq!(pluck(&after["sessions"], "id"), std::slice::from_ref(a1));

    app.exec(cleanup).await;
    app.cleanup_sessions().await;
}
