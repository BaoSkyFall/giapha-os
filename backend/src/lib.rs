//! GiaPha OS API: Axum port of the former NestJS backend. Same routes (`/v1/**`), same JSON,
//! same PostgreSQL schema.

pub mod ai;
pub mod amlich;
pub mod auth;
pub mod blog;
pub mod chat_history;
pub mod chat_sessions;
pub mod cli;
pub mod config;
pub mod data_requests;
pub mod data_transfer;
pub mod db;
pub mod error;
pub mod events;
pub mod genealogy;
pub mod http;
pub mod json_error;
pub mod login_audit;
pub mod login_history;
pub mod media;
pub mod persons;
pub mod public;
pub mod relationships;
pub mod reload;
pub mod stats;
pub mod structured;
pub mod tokens;
pub mod users;
pub mod util;
pub mod zod;

use std::future::Future;
use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::Request;
use axum::http::{HeaderMap, StatusCode, Version, header};
use axum::routing::{MethodRouter, delete, get, patch, post, put};
use axum::{Router, ServiceExt};
use serde_json::json;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tower::ServiceBuilder;
use tower_http::compression::CompressionLayer;
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::decompression::RequestDecompressionLayer;
use tower_http::normalize_path::NormalizePathLayer;

use crate::config::Config;
use crate::error::{ApiError, ApiResult};
use crate::http::{ADMINS, AppState, EDITORS, Inner, OriginalUri, Policy, Reply, Rq, SIGNED_IN, TrustProxy, h, hr};

/// Prisma-only connection-string parameters are honoured (`connection_limit`, `pool_timeout`,
/// `schema`) or dropped so the same DATABASE_URL keeps working.
pub fn pool_options(database_url: &str) -> Result<(PgPoolOptions, PgConnectOptions), String> {
    let mut url = reqwest::Url::parse(database_url).map_err(|e| format!("DATABASE_URL: {e}"))?;
    let pairs: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    let get = |name: &str| pairs.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    const PRISMA_ONLY: [&str; 7] = ["schema", "connection_limit", "pool_timeout", "connect_timeout", "socket_timeout", "pgbouncer", "statement_cache_size"];
    let kept: Vec<&(String, String)> = pairs.iter().filter(|(k, _)| !PRISMA_ONLY.contains(&k.as_str())).collect();
    if kept.is_empty() {
        url.set_query(None);
    } else {
        url.query_pairs_mut().clear().extend_pairs(kept.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    }
    let mut connect: PgConnectOptions = url.as_str().parse().map_err(|e| format!("DATABASE_URL: {e}"))?;
    if let Some(schema) = get("schema").filter(|s| s != "public") {
        connect = connect.options([("search_path", schema)]);
    }
    // Prisma defaults: num_cpus * 2 + 1 connections, 10 s pool timeout
    let default_limit = std::thread::available_parallelism().map(|n| n.get() as u32 * 2 + 1).unwrap_or(5);
    let limit = get("connection_limit").and_then(|v| v.parse::<u32>().ok()).filter(|n| *n > 0).unwrap_or(default_limit);
    let timeout = get("pool_timeout").and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0).unwrap_or(10);
    Ok((PgPoolOptions::new().max_connections(limit).acquire_timeout(Duration::from_secs(timeout)), connect))
}

/// Builds the shared state. The pool connects lazily, like PrismaClient did.
pub fn build_state(cfg: Config) -> Result<AppState, String> {
    let (pool, connect) = pool_options(&cfg.database_url)?;
    let db = pool.connect_lazy_with(connect);
    let http = reqwest::Client::builder().build().map_err(|e| e.to_string())?;
    let trust = TrustProxy::parse(&cfg.trust_proxy)?;
    let audit = login_audit::LoginAudit::new(Box::new(login_audit::DbWriter(db.clone())));
    let reload = reload::ReloadNotifier::new(&cfg, http.clone());
    Ok(AppState(std::sync::Arc::new(Inner { db, cfg, http, audit, reload, trust })))
}

/// State for unit tests: the required settings plus `extra`; the pool is lazy and never connects.
#[cfg(test)]
pub(crate) fn test_state(extra: &[(&str, &str)]) -> AppState {
    let required = [
        ("DATABASE_URL", "postgresql://u:p@localhost:5432/db"),
        ("JWT_ACCESS_SECRET", "a-secret-that-is-at-least-32-chars-long"),
        ("CHAT_GRANT_SECRET", "another-secret-at-least-32-chars-long!"),
        ("OTP_CODE_SALT", "salt"),
    ];
    let vars = required.iter().chain(extra).map(|(k, v)| (k.to_string(), v.to_string())).collect();
    build_state(Config::from_map(&vars).expect("config")).expect("state")
}

async fn health(_rq: Rq) -> ApiResult {
    Ok(Reply::ok(json!({ "status": "ok" })))
}

async fn health_db(rq: Rq) -> ApiResult {
    match sqlx::query("SELECT 1").execute(&rq.st.db).await {
        Ok(_) => Ok(Reply::ok(json!({ "status": "ok" }))),
        Err(_) => Err(ApiError::body(503, json!({ "status": "error", "error": "database unavailable" }))),
    }
}

fn routes() -> Router<AppState> {
    use Policy::{AiKey, Authed, ChatGrant, Public, Roles};
    Router::new()
        .route("/health", get(h(Public, health)))
        .route("/health/db", get(h(Public, health_db)))
        // ---- auth
        .route("/auth/phone/check", post(h(Public, auth::phone_check)))
        .route("/auth/phone/login", post(h(Public, auth::phone_login)))
        .route("/auth/phone/register", post(h(Public, auth::phone_register)))
        .route("/auth/otp/send", post(h(Public, auth::otp_send)))
        .route("/auth/otp/verify", post(h(Public, auth::otp_verify)))
        .route("/auth/password/change", post(h(Authed, auth::password_change)))
        .route("/auth/password/reset", post(h(Public, auth::password_reset)))
        .route("/auth/profile/complete", post(h(Authed, auth::complete_profile)))
        .route("/auth/refresh", post(h(Public, auth::refresh)))
        .route("/auth/logout", post(h(Public, auth::logout)))
        .route("/auth/me", get(h(Authed, auth::me)))
        // ---- users (admin)
        .route("/users", get(h(Roles(ADMINS), users::list)))
        .route("/users/phone", post(h(Roles(ADMINS), users::create_phone_user)).delete(h(Roles(ADMINS), users::remove)))
        .route("/users/{id}/role", patch(h(Roles(ADMINS), users::set_role)))
        .route("/users/{id}/active", patch(h(Roles(ADMINS), users::set_active)))
        .route("/users/{id}/reset-password", post(h(Roles(ADMINS), users::reset_password)))
        .route("/users/{id}", delete(h(Roles(ADMINS), users::remove)))
        // ---- admin login history
        .route("/admin/login-history/events", get(h(Roles(ADMINS), login_history::events)))
        .route("/admin/login-history/users/{userId}", get(h(Roles(ADMINS), login_history::detail)))
        .route("/admin/login-history/users/{userId}/sessions/{familyId}/revoke", post(h(Roles(ADMINS), login_history::revoke_session)))
        .route("/admin/login-history/users/{userId}/sessions/revoke-all", post(h(Roles(ADMINS), login_history::revoke_all)))
        .route("/admin/login-history/users/{userId}/lock", post(h(Roles(ADMINS), login_history::lock)))
        .route("/admin/login-history/users/{userId}/unlock", post(h(Roles(ADMINS), login_history::unlock)))
        // ---- persons
        .route("/persons", get(h(Roles(SIGNED_IN), persons::list)).post(hr(Roles(EDITORS), persons::create)))
        // Express matched `:id` routes for these literal segments too (they answer 400 there).
        .route(
            "/persons/search",
            get(h(Roles(SIGNED_IN), persons::search)).patch(hr(Roles(EDITORS), persons::update)).delete(hr(Roles(EDITORS), persons::remove)),
        )
        .route(
            "/persons/lookup",
            get(h(Roles(SIGNED_IN), persons::lookup)).patch(hr(Roles(EDITORS), persons::update)).delete(hr(Roles(EDITORS), persons::remove)),
        )
        .route(
            "/persons/bulk",
            patch(hr(Roles(EDITORS), persons::bulk_update)).get(h(Roles(SIGNED_IN), persons::get)).delete(hr(Roles(EDITORS), persons::remove)),
        )
        .route("/persons/{id}", get(h(Roles(SIGNED_IN), persons::get)).patch(hr(Roles(EDITORS), persons::update)).delete(hr(Roles(EDITORS), persons::remove)))
        .route("/persons/{id}/private", get(h(Roles(EDITORS), persons::get_private)).put(hr(Roles(EDITORS), persons::upsert_private)))
        .route("/persons/{id}/sync-family", post(hr(Roles(EDITORS), persons::sync_family)))
        .route("/persons/{id}/children", post(hr(Roles(EDITORS), persons::add_children)))
        .route("/persons/{id}/spouse", post(hr(Roles(EDITORS), persons::add_spouse)))
        .route("/persons/{id}/relationships", get(h(Roles(SIGNED_IN), relationships::for_person)))
        // ---- relationships, genealogy
        .route("/relationships", get(h(Roles(SIGNED_IN), relationships::all)).post(hr(Roles(EDITORS), relationships::create)))
        .route("/relationships/{id}", delete(hr(Roles(EDITORS), relationships::remove)))
        .route("/genealogy/graph", get(h(Roles(SIGNED_IN), genealogy::graph)))
        // ---- events, public, stats
        .route("/events", get(h(Roles(SIGNED_IN), events::list)).post(h(Roles(EDITORS), events::create)))
        .route("/events/{id}", patch(h(Roles(EDITORS), events::update)).delete(h(Roles(EDITORS), events::remove)))
        .route("/public/landing", get(h(Public, public::landing)))
        .route("/public/events", get(h(Public, public::events)))
        .route("/stats/family", get(h(Roles(SIGNED_IN), stats::family)))
        .route("/stats/blog", get(h(Roles(EDITORS), stats::blog)))
        // ---- blog (literal segments also answer the `:id` methods, as Express matched them)
        .route("/blog", get(h(Public, blog::list)).post(hr(Roles(EDITORS), blog::create)))
        .route("/blog/categories", blog_id_methods(get(h(Public, blog::categories))))
        .route("/blog/tags", blog_id_methods(get(h(Public, blog::tags)).post(hr(Roles(EDITORS), blog::create_tag))))
        .route("/blog/related", blog_id_methods(get(h(Public, blog::related))))
        .route("/blog/admin", blog_id_methods(get(h(Roles(EDITORS), blog::admin_list))))
        .route("/blog/slug/{slug}", get(h(Public, blog::by_slug)).post(blog_views_of_literal))
        .route("/blog/admin/{id}", get(h(Roles(EDITORS), blog::admin_get)).post(blog_views_of_literal))
        .route("/blog/{id}/views", post(h(Public, blog::views)))
        .route("/blog/{id}", blog_id_methods(MethodRouter::new()))
        // ---- additional data requests
        .route("/data-requests", post(h(Roles(SIGNED_IN), data_requests::submit)).get(h(Roles(SIGNED_IN), data_requests::list)))
        .route("/data-requests/sms-test", post(h(Roles(ADMINS), data_requests::sms_test)).get(h(Roles(SIGNED_IN), data_requests::get_one)))
        .route("/data-requests/{id}", get(h(Roles(SIGNED_IN), data_requests::get_one)))
        .route("/data-requests/{id}/approve", post(hr(Roles(EDITORS), data_requests::approve)))
        .route("/data-requests/{id}/reject", post(h(Roles(EDITORS), data_requests::reject)))
        // ---- data transfer (admin)
        .route("/data-transfer/export", get(h(Roles(ADMINS), data_transfer::export)))
        .route("/data-transfer/import", post(hr(Roles(ADMINS), data_transfer::import)))
        // ---- chat sessions (owner), internal grant-authorised writes, admin chat history
        .route("/chat-sessions", get(h(Roles(SIGNED_IN), chat_sessions::list)).post(h(Roles(SIGNED_IN), chat_sessions::upsert)))
        .route(
            "/chat-sessions/grant",
            post(h(Roles(SIGNED_IN), chat_sessions::grant))
                .get(h(Roles(SIGNED_IN), chat_sessions::get))
                .patch(h(Roles(SIGNED_IN), chat_sessions::patch))
                .delete(h(Roles(SIGNED_IN), chat_sessions::remove)),
        )
        .route(
            "/chat-sessions/{id}",
            get(h(Roles(SIGNED_IN), chat_sessions::get)).patch(h(Roles(SIGNED_IN), chat_sessions::patch)).delete(h(Roles(SIGNED_IN), chat_sessions::remove)),
        )
        .route("/internal/chat-sessions", post(h(ChatGrant, chat_sessions::internal_upsert)))
        .route("/internal/chat-sessions/append", post(h(ChatGrant, chat_sessions::internal_append)))
        .route("/admin/chat-history/members", get(h(Roles(ADMINS), chat_history::members)))
        .route("/admin/chat-history/members/{userId}/sessions", get(h(Roles(ADMINS), chat_history::member_sessions)))
        .route("/admin/chat-history/sessions/{id}", get(h(Roles(ADMINS), chat_history::session)).delete(h(Roles(ADMINS), chat_history::remove)))
        .route("/admin/chat-history/stats", get(h(Roles(ADMINS), chat_history::stats)))
        // ---- AI service (X-AI-Service-Key)
        .route("/ai/graph-snapshot", get(h(AiKey, ai::graph_snapshot)))
        .route("/ai/vector-search", post(h(AiKey, ai::vector_search)))
        .route("/ai/documents/index", get(h(AiKey, ai::documents_index)))
        .route("/ai/documents", put(h(AiKey, ai::replace_documents)).patch(h(AiKey, ai::patch_documents)))
        // ---- media
        .route("/media/upload", post(h(Roles(EDITORS), media::upload_image)))
        .route("/persons/{id}/avatar", put(hr(Roles(EDITORS), media::set_avatar)).delete(hr(Roles(EDITORS), media::remove_avatar)))
}

/// Express matched `POST /blog/slug/views` and `POST /blog/admin/views` with `:id/views` (the id
/// is then never a UUID: 400). No other POST exists below `/blog/slug` and `/blog/admin`.
async fn blog_views_of_literal(
    st: axum::extract::State<AppState>,
    params: axum::extract::RawPathParams,
    req: axum::extract::Request,
) -> axum::response::Response {
    if req.uri().path().ends_with("/views") { h(Policy::Public, blog::views)(st, params, req).await } else { http::not_found(req).await }
}

fn blog_id_methods(route: MethodRouter<AppState>) -> MethodRouter<AppState> {
    route.put(hr(Policy::Roles(EDITORS), blog::update)).delete(hr(Policy::Roles(EDITORS), blog::remove))
}

/// Compress like the `compression` middleware: compressible types of at least 1 kB.
fn compress_when() -> impl Predicate {
    SizeAbove::new(1023).and(|_: StatusCode, _: Version, headers: &HeaderMap, _: &axum::http::Extensions| {
        headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(http::compressible)
    })
}

pub fn router(st: AppState) -> Router {
    let api = Router::new()
        .nest("/v1", routes())
        .fallback(http::not_found)
        .method_not_allowed_fallback(http::not_found)
        .layer(axum::middleware::from_fn_with_state(st.clone(), http::body_middleware))
        .layer(RequestDecompressionLayer::new())
        .layer(axum::middleware::from_fn(http::mark_body))
        .layer(CompressionLayer::new().compress_when(compress_when()))
        .with_state(st);
    // outside the method routers, which append `Allow` after their own layers ran
    Router::new().fallback_service(api).layer(axum::middleware::from_fn(http::strip_allow))
}

/// Serves until `shutdown` resolves, then drains the login-audit queue.
pub async fn serve(listener: tokio::net::TcpListener, st: AppState, shutdown: impl Future<Output = ()> + Send + 'static) -> std::io::Result<()> {
    let flusher = st.audit.start();
    let retention = login_audit::start_retention(st.db.clone());
    st.reload.bootstrap();
    // Express matched routes with or without a trailing slash; 404 messages show the original target.
    let app = ServiceBuilder::new()
        .map_request(|mut req: Request| {
            let original = OriginalUri(req.uri().clone());
            req.extensions_mut().insert(original);
            req
        })
        .layer(NormalizePathLayer::trim_trailing_slash())
        .service(router(st.clone()));
    let result = axum::serve(listener, ServiceExt::<Request>::into_make_service_with_connect_info::<SocketAddr>(app)).with_graceful_shutdown(shutdown).await;
    flusher.abort();
    retention.abort();
    st.audit.shutdown().await;
    result
}
