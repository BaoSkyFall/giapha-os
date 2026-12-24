//! Login audit (port of `test/login-audit.e2e-spec.ts`). OTP gateway in stub mode. Accounts
//! created here use the +8498887xxxx range and are deleted, with their login_events and
//! rate-limit rows, before and after the run.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use giapha_backend::login_audit::{EventWriter, LoginEvent};
use serde_json::{Value, json};

use crate::support::{App, Res, assert_matches, keys, sid_of};

const STUB_CODE: &str = "123456";
const MEMBER_ID: &str = "00000000-0000-4000-8000-000000000003";
const MEMBER_PHONE: &str = "0900000003";
const MEMBER_E164: &str = "+84900000003";
const MEMBER_PIN: &str = "112233";
const INACTIVE_PHONE: &str = "0900000004";
const INACTIVE_E164: &str = "+84900000004";

struct FailingWriter(Arc<AtomicUsize>);

impl EventWriter for FailingWriter {
    fn write<'a>(&'a self, _rows: &'a [LoginEvent]) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Err("boom".to_string()) })
    }
}

async fn cleanup(app: &App, started_at: &str) {
    app.exec("DELETE FROM public.users WHERE id IN (SELECT id FROM public.profiles WHERE phone_number LIKE '+8498887%')").await;
    app.exec("DELETE FROM public.users WHERE email LIKE 'member-8498887%@otp.giapha.local'").await;
    app.exec("DELETE FROM public.phone_otp_requests WHERE phone_number LIKE '+8498887%'").await;
    app.exec(&format!("DELETE FROM public.auth_rate_limits WHERE key LIKE '%+8498887%' OR key LIKE '%{MEMBER_E164}%' OR key LIKE '%{INACTIVE_E164}%'")).await;
    app.exec(&format!(
        "DELETE FROM public.login_events WHERE phone_number LIKE '+8498887%'
            OR (phone_number IN ('{MEMBER_E164}', '{INACTIVE_E164}') AND created_at >= '{started_at}')"
    ))
    .await;
}

/// Events for a phone written by this suite, oldest first, after flushing the buffer.
async fn events_for(app: &App, e164: &str, started_at: &str) -> Vec<Value> {
    app.st.audit.drain().await;
    app.rows(&format!(
        "SELECT event_type, method, user_id, failure_reason, user_agent, ip, family_id FROM public.login_events
          WHERE phone_number = '{e164}' AND created_at >= '{started_at}' ORDER BY created_at ASC, id ASC"
    ))
    .await
}

async fn phone_login(app: &App, phone: &str, pin: &str) -> Res {
    let req = app.request("POST", "/v1/auth/phone/login").header("User-Agent", "audit-e2e/1.0").json(&json!({ "phoneNumber": phone, "password": pin }));
    Res::of(req.send().await.expect("request")).await
}

async fn post(app: &App, path: &str, body: Value) -> Res {
    app.send("POST", path, "", Some(body)).await
}

fn sid(r: &Res) -> String {
    sid_of(&r.cookie("gp_at").expect("gp_at"))
}

fn summary(rows: &[Value], fields: &[&str]) -> Value {
    Value::Array(rows.iter().map(|e| Value::Array(fields.iter().map(|f| e[*f].clone()).collect())).collect())
}

#[tokio::test]
async fn login_audit() {
    let Some(app) = App::boot_with(&[("OTP_STUB_CODE", STUB_CODE)], false).await else { return };
    let started_at = app.scalar("SELECT (now() - interval '1 second')::text").await.as_str().expect("timestamp").to_string();
    cleanup(&app, &started_at).await;

    // ---- AC 1: one login_success per method, family_id = the session cookie sid
    // password
    let r = phone_login(&app, MEMBER_PHONE, MEMBER_PIN).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let family = sid(&r);
    let rows: Vec<Value> = events_for(&app, MEMBER_E164, &started_at).await.into_iter().filter(|e| e["family_id"] == family.as_str()).collect();
    assert_eq!(rows.len(), 1);
    assert_matches(
        &rows[0],
        json!({ "event_type": "login_success", "method": "password", "user_id": MEMBER_ID, "failure_reason": null, "user_agent": "audit-e2e/1.0" }),
    );
    assert!(rows[0]["ip"].is_string());

    // register
    let r = post(&app, "/v1/auth/phone/register", json!({ "phoneNumber": "0988870001", "password": "111111" })).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let rows = events_for(&app, "+84988870001", &started_at).await;
    assert_eq!(rows.len(), 1);
    assert_matches(&rows[0], json!({ "event_type": "login_success", "method": "register", "user_id": r.body["profile"]["id"], "family_id": sid(&r) }));

    // OTP register, then forgot-password reset
    let phone = "0988870002";
    assert_eq!(post(&app, "/v1/auth/otp/send", json!({ "phoneNumber": phone, "purpose": "register" })).await.status, 200);
    let v = post(&app, "/v1/auth/otp/verify", json!({ "phoneNumber": phone, "code": STUB_CODE, "purpose": "register", "password": "111111" })).await;
    assert_eq!(v.status, 200, "{}", v.text);
    assert_eq!(post(&app, "/v1/auth/otp/send", json!({ "phoneNumber": phone, "purpose": "forgot_password" })).await.status, 200);
    let g = post(&app, "/v1/auth/otp/verify", json!({ "phoneNumber": phone, "code": STUB_CODE, "purpose": "forgot_password" })).await;
    assert_eq!(g.status, 200);
    let r = post(&app, "/v1/auth/password/reset", json!({ "phoneNumber": phone, "resetGrant": g.body["resetGrant"], "newPassword": "222222" })).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let rows = events_for(&app, "+84988870002", &started_at).await;
    assert_eq!(
        summary(&rows, &["event_type", "method", "family_id"]),
        json!([["login_success", "otp", sid(&v)], ["login_success", "password_reset", sid(&r)]])
    );
    assert!(rows.iter().all(|e| e["user_id"] == v.body["profile"]["id"]));

    // ---- AC 2: wrong password -> login_failed wrong_password with the account id
    assert_eq!(phone_login(&app, MEMBER_PHONE, "999999").await.status, 401);
    let rows: Vec<Value> = events_for(&app, MEMBER_E164, &started_at).await.into_iter().filter(|e| e["event_type"] == "login_failed").collect();
    assert_eq!(rows.len(), 1);
    assert_matches(&rows[0], json!({ "method": "password", "failure_reason": "wrong_password", "user_id": MEMBER_ID }));

    // ---- AC 3: wrong and expired OTP
    let phone = "0988870003";
    assert_eq!(post(&app, "/v1/auth/otp/send", json!({ "phoneNumber": phone, "purpose": "register" })).await.status, 200);
    let verify = json!({ "phoneNumber": phone, "code": "000000", "purpose": "register", "password": "111111" });
    assert_eq!(post(&app, "/v1/auth/otp/verify", verify).await.status, 400);
    app.exec(
        "UPDATE public.phone_otp_requests SET expires_at = now() - interval '60 seconds'
          WHERE phone_number = '+84988870003' AND verified_at IS NULL AND invalidated_at IS NULL",
    )
    .await;
    let expired = post(&app, "/v1/auth/otp/verify", json!({ "phoneNumber": phone, "code": STUB_CODE, "purpose": "register", "password": "111111" })).await;
    assert_eq!(expired.status, 400);
    let rows = events_for(&app, "+84988870003", &started_at).await;
    assert_eq!(
        summary(&rows, &["event_type", "method", "failure_reason", "user_id"]),
        json!([["login_failed", "otp", "otp_invalid", null], ["login_failed", "otp", "otp_expired", null]])
    );

    // ---- AC 4: unknown phone -> account_not_found, normalized phone, user_id NULL
    assert_eq!(phone_login(&app, "0988879999", "123456").await.status, 401);
    let rows = events_for(&app, "+84988879999", &started_at).await;
    assert_eq!(rows.len(), 1);
    assert_matches(&rows[0], json!({ "event_type": "login_failed", "failure_reason": "account_not_found", "user_id": null, "method": "password" }));

    // ---- AC 5: 11th login in 5 min -> rate_limited; inactive account -> account_inactive
    for _ in 0..10 {
        assert_eq!(phone_login(&app, "0988870099", "123456").await.status, 401);
    }
    assert_eq!(phone_login(&app, "0988870099", "123456").await.status, 429);
    let rows = events_for(&app, "+84988870099", &started_at).await;
    assert_eq!(rows.iter().filter(|e| e["failure_reason"] == "account_not_found").count(), 10);
    let limited: Vec<&Value> = rows.iter().filter(|e| e["failure_reason"] == "rate_limited").collect();
    assert_eq!(limited.len(), 1);
    assert_matches(limited[0], json!({ "user_id": null, "method": "password" }));
    assert_eq!(phone_login(&app, INACTIVE_PHONE, "000000").await.status, 401);
    let inactive = events_for(&app, INACTIVE_E164, &started_at).await;
    assert_eq!(inactive.len(), 1);
    assert_eq!(inactive[0]["failure_reason"], "account_inactive");
    assert!(inactive[0]["user_id"].is_string());

    // ---- AC 7: with a writer that always fails, login outcomes are unchanged
    let before_ok = phone_login(&app, MEMBER_PHONE, MEMBER_PIN).await;
    let before_bad = phone_login(&app, MEMBER_PHONE, "999999").await;
    app.exec(&format!("DELETE FROM public.auth_rate_limits WHERE key LIKE '%{MEMBER_E164}%'")).await;
    let writes = Arc::new(AtomicUsize::new(0));
    let broken = app.sibling_with_audit_writer(Box::new(FailingWriter(writes.clone()))).await;
    let ok = phone_login(&broken, MEMBER_PHONE, MEMBER_PIN).await;
    assert_eq!(ok.status, 200);
    assert!(ok.cookie("gp_at").is_some_and(|v| !v.is_empty()));
    assert!(ok.cookie("gp_rt").is_some_and(|v| !v.is_empty()));
    assert_eq!(keys(&ok.body), keys(&before_ok.body));
    let bad = phone_login(&broken, MEMBER_PHONE, "999999").await;
    assert_eq!(bad.status, 401);
    let strip = |mut v: Value| {
        v.as_object_mut().expect("object").shift_remove("traceId");
        v
    };
    assert_eq!(strip(bad.body), strip(before_bad.body));
    broken.st.audit.drain().await;
    assert!(writes.load(Ordering::SeqCst) > 0);
    drop(broken);

    app.st.audit.drain().await;
    cleanup(&app, &started_at).await;
    // member sessions minted by this suite's logins
    app.exec(&format!("DELETE FROM public.refresh_tokens WHERE user_id = '{MEMBER_ID}' AND created_at >= '{started_at}'")).await;
}
