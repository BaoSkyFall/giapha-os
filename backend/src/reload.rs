//! Debounced, fire-and-forget `POST {AI_SERVICE_URL}/admin/reload`.
//! `notify()` (re)starts a debounce of AI_RELOAD_DEBOUNCE_MS; a burst never delays the push beyond
//! AI_RELOAD_MAX_WAIT_MS after its first notify. Failures are logged as `ai.reload.failed` and
//! never surface to the caller.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::task::JoinHandle;

const RELOAD_TIMEOUT: Duration = Duration::from_secs(10);
const BOOTSTRAP_ATTEMPTS: u32 = 5;
const BOOTSTRAP_BASE_DELAY: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Pending {
    timer: Option<JoinHandle<()>>,
    first_pending_at: Option<Instant>,
}

struct Shared {
    http: reqwest::Client,
    url: String,
    admin_key: Option<String>,
    enabled: bool,
    debounce: Duration,
    max_wait: Duration,
    pending: Mutex<Pending>,
}

#[derive(Clone)]
pub struct ReloadNotifier(Arc<Shared>);

impl ReloadNotifier {
    pub fn new(cfg: &crate::config::Config, http: reqwest::Client) -> ReloadNotifier {
        let admin_key = cfg.ai_admin_api_key.clone().filter(|k| !k.is_empty());
        ReloadNotifier(Arc::new(Shared {
            http,
            url: format!("{}/admin/reload", cfg.ai_service_url.trim_end_matches('/')),
            enabled: cfg.ai_reload_enabled && admin_key.is_some(),
            admin_key,
            debounce: Duration::from_millis(cfg.ai_reload_debounce_ms),
            max_wait: Duration::from_millis(cfg.ai_reload_max_wait_ms),
            pending: Mutex::default(),
        }))
    }

    pub fn notify(&self) {
        if !self.0.enabled {
            return;
        }
        let now = Instant::now();
        let mut p = self.0.pending.lock().unwrap_or_else(|e| e.into_inner());
        let first = *p.first_pending_at.get_or_insert(now);
        let delay = self.0.debounce.min((first + self.0.max_wait).saturating_duration_since(now));
        if let Some(timer) = p.timer.take() {
            timer.abort();
        }
        let this = self.clone();
        p.timer = Some(tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            {
                let mut p = this.0.pending.lock().unwrap_or_else(|e| e.into_inner());
                p.timer = None;
                p.first_pending_at = None;
            }
            // detached so a later notify() cannot abort a push that is already in flight
            tokio::spawn(async move { this.push("debounced").await });
        }));
    }

    /// One POST /admin/reload; `true` on 2xx. Never fails.
    async fn push(&self, trigger: &str) -> bool {
        let sent = self.0.http.post(&self.0.url).header("X-Admin-Key", self.0.admin_key.as_deref().unwrap_or("")).timeout(RELOAD_TIMEOUT).send().await;
        match sent {
            Ok(res) if res.status().is_success() => return true,
            Ok(res) => tracing::warn!(target: "ReloadNotifier", "ai.reload.failed trigger={trigger} status={}", res.status().as_u16()),
            Err(e) => tracing::warn!(target: "ReloadNotifier", "ai.reload.failed trigger={trigger} error={e}"),
        }
        false
    }

    /// One push at startup, retried with exponential backoff; does not block startup.
    pub fn bootstrap(&self) {
        if !self.0.enabled {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            for n in 0..BOOTSTRAP_ATTEMPTS {
                if this.push("bootstrap").await {
                    return;
                }
                if n + 1 < BOOTSTRAP_ATTEMPTS {
                    tokio::time::sleep(BOOTSTRAP_BASE_DELAY * 2u32.pow(n)).await;
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use axum::http::{HeaderMap, StatusCode};

    use super::*;

    const KEY: &str = "admin-key-for-tests";

    /// A fake AI service: answers `POST /admin/reload` with the queued statuses (then 200) and
    /// records the X-Admin-Key of every call.
    #[derive(Clone, Default)]
    struct Fake {
        calls: Arc<Mutex<Vec<String>>>,
        statuses: Arc<Mutex<VecDeque<u16>>>,
    }

    impl Fake {
        fn calls(&self) -> usize {
            self.calls.lock().unwrap().len()
        }
    }

    async fn fake(statuses: &[u16]) -> (Fake, String) {
        let fake = Fake { statuses: Arc::new(Mutex::new(statuses.iter().copied().collect())), ..Fake::default() };
        let recorder = fake.clone();
        let app = axum::Router::new().route(
            "/admin/reload",
            axum::routing::post(move |headers: HeaderMap| {
                let fake = recorder.clone();
                async move {
                    let key = headers.get("x-admin-key").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
                    fake.calls.lock().unwrap().push(key);
                    StatusCode::from_u16(fake.statuses.lock().unwrap().pop_front().unwrap_or(200)).unwrap()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (fake, url)
    }

    fn notifier(url: &str, extra: &[(&str, &str)]) -> ReloadNotifier {
        let mut vars = vec![("AI_SERVICE_URL", url), ("AI_ADMIN_API_KEY", KEY), ("AI_RELOAD_DEBOUNCE_MS", "300"), ("AI_RELOAD_MAX_WAIT_MS", "1200")];
        vars.extend_from_slice(extra);
        crate::test_state(&vars).reload.clone()
    }

    async fn wait(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    #[tokio::test]
    async fn debounces_a_burst_into_one_post_with_the_admin_key() {
        let (fake, url) = fake(&[]).await;
        let n = notifier(&url, &[]);
        for _ in 0..3 {
            n.notify();
            wait(100).await;
        }
        // 300 ms after the last notify have not passed yet
        wait(100).await;
        assert_eq!(fake.calls(), 0);
        wait(400).await;
        assert_eq!(*fake.calls.lock().unwrap(), [KEY]);
    }

    #[tokio::test]
    async fn fires_at_max_wait_during_a_continuous_stream_of_notifies() {
        let (fake, url) = fake(&[]).await;
        let n = notifier(&url, &[]);
        for _ in 0..7 {
            n.notify();
            wait(200).await;
        }
        // 1.4 s since the first notify: max wait (1.2 s) reached despite a notify every 200 ms;
        // the 7th notify opened a fresh window that has not elapsed yet
        assert_eq!(fake.calls(), 1);
        wait(400).await;
        assert_eq!(fake.calls(), 2);
    }

    #[tokio::test]
    async fn failures_never_surface() {
        let (fake, url) = fake(&[401]).await;
        assert!(!notifier(&url, &[]).push("manual").await);
        assert_eq!(fake.calls(), 1);
        // nothing listens here
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        assert!(!notifier(&dead, &[]).push("manual").await);
    }

    #[tokio::test]
    async fn does_nothing_when_disabled_or_without_an_admin_key() {
        let (fake, url) = fake(&[]).await;
        for extra in [("AI_RELOAD_ENABLED", "false"), ("AI_ADMIN_API_KEY", "")] {
            let n = notifier(&url, &[extra, ("AI_RELOAD_DEBOUNCE_MS", "0")]);
            n.notify();
            n.bootstrap();
        }
        wait(300).await;
        assert_eq!(fake.calls(), 0);
    }

    #[tokio::test]
    async fn bootstrap_retries_with_backoff_until_success() {
        let (fake, url) = fake(&[503]).await;
        notifier(&url, &[]).bootstrap();
        wait(300).await;
        assert_eq!(fake.calls(), 1);
        wait(BOOTSTRAP_BASE_DELAY.as_millis() as u64 - 600).await;
        assert_eq!(fake.calls(), 1);
        wait(600).await;
        assert_eq!(fake.calls(), 2);
        // succeeded: no further attempt
        wait(500).await;
        assert_eq!(fake.calls(), 2);
    }
}
