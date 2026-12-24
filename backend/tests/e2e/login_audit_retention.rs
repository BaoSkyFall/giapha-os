//! login_events 90-day retention (port of `test/login-audit-retention.e2e-spec.ts`): batch purge
//! inside a transaction guarded by pg_try_advisory_xact_lock. Rows created here carry ip
//! 'retention-e2e'.

use giapha_backend::login_audit::purge_older_than;

use crate::support::{App, pluck};

const MARK: &str = "retention-e2e";

async fn insert(app: &App, days_ago: i32, phone: &str) {
    app.exec(&format!(
        "INSERT INTO public.login_events (event_type, method, failure_reason, phone_number, ip, created_at)
         VALUES ('login_failed', 'password', 'account_not_found', '{phone}', '{MARK}', now() - {days_ago} * interval '1 day')"
    ))
    .await;
}

async fn remaining(app: &App) -> Vec<String> {
    let rows = app.rows(&format!("SELECT phone_number FROM public.login_events WHERE ip = '{MARK}' ORDER BY phone_number")).await;
    pluck(&serde_json::Value::Array(rows), "phone_number")
}

#[tokio::test]
async fn retention() {
    let Some(app) = App::boot().await else { return };
    let clear = format!("DELETE FROM public.login_events WHERE ip = '{MARK}'");
    app.exec(&clear).await;

    // deletes only rows older than 90 days; a sequential re-run works (lock released)
    insert(&app, 91, "old-91").await;
    insert(&app, 89, "young-89").await;
    insert(&app, 0, "now").await;
    assert!(purge_older_than(&app.db, 90).await.expect("purge") >= 1);
    assert_eq!(remaining(&app).await, ["now", "young-89"]);
    // the -89 d row has aged: a second purge must delete it (the xact lock did not leak)
    app.exec(&format!("UPDATE public.login_events SET created_at = now() - interval '92 days' WHERE ip = '{MARK}' AND phone_number = 'young-89'")).await;
    assert!(purge_older_than(&app.db, 90).await.expect("purge") >= 1);
    assert_eq!(remaining(&app).await, ["now"]);

    // a concurrent purge returns early without error while another holds the lock
    insert(&app, 120, "old-120").await;
    let mut holder = app.db.begin().await.expect("begin");
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('login_events_purge'))").execute(&mut *holder).await.expect("lock");
    assert_eq!(purge_older_than(&app.db, 90).await.expect("purge"), 0);
    assert_eq!(remaining(&app).await, ["now", "old-120"]);
    holder.commit().await.expect("commit");
    assert!(purge_older_than(&app.db, 90).await.expect("purge") >= 1);
    assert_eq!(remaining(&app).await, ["now"]);

    app.exec(&clear).await;
}
