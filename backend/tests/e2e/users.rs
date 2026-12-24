//! Admin user management (port of `test/users.e2e-spec.ts`). Mutations only touch users created
//! here (phone range +8497777xxxx), deleted before and after the run; fixture hashes stay intact.

use giapha_backend::users::verify_password;
use serde_json::{Value, json};

use crate::support::{ADMIN, App, assert_matches, keys};

async fn cleanup(app: &App) {
    app.exec("DELETE FROM public.login_events WHERE phone_number LIKE '+8497777%'").await;
    app.exec("DELETE FROM public.users WHERE email LIKE 'member-8497777%@otp.giapha.local'").await;
    app.exec("DELETE FROM public.users WHERE id IN (SELECT id FROM public.profiles WHERE phone_number LIKE '+8497777%')").await;
}

async fn create_phone_user(app: &App, body: Value) -> crate::support::Res {
    app.send("POST", "/v1/users/phone", "admin", Some(body)).await
}

/// The profile created for `phone`, with its `users` row under "users".
async fn created(app: &App, phone: &str) -> Value {
    let rows = app
        .rows(&format!(
            "SELECT p.*, json_build_object('email', u.email, 'email_confirmed_at', u.email_confirmed_at, 'user_metadata', u.user_metadata,
                                           'password_hash', u.password_hash) AS users
               FROM public.profiles p JOIN public.users u ON u.id = p.id WHERE p.phone_number = '{phone}'"
        ))
        .await;
    rows.into_iter().next().unwrap_or_else(|| panic!("no profile for {phone}"))
}

async fn profile(app: &App, id: &str) -> Value {
    app.rows(&format!("SELECT * FROM public.profiles WHERE id = '{id}'")).await.into_iter().next().unwrap_or(Value::Null)
}

async fn live_families(app: &App, user_id: &str) -> i64 {
    app.count(&format!("SELECT count(*) FROM public.refresh_tokens WHERE user_id = '{user_id}' AND revoked_at IS NULL")).await
}

#[tokio::test]
async fn users_admin() {
    let Some(app) = App::boot().await else { return };
    cleanup(&app).await;
    let fixture_hashes = app.rows("SELECT id, password_hash FROM public.users ORDER BY id").await;

    // GET /v1/users lists users newest first with merged profile columns
    let r = app.get("/v1/users", "admin").await;
    assert_eq!(r.status, 200);
    let list = r.body.as_array().expect("array");
    let me = list.iter().find(|u| u["id"] == ADMIN).expect("admin row");
    assert_matches(me, json!({ "email": "admin@fixture.test", "role": "admin", "is_active": true, "full_name": "Admin Fixture" }));
    assert_eq!(keys(me), ["branch", "created_at", "email", "full_name", "generation", "id", "is_active", "phone_number", "role"]);
    let times: Vec<&str> = list.iter().filter_map(|u| u["created_at"].as_str()).collect();
    let mut newest_first = times.clone();
    newest_first.sort_by(|a, b| b.cmp(a));
    assert_eq!(newest_first, times);

    // ---- POST /v1/users/phone
    // basic mode creates an active member with the default PIN and an alias email
    let r = create_phone_user(&app, json!({ "phone_number": "0977770001" })).await;
    assert_eq!(r.status, 201, "{}", r.text);
    assert_eq!(r.body["success"], true);
    let p = created(&app, "+84977770001").await;
    assert_matches(&p, json!({ "id": r.body["id"], "role": "member", "is_active": true, "full_name": null, "profile_completed_at": null }));
    assert_eq!(p["users"]["email"], "member-84977770001@otp.giapha.local");
    assert!(!p["users"]["email_confirmed_at"].is_null());
    assert_eq!(p["users"]["user_metadata"], json!({ "phone_number": "+84977770001", "auth_method": "phone_password" }));
    let hash = p["users"]["password_hash"].as_str().expect("hash");
    assert!(hash.starts_with("$2a$10$"));
    assert!(verify_password("000000", Some(hash)).await);

    // advanced mode stores the profile and marks it completed
    let r = create_phone_user(
        &app,
        json!({
            "creation_mode": "advanced", "phone_number": "+84977770002", "role": "editor", "is_active": "false", "full_name": "  Phạm Văn Mới ",
            "birth_year": "1990", "birth_month": "2", "birth_day": "28", "branch": "Phái Ba", "generation": "7", "address": " Hà Nội ",
        }),
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.text);
    let p = created(&app, "+84977770002").await;
    assert_matches(
        &p,
        json!({
            "role": "editor", "is_active": false, "full_name": "Phạm Văn Mới", "birth_year": 1990, "birth_month": 2, "birth_day": 28,
            "branch": "Phái Ba", "generation": 7, "address": "Hà Nội",
        }),
    );
    assert!(!p["profile_completed_at"].is_null());

    let adv = |extra: Value| {
        let mut body = json!({ "phone_number": "0977770009", "creation_mode": "advanced", "full_name": "A", "birth_year": "1990" });
        body.as_object_mut().expect("object").extend(extra.as_object().expect("object").clone());
        body
    };
    for (body, message) in [
        (json!({ "phone_number": "0977770009", "role": "owner" }), "Vai trò không hợp lệ."),
        (json!({}), "Số điện thoại là bắt buộc."),
        (json!({ "phone_number": "12" }), "Số điện thoại không hợp lệ."),
        (json!({ "phone_number": "0977770009", "creation_mode": "advanced" }), "Họ và tên là bắt buộc ở chế độ nâng cao."),
        (adv(json!({ "birth_year": "1800" })), "Năm sinh không hợp lệ (1900-2100)."),
        (adv(json!({ "birth_day": "3" })), "Cần nhập tháng nếu có ngày sinh."),
        (adv(json!({ "birth_month": "2", "birth_day": "30" })), "Ngày sinh không tồn tại trong tháng đã chọn."),
        (adv(json!({ "branch": "X" })), "Nhánh không hợp lệ."),
        (adv(json!({ "branch": "Phái Ba", "generation": "16" })), "Đời thứ không hợp lệ (1-15)."),
    ] {
        let r = create_phone_user(&app, body.clone()).await;
        assert_eq!(r.status, 400, "{body}");
        assert_eq!(r.body["error"], message, "{body}");
    }
    // duplicate phone -> 409
    let r = create_phone_user(&app, json!({ "phone_number": "0977770001" })).await;
    assert_eq!(r.status, 409);
    assert_eq!(r.body["error"], "So dien thoai da ton tai.");

    // ---- role / active / reset / delete revoke the target sessions
    create_phone_user(&app, json!({ "phone_number": "0977770003" })).await;
    let target = created(&app, "+84977770003").await["id"].as_str().expect("id").to_string();

    // PATCH role changes the role and kills existing sessions
    let session = app.cookie_for(&target).await;
    assert_eq!(app.get("/v1/auth/me", &session).await.status, 200);
    let r = app.send("PATCH", &format!("/v1/users/{target}/role"), "admin", Some(json!({ "role": "editor" }))).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body, json!({ "success": true }));
    assert_eq!(profile(&app, &target).await["role"], "editor");
    assert_eq!(live_families(&app, &target).await, 0);
    assert_eq!(app.get("/v1/auth/me", &session).await.status, 401);
    let bad = app.send("PATCH", &format!("/v1/users/{target}/role"), "admin", Some(json!({ "role": "root" }))).await;
    assert_eq!(bad.status, 400);
    assert_eq!(bad.body["error"], "Vai trò không hợp lệ.");

    // PATCH active toggles is_active and kills existing sessions
    let session = app.cookie_for(&target).await;
    let active = format!("/v1/users/{target}/active");
    assert_eq!(app.send("PATCH", &active, "admin", Some(json!({ "is_active": false }))).await.status, 200);
    assert_eq!(profile(&app, &target).await["is_active"], false);
    assert_eq!(live_families(&app, &target).await, 0);
    assert_eq!(app.get("/v1/auth/me", &session).await.status, 401);
    assert_eq!(app.send("PATCH", &active, "admin", Some(json!({ "is_active": true }))).await.status, 200);
    assert_eq!(app.send("PATCH", &active, "admin", Some(json!({ "is_active": "yes" }))).await.status, 400);
    // admin login history: both toggles are audited with the acting admin
    let rows = app
        .rows(&format!(
            "SELECT event_type, actor_id FROM public.login_events
              WHERE user_id = '{target}' AND event_type IN ('admin_lock', 'admin_unlock') ORDER BY created_at ASC"
        ))
        .await;
    assert_eq!(Value::Array(rows), json!([{ "event_type": "admin_lock", "actor_id": ADMIN }, { "event_type": "admin_unlock", "actor_id": ADMIN }]));

    // PATCH active refuses self (400) and another admin (403, demote first)
    let own = app.send("PATCH", &format!("/v1/users/{ADMIN}/active"), "admin", Some(json!({ "is_active": false }))).await;
    assert_eq!(own.status, 400);
    assert_eq!(own.body["error"], "Không thể tự khóa tài khoản của bạn.");
    app.exec(&format!("UPDATE public.profiles SET role = 'admin' WHERE id = '{target}'")).await;
    let other = app.send("PATCH", &active, "admin", Some(json!({ "is_active": false }))).await;
    let still_active = profile(&app, &target).await["is_active"].clone();
    app.exec(&format!("UPDATE public.profiles SET role = 'editor' WHERE id = '{target}'")).await;
    assert_eq!(other.status, 403);
    assert_eq!(still_active, true);

    // POST reset-password sets 000000 and revokes
    app.exec(&format!("UPDATE public.users SET password_hash = NULL WHERE id = '{target}'")).await;
    app.cookie_for(&target).await;
    assert_eq!(app.send("POST", &format!("/v1/users/{target}/reset-password"), "admin", None).await.status, 200);
    let hash = app.scalar(&format!("SELECT password_hash FROM public.users WHERE id = '{target}'")).await;
    let hash = hash.as_str().expect("hash");
    assert!(hash.starts_with("$2a$10$"));
    assert!(verify_password("000000", Some(hash)).await);
    assert_eq!(live_families(&app, &target).await, 0);

    // self reset / self delete are refused; unknown ids -> 404
    let r = app.send("POST", &format!("/v1/users/{ADMIN}/reset-password"), "admin", None).await;
    assert_eq!((r.status, r.body["error"].as_str()), (400, Some("Cannot reset your own password.")));
    let r = app.send("DELETE", &format!("/v1/users/{ADMIN}"), "admin", None).await;
    assert_eq!((r.status, r.body["error"].as_str()), (400, Some("Cannot delete yourself.")));
    let unknown = "00000000-0000-4000-8000-00000000ffff";
    assert_eq!(app.send("DELETE", &format!("/v1/users/{unknown}"), "admin", None).await.status, 404);
    assert_eq!(app.send("POST", &format!("/v1/users/{unknown}/reset-password"), "admin", None).await.status, 404);
    assert_eq!(app.send("PATCH", "/v1/users/not-a-uuid/role", "admin", Some(json!({ "role": "member" }))).await.status, 400);

    // DELETE removes the user and its profile
    assert_eq!(app.send("DELETE", &format!("/v1/users/{target}"), "admin", None).await.status, 200);
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.users WHERE id = '{target}'")).await, 0);
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.profiles WHERE id = '{target}'")).await, 0);

    cleanup(&app).await;
    // no fixture password hash changed
    assert_eq!(app.rows("SELECT id, password_hash FROM public.users ORDER BY id").await, fixture_hashes);
    app.cleanup_sessions().await;
}
