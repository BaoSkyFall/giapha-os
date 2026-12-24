//! Login audit (admin login history). Login events are fail-open: `success`/`failure` only push
//! onto a bounded in-memory queue (cap 500, drop oldest) that a single background writer flushes
//! every second, or right away once 50 rows are queued, in batches of 100. A failed batch is
//! dropped and counted (no retry); lost events are persisted as one `audit_dropped` row on the next
//! successful flush. Admin actions are fail-closed: `admin_action` writes inside the caller's
//! transaction.
//! Retention: rows older than 90 days are purged by an in-process daily timer (first run 60 s
//! after boot), 5k rows per transaction under `pg_try_advisory_xact_lock`.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Postgres, QueryBuilder, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::tokens::js_slice;
use crate::util::now_ms;

pub const MAX_QUEUE: usize = 500;
pub const FLUSH_AT: usize = 50;
pub const BATCH_SIZE: usize = 100;
const FLUSH_INTERVAL: Duration = Duration::from_secs(1);
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);
const UA_MAX: usize = 512;

pub const RETENTION_DAYS: i32 = 90;
pub const PURGE_BATCH: i64 = 5000;
const FIRST_PURGE_AFTER: Duration = Duration::from_secs(60);
const PURGE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Debug, Default)]
pub struct LoginEvent {
    pub event_type: &'static str,
    pub user_id: Option<Uuid>,
    pub phone_number: Option<String>,
    pub method: Option<&'static str>,
    pub failure_reason: Option<&'static str>,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    pub family_id: Option<Uuid>,
    pub dropped_count: Option<i32>,
    pub created_at: DateTime<Utc>,
}

type WriteFuture<'a> = Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

/// Batch writer behind the queue (tests swap in failing writers). The error is a short code.
pub trait EventWriter: Send + Sync + 'static {
    fn write<'a>(&'a self, rows: &'a [LoginEvent]) -> WriteFuture<'a>;
}

pub struct DbWriter(pub PgPool);

impl EventWriter for DbWriter {
    fn write<'a>(&'a self, rows: &'a [LoginEvent]) -> WriteFuture<'a> {
        Box::pin(async move {
            let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(
                "INSERT INTO public.login_events (event_type, user_id, phone_number, method, failure_reason, ip, user_agent, family_id, dropped_count, created_at) ",
            );
            qb.push_values(rows, |mut b, r| {
                b.push_bind(r.event_type)
                    .push_bind(r.user_id)
                    .push_bind(r.phone_number.as_deref())
                    .push_bind(r.method)
                    .push_bind(r.failure_reason)
                    .push_bind(r.ip.as_deref())
                    .push_bind(r.user_agent.as_deref())
                    .push_bind(r.family_id)
                    .push_bind(r.dropped_count)
                    .push_bind(r.created_at);
            });
            qb.build().execute(&self.0).await.map(|_| ()).map_err(|e| crate::error::sqlstate(&e).unwrap_or_else(|| "db_error".into()))
        })
    }
}

#[derive(Default)]
struct Queue {
    rows: VecDeque<LoginEvent>,
    dropped: usize,
}

struct Shared {
    queue: Mutex<Queue>,
    writer: Box<dyn EventWriter>,
    /// single writer: one batch in flight at a time
    writing: tokio::sync::Mutex<()>,
    wake: Notify,
}

#[derive(Clone)]
pub struct LoginAudit(Arc<Shared>);

/// Request metadata recorded with a login event.
pub struct AuditCtx<'a> {
    pub ip: &'a str,
    pub user_agent: Option<&'a str>,
}

impl LoginAudit {
    pub fn new(writer: Box<dyn EventWriter>) -> LoginAudit {
        LoginAudit(Arc::new(Shared { queue: Mutex::default(), writer, writing: tokio::sync::Mutex::new(()), wake: Notify::new() }))
    }

    /// Starts the background flusher (every second, or as soon as [`FLUSH_AT`] rows are queued).
    pub fn start(&self) -> tokio::task::JoinHandle<()> {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(FLUSH_INTERVAL) => {}
                    _ = this.0.wake.notified() => {}
                }
                while this.flush().await && this.queued() >= FLUSH_AT {}
            }
        })
    }

    pub fn success(&self, user_id: Uuid, method: &'static str, family_id: Uuid, phone: Option<String>, ctx: &AuditCtx) {
        self.enqueue(LoginEvent {
            event_type: "login_success",
            user_id: Some(user_id),
            phone_number: phone,
            method: Some(method),
            family_id: Some(family_id),
            ip: Some(ctx.ip.to_string()),
            user_agent: ctx.user_agent.map(|ua| js_slice(ua, UA_MAX)),
            ..Default::default()
        });
    }

    pub fn failure(&self, method: &'static str, reason: &'static str, phone: &str, user_id: Option<Uuid>, ctx: &AuditCtx) {
        self.enqueue(LoginEvent {
            event_type: "login_failed",
            user_id,
            phone_number: Some(phone.to_string()),
            method: Some(method),
            failure_reason: Some(reason),
            ip: Some(ctx.ip.to_string()),
            user_agent: ctx.user_agent.map(|ua| js_slice(ua, UA_MAX)),
            ..Default::default()
        });
    }

    fn enqueue(&self, mut row: LoginEvent) {
        row.created_at = now_ms();
        let mut q = self.0.queue.lock().unwrap_or_else(|e| e.into_inner());
        if q.rows.len() >= MAX_QUEUE {
            q.rows.pop_front();
            q.dropped += 1;
        }
        q.rows.push_back(row);
        if q.rows.len() >= FLUSH_AT {
            self.0.wake.notify_one();
        }
    }

    fn queued(&self) -> usize {
        self.0.queue.lock().unwrap_or_else(|e| e.into_inner()).rows.len()
    }

    fn pending(&self) -> (usize, usize) {
        let q = self.0.queue.lock().unwrap_or_else(|e| e.into_inner());
        (q.rows.len(), q.dropped)
    }

    /// Writes one batch; `true` when nothing was pending or the batch was stored.
    async fn flush(&self) -> bool {
        let _writing = self.0.writing.lock().await;
        let (batch, dropped_snapshot) = {
            let mut q = self.0.queue.lock().unwrap_or_else(|e| e.into_inner());
            if q.rows.is_empty() && q.dropped == 0 {
                return true;
            }
            let n = q.rows.len().min(BATCH_SIZE);
            (q.rows.drain(..n).collect::<Vec<_>>(), q.dropped)
        };
        let mut rows = batch.clone();
        if dropped_snapshot > 0 {
            rows.push(LoginEvent {
                event_type: "audit_dropped",
                dropped_count: Some(i32::try_from(dropped_snapshot).unwrap_or(i32::MAX)),
                created_at: now_ms(),
                ..Default::default()
            });
        }
        let result = self.0.writer.write(&rows).await;
        let mut q = self.0.queue.lock().unwrap_or_else(|e| e.into_inner());
        match result {
            Err(code) => {
                q.dropped += batch.len();
                let masked = batch.iter().find_map(|r| r.phone_number.as_deref().filter(|p| !p.is_empty())).map(crate::auth::mask_phone_number);
                tracing::warn!(target: "login-audit", "{}", json!({ "event": "login_audit.write_failed", "rows": batch.len(), "code": code, "maskedPhone": masked }));
                false
            }
            Ok(()) => {
                if dropped_snapshot > 0 {
                    q.dropped -= dropped_snapshot;
                    tracing::warn!(target: "login-audit", "{}", json!({ "event": "login_audit.dropped", "count": dropped_snapshot }));
                }
                true
            }
        }
    }

    /// Flushes until the queue is empty (tests, shutdown). Stops when a failing writer empties the queue.
    pub async fn drain(&self) {
        loop {
            if self.pending() == (0, 0) {
                return;
            }
            let ok = self.flush().await;
            if !ok && self.queued() == 0 {
                return;
            }
        }
    }

    /// Shutdown: drain for at most three seconds.
    pub async fn shutdown(&self) {
        let _ = tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, self.drain()).await;
    }
}

/// Admin action row, written inside the caller's transaction (never buffered).
pub async fn admin_action(
    conn: &mut PgConnection,
    event_type: &'static str,
    target: Uuid,
    target_phone: Option<String>,
    actor: Uuid,
    family_id: Option<Uuid>,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO public.login_events (event_type, user_id, phone_number, actor_id, family_id) VALUES ($1, $2, $3, $4, $5)")
        .bind(event_type)
        .bind(target)
        .bind(target_phone)
        .bind(actor)
        .bind(family_id)
        .execute(conn)
        .await?;
    tracing::info!(target: "login-audit", "{}", json!({ "event": "login_audit.admin_action", "type": event_type, "actorId": actor.to_string(), "targetId": target.to_string() }));
    Ok(())
}

/// Deletes rows older than `days`; returns the number deleted. Stops when another purger holds the lock.
pub async fn purge_older_than(db: &PgPool, days: i32) -> Result<u64, sqlx::Error> {
    let started = std::time::Instant::now();
    let mut deleted = 0u64;
    loop {
        let mut tx = db.begin().await?;
        let locked: bool =
            sqlx::query("SELECT pg_try_advisory_xact_lock(hashtext('login_events_purge')) AS locked").fetch_one(&mut *tx).await?.try_get("locked")?;
        if !locked {
            break;
        }
        let n = sqlx::query(
            "DELETE FROM public.login_events WHERE id IN (
               SELECT id FROM public.login_events
                WHERE created_at < now() - $1::int * interval '1 day'
                LIMIT $2)",
        )
        .bind(days)
        .bind(PURGE_BATCH)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        deleted += n;
        if n < PURGE_BATCH as u64 {
            break;
        }
    }
    tracing::info!(target: "login-audit", "{}", json!({ "event": "login_events.purge", "deleted": deleted, "durationMs": started.elapsed().as_millis() as u64 }));
    Ok(deleted)
}

/// Daily retention timer (first run 60 s after boot).
pub fn start_retention(db: PgPool) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_PURGE_AFTER).await;
        loop {
            if let Err(e) = purge_older_than(&db, RETENTION_DAYS).await {
                tracing::warn!(target: "login-audit", "{}", json!({ "event": "login_events.purge_failed", "error": e.to_string() }));
            }
            tokio::time::sleep(PURGE_EVERY).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Records every stored batch; fails while `fail` is set.
    #[derive(Clone, Default)]
    struct Recorder {
        batches: Arc<Mutex<Vec<Vec<LoginEvent>>>>,
        fail: Arc<AtomicBool>,
    }

    impl EventWriter for Recorder {
        fn write<'a>(&'a self, rows: &'a [LoginEvent]) -> WriteFuture<'a> {
            Box::pin(async move {
                if self.fail.load(Ordering::SeqCst) {
                    return Err("P1001".to_string());
                }
                self.batches.lock().unwrap().push(rows.to_vec());
                Ok(())
            })
        }
    }

    fn ctx() -> AuditCtx<'static> {
        AuditCtx { ip: "203.0.113.5", user_agent: Some("jest") }
    }

    fn fill(audit: &LoginAudit, n: usize) {
        for _ in 0..n {
            audit.failure("password", "wrong_password", "+84900000001", None, &ctx());
        }
    }

    #[tokio::test]
    async fn success_and_failure_rows_carry_the_request_metadata() {
        let rec = Recorder::default();
        let audit = LoginAudit::new(Box::new(rec.clone()));
        let (user, family) = (Uuid::new_v4(), Uuid::new_v4());
        audit.success(user, "password", family, Some("+84900000001".into()), &ctx());
        audit.failure("otp", "otp_invalid", "+84900000002", None, &AuditCtx { ip: "198.51.100.1", user_agent: None });
        audit.drain().await;
        let batches = rec.batches.lock().unwrap();
        assert_eq!(batches.len(), 1);
        let (ok, failed) = (&batches[0][0], &batches[0][1]);
        assert_eq!((ok.event_type, ok.user_id, ok.family_id, ok.method), ("login_success", Some(user), Some(family), Some("password")));
        assert_eq!((ok.ip.as_deref(), ok.user_agent.as_deref()), (Some("203.0.113.5"), Some("jest")));
        assert_eq!((failed.event_type, failed.failure_reason, failed.user_id), ("login_failed", Some("otp_invalid"), None));
        assert_eq!(failed.user_agent, None);
    }

    #[tokio::test]
    async fn user_agent_is_capped_at_512_chars() {
        let rec = Recorder::default();
        let audit = LoginAudit::new(Box::new(rec.clone()));
        let long = "a".repeat(600);
        audit.failure("password", "wrong_password", "+84900000001", None, &AuditCtx { ip: "1.1.1.1", user_agent: Some(&long) });
        audit.drain().await;
        assert_eq!(rec.batches.lock().unwrap()[0][0].user_agent.as_ref().map(String::len), Some(512));
    }

    #[tokio::test]
    async fn flushes_in_batches_of_100() {
        let rec = Recorder::default();
        let audit = LoginAudit::new(Box::new(rec.clone()));
        fill(&audit, 250);
        audit.drain().await;
        let sizes: Vec<usize> = rec.batches.lock().unwrap().iter().map(Vec::len).collect();
        assert_eq!(sizes, vec![100, 100, 50]);
    }

    #[tokio::test]
    async fn queue_is_bounded_and_overflow_is_reported_as_audit_dropped() {
        let rec = Recorder::default();
        let audit = LoginAudit::new(Box::new(rec.clone()));
        fill(&audit, MAX_QUEUE + 7);
        assert_eq!(audit.pending(), (MAX_QUEUE, 7));
        audit.drain().await;
        let batches = rec.batches.lock().unwrap();
        let stored: usize = batches.iter().flatten().filter(|r| r.event_type == "login_failed").count();
        assert_eq!(stored, MAX_QUEUE);
        let dropped: Vec<i32> = batches.iter().flatten().filter(|r| r.event_type == "audit_dropped").filter_map(|r| r.dropped_count).collect();
        assert_eq!(dropped, vec![7]);
    }

    #[tokio::test]
    async fn failed_batch_is_dropped_counted_and_reported_after_recovery() {
        let rec = Recorder::default();
        let audit = LoginAudit::new(Box::new(rec.clone()));
        rec.fail.store(true, Ordering::SeqCst);
        fill(&audit, 3);
        audit.drain().await; // a failing writer never blocks or throws
        assert_eq!(audit.pending(), (0, 3));
        assert!(rec.batches.lock().unwrap().is_empty());

        rec.fail.store(false, Ordering::SeqCst);
        fill(&audit, 1);
        audit.drain().await;
        assert_eq!(audit.pending(), (0, 0));
        let batches = rec.batches.lock().unwrap();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].len(), 2);
        assert_eq!((batches[0][1].event_type, batches[0][1].dropped_count), ("audit_dropped", Some(3)));
    }

    #[tokio::test]
    async fn background_flusher_writes_without_an_explicit_drain() {
        let rec = Recorder::default();
        let audit = LoginAudit::new(Box::new(rec.clone()));
        let task = audit.start();
        fill(&audit, FLUSH_AT); // reaching FLUSH_AT wakes the writer right away
        tokio::time::timeout(Duration::from_secs(2), async {
            while rec.batches.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("flushed in the background");
        task.abort();
        assert_eq!(rec.batches.lock().unwrap()[0].len(), FLUSH_AT);
    }
}
