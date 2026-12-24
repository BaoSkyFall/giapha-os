//! Admin login history API (port of `test/admin-login-history.e2e-spec.ts`). Accounts and events
//! created here use the +8498886xxxx range and are deleted (with their login_events) before and
//! after the run.

use serde_json::{Value, json};
use uuid::Uuid;

use crate::support::{ADMIN, App, Res, assert_matches, keys, pluck, sid_of, text};

const BASE: &str = "/v1/admin/login-history";
const A_PHONE: &str = "+84988860001";
const B_PHONE: &str = "+84988860002";
const NOBODY: &str = "+84988869999";
const A_NAME: &str = "Đặng Thử Lịchsửđn";
const B_NAME: &str = "Lịchsửđn Bê";

async fn cleanup(app: &App) {
    app.exec(
        "DELETE FROM public.login_events WHERE phone_number LIKE '+8498886%'
            OR user_id IN (SELECT id FROM public.profiles WHERE phone_number LIKE '+8498886%')",
    )
    .await;
    app.exec("DELETE FROM public.users WHERE id IN (SELECT id FROM public.profiles WHERE phone_number LIKE '+8498886%')").await;
}

async fn get(app: &App, path: &str) -> Res {
    app.get(&format!("{BASE}{path}"), "admin").await
}

async fn post(app: &App, path: &str) -> Res {
    app.send("POST", &format!("{BASE}{path}"), "admin", None).await
}

/// Inserts a login_events row; returns its id as text.
async fn ev(app: &App, columns: &str, values: &str) -> String {
    text(&app.scalar(&format!("INSERT INTO public.login_events ({columns}) VALUES ({values}) RETURNING id")).await)
}

async fn admin_rows(app: &App, event_type: &str, user_id: &str) -> Vec<Value> {
    app.rows(&format!(
        "SELECT actor_id, family_id, phone_number, user_id FROM public.login_events
          WHERE event_type = '{event_type}' AND user_id = '{user_id}' ORDER BY created_at ASC"
    ))
    .await
}

fn ids(r: &Res) -> Vec<String> {
    r.body["items"].as_array().map(|a| a.iter().map(|e| text(&e["id"])).collect()).unwrap_or_default()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

async fn is_active(app: &App, id: &str) -> Value {
    app.scalar(&format!("SELECT is_active FROM public.profiles WHERE id = '{id}'")).await
}

#[tokio::test]
async fn admin_login_history() {
    let Some(app) = App::boot().await else { return };
    cleanup(&app).await;
    let mut created = Vec::new();
    for (phone, name) in [(A_PHONE, A_NAME), (B_PHONE, B_NAME)] {
        let r = app.send("POST", "/v1/users/phone", "admin", Some(json!({ "phone_number": phone.replace("+84", "0") }))).await;
        assert_eq!(r.status, 201, "{}", r.text);
        let id = r.body["id"].as_str().expect("id").to_string();
        app.exec(&format!("UPDATE public.profiles SET full_name = '{name}' WHERE id = '{id}'")).await;
        created.push(id);
    }
    let (a, b) = (created[0].as_str(), created[1].as_str());
    app.st.audit.drain().await;
    // two consecutive days in Asia/Ho_Chi_Minh
    let day = text(&app.scalar("SELECT to_char((now() - interval '10 days') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')").await);
    let day2 = text(&app.scalar(&format!("SELECT to_char('{day}'::date + 1, 'YYYY-MM-DD')")).await);
    let success = ev(
        &app,
        "event_type, method, user_id, phone_number, created_at, ip, user_agent, family_id",
        &format!("'login_success', 'password', '{a}', '{A_PHONE}', now() - interval '3 hours', '10.1.1.1', 'UA-1', gen_random_uuid()"),
    )
    .await;
    let cols = "event_type, method, failure_reason, user_id, phone_number, created_at";
    let wrong = ev(&app, cols, &format!("'login_failed', 'password', 'wrong_password', '{a}', '{A_PHONE}', now() - interval '2 hours'")).await;
    let otp = ev(&app, cols, &format!("'login_failed', 'otp', 'otp_invalid', NULL, '{A_PHONE}', now() - interval '1 hour'")).await;
    let nobody = ev(&app, cols, &format!("'login_failed', 'password', 'account_not_found', NULL, '{NOBODY}', now() - interval '30 minutes'")).await;
    let cols = "event_type, method, user_id, phone_number, created_at";
    let day_late = ev(&app, cols, &format!("'login_success', 'password', '{a}', '{A_PHONE}', '{day}T23:30:00+07:00'")).await;
    let day_next = ev(&app, cols, &format!("'login_success', 'password', '{a}', '{A_PHONE}', '{day2}T00:30:00+07:00'")).await;

    // ---------------------------------------------------------------- GET /events
    // newest first with limit / offset / nextOffset
    let all = get(&app, "/events?search=098886&limit=100").await;
    assert_eq!(all.status, 200, "{}", all.text);
    let all_ids = ids(&all);
    assert_eq!(all_ids, [&nobody, &otp, &wrong, &success, &day_next, &day_late].map(String::clone));
    let times = pluck(&all.body["items"], "createdAt");
    let mut newest_first = times.clone();
    newest_first.sort_by(|x, y| y.cmp(x));
    assert_eq!(newest_first, times);
    assert_matches(&all.body, json!({ "nextOffset": null, "truncated": false }));
    let p1 = get(&app, "/events?search=098886&limit=4").await;
    assert_eq!(ids(&p1), all_ids[..4]);
    assert_eq!(p1.body["nextOffset"], 4);
    let p2 = get(&app, "/events?search=098886&limit=4&offset=4").await;
    assert_eq!(ids(&p2), all_ids[4..]);
    assert!(p2.body["nextOffset"].is_null());
    let unfiltered = get(&app, "/events").await;
    assert_eq!(unfiltered.status, 200);
    assert!(unfiltered.body["items"].as_array().expect("items").len() <= 50);

    // row shape: account-less row keeps the entered phone with user null; OTP row resolved by phone
    let item = |id: &str| all.body["items"].as_array().and_then(|x| x.iter().find(|e| text(&e["id"]) == id)).unwrap_or_else(|| panic!("no event {id}")).clone();
    assert_matches(
        &item(&nobody),
        json!({ "eventType": "login_failed", "failureReason": "account_not_found", "method": "password", "phoneNumber": NOBODY, "user": null, "actor": null }),
    );
    assert_matches(&item(&otp), json!({ "user": { "id": a, "fullName": A_NAME, "phone": A_PHONE }, "failureReason": "otp_invalid" }));
    assert_eq!(
        keys(&item(&success)),
        ["actor", "createdAt", "droppedCount", "eventType", "failureReason", "familyId", "id", "ip", "method", "phoneNumber", "user", "userAgent"]
    );
    assert_matches(&item(&success), json!({ "ip": "10.1.1.1", "userAgent": "UA-1", "user": { "id": a } }));

    // result filter
    let failed = get(&app, "/events?search=098886&result=failed&limit=100").await;
    assert_eq!(sorted(ids(&failed)), sorted(vec![nobody.clone(), otp.clone(), wrong.clone()]));
    let ok = get(&app, "/events?search=098886&result=success&limit=100").await;
    let items = ok.body["items"].as_array().expect("items");
    assert!(items.iter().all(|e| e["eventType"] == "login_success"));
    assert_eq!(items.len(), 3);
    assert_eq!(get(&app, "/events?result=bogus").await.status, 400);

    // VN day bounds, `to` inclusive
    assert_eq!(ids(&get(&app, &format!("/events?search=098886&from={day}&to={day}")).await), std::slice::from_ref(&day_late));
    assert_eq!(ids(&get(&app, &format!("/events?search=098886&from={day2}&to={day2}")).await), std::slice::from_ref(&day_next));
    assert_eq!(ids(&get(&app, &format!("/events?search=098886&from={day}&to={day2}")).await).len(), 2);
    assert_eq!(get(&app, "/events?from=2026-02-30").await.status, 400);
    assert_eq!(get(&app, "/events?to=yesterday").await.status, 400);
    assert_eq!(get(&app, "/events?limit=101").await.status, 400);

    // search by name (accent-insensitive) includes phone-joined rows; by 0xxx; by an account-less phone
    let by_name = get(&app, "/events?search=dang%20thu%20lichsudn&limit=100").await;
    assert_eq!(by_name.status, 200);
    let found = ids(&by_name);
    for id in [&success, &wrong, &otp] {
        assert!(found.contains(id));
    }
    assert!(!found.contains(&nobody));
    assert_eq!(ids(&get(&app, "/events?search=0988860001&limit=100").await).len(), 5);
    let lone = get(&app, "/events?search=0988869999").await;
    assert_eq!(ids(&lone), std::slice::from_ref(&nobody));
    assert_matches(&lone.body["items"][0], json!({ "user": null, "phoneNumber": NOBODY }));
    let short = get(&app, "/events?search=12").await;
    assert_eq!((short.status, short.body["error"].as_str()), (400, Some("Từ khóa tìm kiếm quá ngắn.")));
    assert_eq!(get(&app, "/events?search=zzqxnomatch").await.body, json!({ "items": [], "nextOffset": null, "truncated": false }));

    // name lookup cap (200 profiles) sets truncated
    assert_eq!(get(&app, "/events?search=lichsudn&limit=100").await.body["truncated"], false);
    app.exec(
        "WITH u AS (
           INSERT INTO public.users (email)
           SELECT 'member-8498886' || g || '@otp.giapha.local' FROM generate_series(1000, 1200) g RETURNING id, email)
         INSERT INTO public.profiles (id, role, is_active, phone_number, full_name)
         SELECT id, 'member', true, '+8498886' || substring(email from 15 for 4), 'Lịchsửđn Đông ' || substring(email from 15 for 4) FROM u",
    )
    .await;
    let capped = get(&app, "/events?search=lichsudn&limit=100").await;
    assert_eq!(capped.status, 200);
    assert_eq!(capped.body["truncated"], true);
    app.exec("DELETE FROM public.users WHERE email ~ '^member-8498886(1[01][0-9]{2}|1200)@otp.giapha.local$'").await;

    // ---------------------------------------------------------------- GET /users/:userId
    // live sessions only, loginAt/lastActiveAt after a rotation, last events incl. phone-joined rows
    let (c1, c2, dead) = (app.cookie_for(a).await, app.cookie_for(a).await, app.cookie_for(a).await);
    let (s1, s2, s3) = (sid_of(&c1), sid_of(&c2), sid_of(&dead));
    app.exec(&format!("UPDATE public.refresh_tokens SET revoked_at = now() WHERE family_id = '{s3}'")).await;
    // simulated rotation in family s1: a newer token from another device/IP
    app.exec(&format!(
        "INSERT INTO public.refresh_tokens (user_id, family_id, token_hash, expires_at, created_at, ip, user_agent)
         VALUES ('{a}', '{s1}', encode(gen_random_bytes(32), 'hex'), now() + interval '1 day', now() + interval '5 seconds', '10.9.9.9', 'rotated-UA')"
    ))
    .await;
    let r = get(&app, &format!("/users/{a}")).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_matches(&r.body["user"], json!({ "id": a, "fullName": A_NAME, "phone": A_PHONE, "role": "member", "isActive": true }));
    assert!(r.body["user"].get("lastSignInAt").is_some());
    let families = pluck(&r.body["sessions"], "familyId");
    assert!(families.contains(&s1) && families.contains(&s2));
    assert!(!families.contains(&s3));
    let rotated = r.body["sessions"].as_array().and_then(|x| x.iter().find(|s| s["familyId"] == s1.as_str())).expect("rotated session");
    assert!(rotated["lastActiveAt"].as_str() > rotated["loginAt"].as_str());
    assert_matches(rotated, json!({ "ip": "10.9.9.9", "userAgent": "rotated-UA", "isCurrent": false }));
    assert_eq!(families[0], s1); // most recently active first
    let event_ids: Vec<String> = r.body["events"].as_array().expect("events").iter().map(|e| text(&e["id"])).collect();
    for id in [&otp, &wrong, &success] {
        assert!(event_ids.contains(id));
    }
    assert!(!event_ids.contains(&nobody));
    assert!(event_ids.len() <= 20);
    assert!(!r.text.contains("token_hash") && !r.text.contains("tokenHash"));

    // isCurrent marks only the caller session
    let mine = app.cookie_for(ADMIN).await;
    let r = app.get(&format!("{BASE}/users/{ADMIN}"), &mine).await;
    assert_eq!(r.status, 200);
    let current: Vec<&Value> = r.body["sessions"].as_array().expect("sessions").iter().filter(|s| s["isCurrent"] == true).collect();
    assert_eq!(current.len(), 1);
    assert_eq!(current[0]["familyId"], sid_of(&mine).as_str());

    // 404 unknown, 400 malformed ids
    assert_eq!(get(&app, &format!("/users/{}", Uuid::new_v4())).await.status, 404);
    let bad = get(&app, "/users/not-a-uuid").await;
    assert_eq!((bad.status, bad.body["error"].as_str()), (400, Some("Mã không hợp lệ.")));
    assert_eq!(post(&app, &format!("/users/{a}/sessions/not-a-uuid/revoke")).await.status, 400);
    assert_eq!(post(&app, &format!("/users/not-a-uuid/sessions/{}/revoke", Uuid::new_v4())).await.status, 400);
    assert_eq!(post(&app, "/users/not-a-uuid/lock").await.status, 400);

    // ---------------------------------------------------------------- session actions
    // revoke one: target session dies, audited with actor; re-revoke -> 404 with no new row
    let target = app.cookie_for(a).await;
    let family = sid_of(&target);
    assert_eq!(app.get("/v1/auth/me", &target).await.status, 200);
    let r = post(&app, &format!("/users/{a}/sessions/{family}/revoke")).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(r.body, json!({ "revoked": 1, "isSelf": false }));
    assert_eq!(app.get("/v1/auth/me", &target).await.status, 401);
    let rows = admin_rows(&app, "admin_revoke_session", a).await;
    assert_eq!(Value::Array(rows), json!([{ "actor_id": ADMIN, "family_id": family, "phone_number": A_PHONE, "user_id": a }]));
    assert_eq!(post(&app, &format!("/users/{a}/sessions/{family}/revoke")).await.status, 404);
    assert_eq!(admin_rows(&app, "admin_revoke_session", a).await.len(), 1);

    // cross-user: B's family under A's path -> 404, still live, no audit row
    let b_cookie = app.cookie_for(b).await;
    assert_eq!(post(&app, &format!("/users/{a}/sessions/{}/revoke", sid_of(&b_cookie))).await.status, 404);
    assert_eq!(app.get("/v1/auth/me", &b_cookie).await.status, 200);
    assert_eq!(admin_rows(&app, "admin_revoke_session", b).await.len(), 0);
    assert_eq!(admin_rows(&app, "admin_revoke_session", a).await.len(), 1);

    // an expired family -> 404, no audit row
    let c = app.cookie_for(a).await;
    // the server compares with its own clock, not the database's
    let expired = (chrono::Utc::now() - chrono::Duration::seconds(1)).to_rfc3339();
    app.exec(&format!("UPDATE public.refresh_tokens SET expires_at = '{expired}' WHERE family_id = '{}'", sid_of(&c))).await;
    assert_eq!(post(&app, &format!("/users/{a}/sessions/{}/revoke", sid_of(&c))).await.status, 404);
    assert_eq!(admin_rows(&app, "admin_revoke_session", a).await.len(), 1);

    // revoking the caller's own session -> isSelf true
    let mine = app.cookie_for(ADMIN).await;
    let r = app.send("POST", &format!("{BASE}/users/{ADMIN}/sessions/{}/revoke", sid_of(&mine)), &mine, None).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body, json!({ "revoked": 1, "isSelf": true }));
    assert_eq!(app.get("/v1/auth/me", &mine).await.status, 401);
    app.exec(&format!("DELETE FROM public.login_events WHERE event_type = 'admin_revoke_session' AND user_id = '{ADMIN}'")).await;

    // revoke all: every session of the user dies, audited even with nothing live; 404 unknown
    let (c1, c2) = (app.cookie_for(b).await, app.cookie_for(b).await);
    let r = post(&app, &format!("/users/{b}/sessions/revoke-all")).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body["isSelf"], false);
    assert!(r.body["revoked"].as_i64() >= Some(2));
    assert_eq!(app.get("/v1/auth/me", &c1).await.status, 401);
    assert_eq!(app.get("/v1/auth/me", &c2).await.status, 401);
    assert_eq!(post(&app, &format!("/users/{b}/sessions/revoke-all")).await.body, json!({ "revoked": 0, "isSelf": false }));
    let rows = admin_rows(&app, "admin_revoke_all", b).await;
    assert_eq!(rows.len(), 2);
    assert_matches(&rows[0], json!({ "actor_id": ADMIN, "phone_number": B_PHONE }));
    assert_eq!(post(&app, &format!("/users/{}/sessions/revoke-all", Uuid::new_v4())).await.status, 404);

    // revoke all on self -> isSelf true
    let mine = app.cookie_for(ADMIN).await;
    let r = app.send("POST", &format!("{BASE}/users/{ADMIN}/sessions/revoke-all"), &mine, None).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body["isSelf"], true);
    app.exec(&format!("DELETE FROM public.login_events WHERE event_type = 'admin_revoke_all' AND user_id = '{ADMIN}'")).await;

    // ---------------------------------------------------------------- lock / unlock
    // lock + unlock a member: is_active, sessions revoked, audit rows; visible in the admin feed
    let c = app.cookie_for(a).await;
    let lock = post(&app, &format!("/users/{a}/lock")).await;
    assert_eq!(lock.status, 200);
    assert_eq!(lock.body, json!({ "success": true }));
    assert_eq!(is_active(&app, a).await, false);
    assert_eq!(app.get("/v1/auth/me", &c).await.status, 401);
    assert_eq!(post(&app, &format!("/users/{a}/unlock")).await.status, 200);
    assert_eq!(is_active(&app, a).await, true);
    assert_eq!(pluck(&Value::Array(admin_rows(&app, "admin_lock", a).await), "actor_id"), [ADMIN]);
    assert_eq!(pluck(&Value::Array(admin_rows(&app, "admin_unlock", a).await), "actor_id"), [ADMIN]);
    let feed = get(&app, "/events?search=0988860001&result=admin&limit=100").await;
    let types = pluck(&feed.body["items"], "eventType");
    for t in ["admin_lock", "admin_unlock", "admin_revoke_session"] {
        assert!(types.iter().any(|x| x == t), "{t} missing from {types:?}");
    }
    assert!(types.iter().all(|t| t.starts_with("admin_")));
    let lock_row = feed.body["items"].as_array().and_then(|x| x.iter().find(|e| e["eventType"] == "admin_lock")).expect("lock row");
    assert_matches(&lock_row["actor"], json!({ "id": ADMIN, "fullName": "Admin Fixture" }));
    assert_matches(&lock_row["user"], json!({ "id": a }));

    // self -> 400; another admin -> 403 on both routes; unlocking an admin is allowed
    let own = post(&app, &format!("/users/{ADMIN}/lock")).await;
    assert_eq!((own.status, own.body["error"].as_str()), (400, Some("Không thể tự khóa tài khoản của bạn.")));
    assert_eq!(app.send("PATCH", &format!("/v1/users/{ADMIN}/active"), "admin", Some(json!({ "is_active": false }))).await.status, 400);
    app.exec(&format!("UPDATE public.profiles SET role = 'admin' WHERE id = '{b}'")).await;
    let via_new = post(&app, &format!("/users/{b}/lock")).await;
    let via_old = app.send("PATCH", &format!("/v1/users/{b}/active"), "admin", Some(json!({ "is_active": false }))).await;
    let still_active = is_active(&app, b).await;
    let lock_rows = admin_rows(&app, "admin_lock", b).await.len();
    let unlock = post(&app, &format!("/users/{b}/unlock")).await;
    app.exec(&format!("UPDATE public.profiles SET role = 'member' WHERE id = '{b}'")).await;
    assert_eq!((via_new.status, via_new.body["error"].as_str()), (403, Some("Không thể khóa tài khoản quản trị viên khác. Hãy hạ vai trò trước.")));
    assert_eq!(via_old.status, 403);
    assert_eq!(still_active, true);
    assert_eq!(lock_rows, 0);
    assert_eq!(unlock.status, 200);
    assert_eq!(post(&app, &format!("/users/{}/lock", Uuid::new_v4())).await.status, 404);

    // feed never exposes token material
    let r = get(&app, "/events?search=098886&limit=100").await;
    assert!(!r.text.contains("token_hash") && !r.text.contains("tokenHash"));

    // the four login_events indexes exist
    let indexes =
        pluck(&Value::Array(app.rows("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'login_events'").await), "indexname");
    for index in ["idx_login_events_created_at", "idx_login_events_user_created", "idx_login_events_ip", "idx_login_events_phone_trgm"] {
        assert!(indexes.iter().any(|i| i == index), "{index} missing");
    }

    cleanup(&app).await;
    app.cleanup_sessions().await;
}
