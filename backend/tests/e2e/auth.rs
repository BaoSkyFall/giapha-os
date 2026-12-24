//! Auth (port of `test/auth.e2e-spec.ts`) against the seed-test fixtures. The OTP gateway runs in
//! stub mode (accepts OTP_STUB_CODE). Accounts created here use the +8498888xxxx range and are
//! deleted before and after the run.

use giapha_backend::users::{NewUser, create_user};
use giapha_backend::util::sha256_hex;
use serde_json::{Value, json};
use sqlx::Connection;

use crate::support::{App, Res, assert_matches, env, jwt_claims, test_database_url};

const STUB_CODE: &str = "123456";
const ADMIN: (&str, &str, &str) = ("00000000-0000-4000-8000-000000000001", "0900000001", "135790");
const MEMBER: (&str, &str, &str) = ("00000000-0000-4000-8000-000000000003", "0900000003", "112233");
const INACTIVE: (&str, &str) = ("0900000004", "000000");

/// Cookie header from a response's Set-Cookie (only non-empty values).
fn jar(r: &Res) -> String {
    let pairs: Vec<String> = r.set_cookies().iter().filter_map(|c| c.split(';').next().map(str::to_string)).filter(|kv| !kv.ends_with('=')).collect();
    pairs.join("; ")
}

fn clears_cookies(r: &Res) -> bool {
    ["gp_at", "gp_rt"].iter().all(|n| r.set_cookies().iter().any(|c| c.starts_with(&format!("{n}=;")) && c.contains("Expires=Thu, 01 Jan 1970")))
}

async fn cleanup(app: &App) {
    app.exec("DELETE FROM public.users WHERE id IN (SELECT id FROM public.profiles WHERE phone_number LIKE '+8498888%')").await;
    app.exec("DELETE FROM public.users WHERE email LIKE 'member-8498888%@otp.giapha.local'").await;
    app.exec("DELETE FROM public.phone_otp_requests WHERE phone_number LIKE '+8498888%'").await;
    app.exec("DELETE FROM public.auth_rate_limits").await;
}

async fn post(app: &App, path: &str, cookie: &str, body: Value) -> Res {
    app.send("POST", path, cookie, Some(body)).await
}

async fn phone_login(app: &App, phone: &str, pin: &str) -> Res {
    post(app, "/v1/auth/phone/login", "", json!({ "phoneNumber": phone, "password": pin })).await
}

async fn refresh(app: &App, rt: &str) -> Res {
    app.send("POST", "/v1/auth/refresh", &format!("gp_rt={rt}"), None).await
}

async fn me(app: &App, cookie: &str) -> Res {
    app.get("/v1/auth/me", cookie).await
}

#[tokio::test]
async fn auth_flows() {
    let Some(app) = App::boot_with(&[("OTP_STUB_CODE", STUB_CODE), ("REFRESH_REUSE_GRACE_SECONDS", "30")], false).await else { return };
    cleanup(&app).await;
    let hashes_before = app.rows("SELECT id::text AS id, password_hash AS h FROM public.users ORDER BY id").await;

    // ---------------------------------------------------------------- admin-role phone account
    let r = phone_login(&app, ADMIN.1, ADMIN.2).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_matches(&r.body, json!({ "ok": true, "profile": { "id": ADMIN.0, "role": "admin" } }));
    assert!(!r.text.contains("accessToken") && !r.text.contains("refreshToken"));
    let cookies = r.set_cookies();
    let cookie = |name: &str| cookies.iter().find(|c| c.starts_with(&format!("{name}="))).unwrap_or_else(|| panic!("no {name} cookie")).clone();
    assert!(cookie("gp_at").contains("HttpOnly"));
    assert!(cookie("gp_rt").contains("HttpOnly"));
    assert!(cookie("gp_rt").contains("SameSite=Lax"));
    let who = me(&app, &jar(&r)).await;
    assert_eq!(who.status, 200);
    assert_matches(&who.body["profile"], json!({ "id": ADMIN.0, "role": "admin" }));
    // wrong admin PIN -> 401
    assert_eq!(phone_login(&app, ADMIN.1, "000001").await.status, 401);

    // ---------------------------------------------------------------- phone check / login / register
    let check = |phone: &'static str| {
        let app = &app;
        async move { post(app, "/v1/auth/phone/check", "", json!({ "phoneNumber": phone })).await.body }
    };
    assert_matches(&check(MEMBER.1).await, json!({ "ok": true, "exists": true, "canLogin": true }));
    assert_matches(&check(INACTIVE.0).await, json!({ "ok": true, "exists": true, "canLogin": false }));
    assert_matches(&check("0988880099").await, json!({ "ok": true, "exists": false, "canLogin": false }));

    // member logs in with the existing $2a$ PIN, /me returns {user (user_metadata), profile}
    let r = phone_login(&app, MEMBER.1, MEMBER.2).await;
    assert_eq!(r.status, 200);
    assert_matches(&r.body, json!({ "ok": true, "profile": { "id": MEMBER.0, "role": "member" } }));
    let who = me(&app, &jar(&r)).await;
    assert_eq!(who.status, 200);
    assert_matches(&who.body["user"], json!({ "id": MEMBER.0, "user_metadata": { "phone_number": "+84900000003" } }));
    assert!(who.body["user"].get("password_hash").is_none());
    assert_matches(&who.body["profile"], json!({ "id": MEMBER.0, "role": "member", "is_active": true }));

    // wrong PIN / inactive / bad format
    assert_eq!(phone_login(&app, MEMBER.1, "000001").await.status, 401);
    assert_eq!(phone_login(&app, INACTIVE.0, INACTIVE.1).await.status, 401);
    let fmt = phone_login(&app, MEMBER.1, "12345").await;
    assert_eq!((fmt.status, fmt.body["error"].as_str()), (400, Some("Mật khẩu phải gồm đúng 6 chữ số.")));
    // /me without a session -> 401
    assert_eq!(me(&app, "").await.status, 401);

    // register creates an active member with a $2a$ hash, then 409 on repeat
    let register = json!({ "phoneNumber": "0988880001", "password": "654321" });
    let r = post(&app, "/v1/auth/phone/register", "", register.clone()).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_matches(&r.body, json!({ "ok": true, "profile": { "phoneNumber": "+84988880001" } }));
    assert!(r.cookie("gp_rt").is_some_and(|v| !v.is_empty()));
    let row = app
        .rows(
            "SELECT u.password_hash, u.email_confirmed_at, p.role::text AS role, p.is_active, p.phone_number
               FROM public.users u JOIN public.profiles p ON p.id = u.id WHERE u.email = 'member-84988880001@otp.giapha.local'",
        )
        .await
        .into_iter()
        .next()
        .expect("registered user");
    assert!(row["password_hash"].as_str().expect("hash").starts_with("$2a$"));
    assert!(!row["email_confirmed_at"].is_null());
    assert_matches(&row, json!({ "role": "member", "is_active": true, "phone_number": "+84988880001" }));
    assert_eq!(post(&app, "/v1/auth/phone/register", "", register).await.status, 409);
    assert_eq!(phone_login(&app, "0988880001", "654321").await.status, 200);

    // ---------------------------------------------------------------- OTP register, forgot/reset, change
    let phone = "0988880003";
    let otp_send = |purpose: &'static str| {
        let app = &app;
        async move { post(app, "/v1/auth/otp/send", "", json!({ "phoneNumber": phone, "purpose": purpose })).await }
    };
    // OTP register: send, cooldown, wrong code, correct code creates the account
    let sent = otp_send("register").await;
    assert_eq!(sent.status, 200, "{}", sent.text);
    assert_matches(&sent.body, json!({ "ok": true, "resendAvailableIn": 30, "expiresIn": 300 }));
    let provider = app.scalar("SELECT provider_request_id FROM public.phone_otp_requests WHERE phone_number = '+84988880003' LIMIT 1").await;
    assert!(provider.as_str().expect("provider_request_id").starts_with("stub-"));
    assert_eq!(otp_send("register").await.status, 429);
    let wrong = post(&app, "/v1/auth/otp/verify", "", json!({ "phoneNumber": phone, "code": "000000", "purpose": "register", "password": "111111" })).await;
    assert_eq!(wrong.status, 400);
    assert_matches(&wrong.body, json!({ "error": "Ma OTP khong dung.", "remainingAttempts": 4 }));
    let ok = post(&app, "/v1/auth/otp/verify", "", json!({ "phoneNumber": phone, "code": STUB_CODE, "purpose": "register", "password": "111111" })).await;
    assert_eq!(ok.status, 200, "{}", ok.text);
    assert_matches(&ok.body, json!({ "ok": true, "profile": { "phoneNumber": "+84988880003" } }));
    assert!(ok.cookie("gp_at").is_some_and(|v| !v.is_empty()));

    // forgot password: OTP verify returns a reset grant
    assert_eq!(otp_send("forgot_password").await.status, 200);
    let v = post(&app, "/v1/auth/otp/verify", "", json!({ "phoneNumber": phone, "code": STUB_CODE, "purpose": "forgot_password" })).await;
    assert_eq!(v.status, 200, "{}", v.text);
    let reset_grant = v.body["resetGrant"].as_str().expect("resetGrant").to_string();
    assert!(reset_grant.len() == 48 && reset_grant.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));

    // reset consumes the grant once and sets the new PIN
    let r = post(&app, "/v1/auth/password/reset", "", json!({ "phoneNumber": phone, "resetGrant": reset_grant, "newPassword": "222222" })).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert!(r.cookie("gp_rt").is_some_and(|v| !v.is_empty()));
    let reuse = post(&app, "/v1/auth/password/reset", "", json!({ "phoneNumber": phone, "resetGrant": reset_grant, "newPassword": "444444" })).await;
    assert_eq!(reuse.status, 401);
    assert_eq!(phone_login(&app, phone, "111111").await.status, 401);
    assert_eq!(phone_login(&app, phone, "222222").await.status, 200);

    // change password requires the current PIN
    let cookie = jar(&phone_login(&app, phone, "222222").await);
    let bad = post(&app, "/v1/auth/password/change", &cookie, json!({ "currentPassword": "999999", "newPassword": "333333" })).await;
    assert_eq!((bad.status, bad.body["error"].as_str()), (400, Some("Mat khau hien tai khong dung.")));
    assert_eq!(post(&app, "/v1/auth/password/change", &cookie, json!({ "currentPassword": "222222", "newPassword": "333333" })).await.status, 200);
    assert_eq!(phone_login(&app, phone, "333333").await.status, 200);
    assert_eq!(post(&app, "/v1/auth/password/change", "", json!({ "currentPassword": "1", "newPassword": "2" })).await.status, 401);

    // profile/complete updates the profile and re-issues gp_at with pc=true
    let login = phone_login(&app, phone, "333333").await;
    let payload = json!({ "fullName": "Thử Nghiệm", "birthYear": 1990, "branch": "Phái Ba", "generation": 5 });
    let r = post(&app, "/v1/auth/profile/complete", &jar(&login), payload.clone()).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(jwt_claims(&r.cookie("gp_at").expect("gp_at"))["pc"], true);
    let admin = phone_login(&app, ADMIN.1, ADMIN.2).await;
    assert_eq!(post(&app, "/v1/auth/profile/complete", &jar(&admin), payload).await.status, 403);

    // profile/complete with deferBranch skips branch/generation and still sets pc=true
    let login = phone_login(&app, phone, "333333").await;
    let missing = post(&app, "/v1/auth/profile/complete", &jar(&login), json!({ "fullName": "Bổ Sung Sau", "birthYear": 1992 })).await;
    assert_eq!(missing.status, 400);
    let r = post(
        &app,
        "/v1/auth/profile/complete",
        &jar(&login),
        json!({ "fullName": "Bổ Sung Sau", "birthYear": 1992, "branch": "Phái Ba", "generation": 5, "deferBranch": true }),
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_eq!(jwt_claims(&r.cookie("gp_at").expect("gp_at"))["pc"], true);
    let row = app
        .rows("SELECT branch, generation, profile_completed_at FROM public.profiles WHERE full_name = 'Bổ Sung Sau'")
        .await
        .into_iter()
        .next()
        .expect("profile");
    assert!(row["branch"].is_null() && row["generation"].is_null());
    assert!(!row["profile_completed_at"].is_null());

    // ---------------------------------------------------------------- rate limits
    // 11th phone login within 5 min -> 429
    let mut statuses = Vec::new();
    for _ in 0..11 {
        statuses.push(phone_login(&app, "0988880002", "123123").await.status);
    }
    assert!(statuses[..10].iter().all(|s| *s == 401), "{statuses:?}");
    assert_eq!(statuses[10], 429);

    // 6th OTP verify -> locked (5 wrong attempts invalidate the challenge)
    let locked_phone = "0988880004";
    assert_eq!(post(&app, "/v1/auth/otp/send", "", json!({ "phoneNumber": locked_phone, "purpose": "register" })).await.status, 200);
    let verify = |code: &'static str| {
        let app = &app;
        async move { post(app, "/v1/auth/otp/verify", "", json!({ "phoneNumber": locked_phone, "code": code, "purpose": "register", "password": "111111" })).await }
    };
    let mut remaining = Vec::new();
    for _ in 0..5 {
        let r = verify("000000").await;
        assert_eq!(r.status, 400);
        remaining.push(r.body["remainingAttempts"].as_i64());
    }
    assert_eq!(remaining, [Some(4), Some(3), Some(2), Some(1), Some(0)]);
    let sixth = verify(STUB_CODE).await; // even the right code is refused now
    assert_eq!((sixth.status, sixth.body["error"].as_str()), (400, Some("Khong tim thay yeu cau OTP hop le. Vui long gui lai ma.")));
    let reason = app.scalar("SELECT failure_reason FROM public.phone_otp_requests WHERE phone_number = '+84988880004' LIMIT 1").await;
    assert_eq!(reason, "attempt_limit_reached");

    // ---------------------------------------------------------------- refresh / logout / deactivate
    let login = || phone_login(&app, "0988880001", "654321");
    // rotation: each refresh returns a new gp_rt and a valid gp_at
    let rt1 = login().await.cookie("gp_rt").expect("gp_rt");
    let r1 = refresh(&app, &rt1).await;
    assert_eq!(r1.status, 200, "{}", r1.text);
    let rt2 = r1.cookie("gp_rt").expect("rotated gp_rt");
    assert!(!rt2.is_empty() && rt2 != rt1);
    assert_eq!(me(&app, &jar(&r1)).await.status, 200);
    assert_eq!(refresh(&app, &rt2).await.status, 200);

    // parallel refresh with the same token: both succeed (row lock + sibling in grace)
    let rt = login().await.cookie("gp_rt").expect("gp_rt");
    let (a, b) = tokio::join!(refresh(&app, &rt), refresh(&app, &rt));
    assert_eq!((a.status, b.status), (200, 200));
    assert_ne!(a.cookie("gp_rt"), b.cookie("gp_rt"));
    let children = app
        .count(&format!(
            "SELECT count(*) FROM public.refresh_tokens
              WHERE revoked_at IS NULL AND parent_id = (SELECT id FROM public.refresh_tokens WHERE token_hash = '{}')",
            sha256_hex(&rt)
        ))
        .await;
    assert_eq!(children, 2);

    // replay after the grace window revokes the whole family
    let rt1 = login().await.cookie("gp_rt").expect("gp_rt");
    let r1 = refresh(&app, &rt1).await;
    let rt2 = r1.cookie("gp_rt").expect("gp_rt");
    app.exec(&format!("UPDATE public.refresh_tokens SET rotated_at = now() - interval '60 seconds' WHERE token_hash = '{}'", sha256_hex(&rt1))).await;
    let replay = refresh(&app, &rt1).await;
    assert_eq!(replay.status, 401);
    assert!(clears_cookies(&replay));
    assert_eq!(refresh(&app, &rt2).await.status, 401);
    assert_eq!(me(&app, &jar(&r1)).await.status, 401);
    let reason = app.scalar(&format!("SELECT revoked_reason FROM public.refresh_tokens WHERE token_hash = '{}'", sha256_hex(&rt2))).await;
    assert_eq!(reason, "reuse_detected");

    // logout revokes the session and clears cookies
    let l = login().await;
    let out = app.send("POST", "/v1/auth/logout", &jar(&l), None).await;
    assert_eq!(out.status, 200);
    assert!(clears_cookies(&out));
    assert_eq!(me(&app, &jar(&l)).await.status, 401);
    assert_eq!(refresh(&app, &l.cookie("gp_rt").expect("gp_rt")).await.status, 401);

    // deactivate -> session dies (401 + cleared cookies on /me and refresh)
    let l = phone_login(&app, MEMBER.1, MEMBER.2).await;
    assert_eq!(me(&app, &jar(&l)).await.status, 200);
    app.exec(&format!("UPDATE public.profiles SET is_active = false WHERE id = '{}'", MEMBER.0)).await;
    let dead = me(&app, &jar(&l)).await;
    let refreshed = refresh(&app, &l.cookie("gp_rt").expect("gp_rt")).await;
    app.exec(&format!("UPDATE public.profiles SET is_active = true WHERE id = '{}'", MEMBER.0)).await;
    assert_eq!(dead.status, 401);
    assert!(clears_cookies(&dead));
    assert_eq!(refreshed.status, 401);

    // ---------------------------------------------------------------- no login changed any pre-existing password_hash
    cleanup(&app).await;
    assert_eq!(app.rows("SELECT id::text AS id, password_hash AS h FROM public.users ORDER BY id").await, hashes_before);
    app.exec("DELETE FROM public.refresh_tokens").await;
}

/// On an empty, freshly migrated scratch database (dropped afterwards).
#[tokio::test]
async fn first_user_ever_becomes_a_confirmed_active_admin_later_users_are_members() {
    let Some(url) = test_database_url() else { return };
    let name = format!("giapha_first_user_{}", std::process::id());
    let mut admin = sqlx::PgConnection::connect(&url).await.expect("connect");
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP DATABASE IF EXISTS {name} WITH (FORCE)"))).execute(&mut admin).await.expect("drop");
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE {name}"))).execute(&mut admin).await.expect("create scratch database");
    let mut scratch_url = reqwest::Url::parse(&url).expect("url");
    scratch_url.set_path(&name);

    let mut conn = sqlx::PgConnection::connect(scratch_url.as_str()).await.expect("connect scratch");
    let dir = env("MIGRATIONS_DIR").unwrap_or_else(|| "prisma/migrations".into());
    let applied = giapha_backend::cli::migrate_deploy(&mut conn, std::path::Path::new(&dir)).await.expect("migrate");
    assert!(!applied.is_empty());
    conn.close().await.expect("close");

    let pool = sqlx::PgPool::connect(scratch_url.as_str()).await.expect("pool");
    let new = |email: &str, password: &str| NewUser { email: email.into(), password: password.into(), user_metadata: json!({}), ..Default::default() };
    assert!(create_user(&pool, new("first@fixture.test", "101010")).await.is_ok());
    assert!(create_user(&pool, new("second@fixture.test", "202020")).await.is_ok());
    let seen = giapha_backend::db::all(
        sqlx::query(
            "SELECT u.email, u.email_confirmed_at IS NOT NULL AS confirmed, p.role::text AS role, p.is_active AS active,
                    u.password_hash LIKE '$2a$%' AS hash2a
               FROM public.users u JOIN public.profiles p ON p.id = u.id ORDER BY u.email",
        ),
        &pool,
    )
    .await
    .expect("rows");
    pool.close().await;
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)"))).execute(&mut admin).await.expect("drop scratch database");
    assert_eq!(
        Value::Array(seen),
        json!([
            { "email": "first@fixture.test", "confirmed": true, "role": "admin", "active": true, "hash2a": true },
            { "email": "second@fixture.test", "confirmed": false, "role": "member", "active": true, "hash2a": true },
        ])
    );
}
