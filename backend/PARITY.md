# NestJS → Rust (Axum) parity checklist

Inventory of everything the NestJS backend did, taken from its code, and the state of each item in
the Rust backend. `[x]` means ported **and** verified by the method named in the row.

## How parity was verified

| Method | What it does | Result |
|---|---|---|
| A/B responses | Both backends started on the same disposable PostgreSQL database with the same env; each request sent to both; status, headers that matter (`content-type`, `set-cookie` shape, `location`, `content-disposition`, `retry-after`) and body compared, volatile values (ids, timestamps, tokens) normalised. Each route is hit anonymous, with a wrong role, with an allowed role, and with invalid input. | 913/913 identical |
| Express alias paths | Literal paths that Express matched with a `:id` route of the same controller. | 63/63 identical |
| Routing fuzz | 4,526 generated paths × 5 methods, anonymous (trailing slashes, unknown paths, wrong methods, odd segments). | 22,630/22,630 identical |
| Cross-backend sessions | Log in on one backend, use / refresh / log out the session and chat grants on the other, both directions. | 14/14 ok |
| `cargo test` | 97 unit tests + 42 end-to-end tests (real server on an ephemeral port, real PostgreSQL). All NestJS unit and e2e specs are ported, see "Tests". | pass |
| Frontend | `tsc`, vitest, `next build`; Playwright `e2e/0*` against the Rust backend and against NestJS on an identical fresh database. | same results on both |

Not executed: the three tests that need a copy of the production database (search snapshot, HNSW
vector parity, real password hashes). They are ported and skip themselves with
`SKIP_PROD_DB_TESTS=1`; no production data was touched during this work.

## Cross-cutting behaviour

| Done | NestJS | Rust | Verified by |
|---|---|---|---|
| [x] | Global prefix `/v1`, Express routing (case, trailing slash, 404 body `Cannot GET /x`) | `lib.rs` router, `http::not_found` | A/B, fuzz. Known difference: Express routes case-insensitively, Axum does not |
| [x] | `JwtAuthGuard` (global): Bearer access token, HS256 with `JWT_ACCESS_SECRET`, expiry, user re-read from DB, `@Public()` | `Policy::{Public,Authed,Roles}` in `http.rs`, `tokens.rs` | A/B (401 cases on every route), `tests/e2e/authz.rs`, cross-backend sessions |
| [x] | `RolesGuard` (global) with `@Roles()` | `Policy::Roles(..)` | authz matrix test: 71 routes × 4 principals; A/B wrong-role cases |
| [x] | `AiServiceKeyGuard` (service key header, constant-time compare) | `Policy::AiKey` | `tests/e2e/ai.rs`, A/B |
| [x] | `ChatGrantGuard` (HS256 grant with `CHAT_GRANT_SECRET`, session binding) | `Policy::ChatGrant` | `tests/e2e/chat_sessions.rs`, cross-backend grants |
| [x] | `AiReloadInterceptor` (global): notify the AI service after successful writes | `hr(..)` routes + `reload.rs` (debounce, max wait, bootstrap backoff 2 s × 5) | `tests/e2e/reload_coverage.rs` (every write route), `reload.rs` unit tests |
| [x] | Zod validation pipes, error body `{statusCode, message, error}` / issue lists | `zod.rs` (same messages and issue order) | A/B invalid-input cases, `zod.rs` unit tests |
| [x] | Exception filter: error body shapes, 500 body without details | `error.rs` | A/B |
| [x] | Body parsers and limits: JSON/urlencoded 100 kb default; 50 mb for `/v1/data-transfer/import`; 5 mb for `/v1/internal/chat-sessions` and `/v1/chat-sessions`; `AI_DOCUMENTS_BODY_LIMIT` for AI documents; 413 body | `http.rs` body reading | A/B 413 cases, `json_error.rs` unit tests (same parse-error texts as `body-parser`) |
| [x] | Upload (multer): single `file`, 10 MB limit (parser limit 11 MB), `image/*` only | `media.rs` | `tests/e2e/media.rs`, A/B |
| [x] | Rate limiting through `auth_consume_rate_limit` (same keys, limits and windows; 429 body and `retryAfterSeconds`) | `auth.rs`, `users.rs` | A/B 429 cases, `tests/e2e/auth.rs` |
| [x] | Client IP: `X-Forwarded-For` trusted only with a valid `EDGE_SHARED_SECRET` header | `http::client_ip` | `http.rs` unit tests (ported `request-ip.spec.ts`) |
| [x] | Refresh cookie: name, `HttpOnly`, `SameSite`, `Secure` per `COOKIE_SECURE`, path, max-age; rotation, reuse detection, family revoke | `auth.rs`, `tokens.rs` | A/B `set-cookie`, `tests/e2e/auth.rs`, `login_history.rs`, cross-backend sessions |
| [x] | Password hashing: bcrypt, `$2a$`/`$2b$` hashes accepted, same cost | `users.rs` | `users.rs` unit tests, `tests/e2e/passwords.rs` |
| [x] | OTP: 6 digits, stored as SHA-256 of phone, code and `OTP_CODE_SALT`, 5 min expiry, 5 attempts, 30 s resend cooldown, 5/hour and 10/day, stub mode | `auth.rs` | `auth.rs` unit test on `test/fixtures/auth/otp-vectors.json`, A/B |
| [x] | CORS, helmet, CSRF: **none in NestJS** | none | fuzz (`OPTIONS` answers 404 on both) |
| [x] | Graceful shutdown: drain the login-audit queue (3 s) | `lib.rs::serve` | `tests/e2e/login_audit.rs` |
| [x] | Response header `X-Powered-By: Express` | not sent | known difference |

## Non-HTTP behaviour

NestJS has no websocket, SSE, message queue, cron library or e-mail. What it does have:

| Done | NestJS | Rust | Verified by |
|---|---|---|---|
| [x] | Login audit writer: in-memory queue (max 500), flush every 1 s or at 50 events, batches of 100 | `login_audit.rs` | unit tests (ported `login-audit.service.spec.ts`), `tests/e2e/login_audit.rs` |
| [x] | Login audit retention: 90 days, batches of 5,000, first run 60 s after boot, then every 24 h | `login_audit.rs` | `tests/e2e/login_audit_retention.rs` |
| [x] | AI reload notifier (debounced outbound HTTP to the AI service, bootstrap retry) | `reload.rs` | unit tests with a fake AI server (ported `reload-notifier.service.spec.ts`) |
| [x] | Outbound calls: OTP SMS gateway, approval SMS (`APPROVAL_SMS_*`), Telegram (`TELEGRAM_*`), Cloudinary (`CLOUDINARY_URL`) | `auth.rs`, `data_requests.rs`, `media.rs` | request building covered by tests; the live services were not called |
| [x] | File download: CSV / ZIP export, file upload | `data_transfer.rs`, `media.rs` | `tests/e2e/data_transfer.rs` (export → import round trip), A/B |
| [x] | Seeds: `seed-test`, `seed-e2e-users`, `seed-e2e-persons` | `giapha-backend seed-test \| seed-e2e \| seed-e2e-persons` (same fixture files in `test/fixtures/db`) | `cli.rs` unit tests, CI seed step, Playwright run |
| [x] | Ops scripts: `check-phone-readiness`, `apply-phone-mapping`, `migrate-default-password` | `giapha-backend ops <name>` | `tests/e2e/passwords.rs` |
| [x] | Lunar calendar (`amlich`) used by events | `amlich.rs` | golden-value unit tests |

## Database and migrations

| Done | Item | State |
|---|---|---|
| [x] | Same schema, no destructive change | The Rust backend adds no migration and changes no table. |
| [x] | Migration history | `prisma/migrations/*/migration.sql` stay where they are (`0_baseline`, `20261202000000_login_events`, `20261203000000_chat_sessions_pin_archive`, `20261203000100_chat_sessions_list_idx`). |
| [x] | Running migrations | `giapha-backend migrate deploy` applies pending directories in name order, each in a transaction, and records them in the existing `_prisma_migrations` table with the same SHA-256 checksum Prisma writes. `giapha-backend migrate status` lists applied / pending and reports a changed checksum. A database migrated by Prisma is recognised as up to date; verified on a database migrated by Prisma and on an empty one. |
| [x] | New migrations from now on | Add `prisma/migrations/<timestamp>_<name>/migration.sql` (plain SQL). `prisma/schema.prisma` is removed; the SQL files are the source of truth. |

## Configuration

Same env var names and defaults as `src/config/env.ts` plus the variables NestJS read directly:
`NODE_ENV`, `PORT`, `DATABASE_URL`, `FRONTEND_ORIGIN`, `TRUST_PROXY`, `EDGE_SHARED_SECRET`,
`COOKIE_SECURE`, `JWT_ACCESS_SECRET`, `JWT_ACCESS_TTL_SECONDS`, `REFRESH_TTL_DAYS`,
`REFRESH_REUSE_GRACE_SECONDS`, `RESET_GRANT_PEPPER`, `ALLOW_PASSWORD_RESET`, `CHAT_GRANT_SECRET`,
`CHAT_GRANT_TTL_SECONDS`, `OTP_CODE_SALT`, `OTP_GATEWAY_MODE`, `OTP_GATEWAY_REQUEST_URL`,
`OTP_GATEWAY_VERIFY_URL`, `OTP_GATEWAY_API_KEY`, `OTP_STUB_CODE`, `SPEEDSMS_ACCESS_TOKEN`,
`AI_SERVICE_URL`, `AI_ADMIN_API_KEY`, `AI_SNAPSHOT_SERVICE_KEY`, `AI_VECTOR_SEARCH_MODE`,
`AI_DOCUMENTS_BODY_LIMIT`, `AI_RELOAD_ENABLED`, `AI_RELOAD_DEBOUNCE_MS`, `AI_RELOAD_MAX_WAIT_MS`,
`MEDIA_DRIVER`, `CLOUDINARY_URL`, `APPROVAL_SMS_*`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
`APP_BASE_URL`, `NEXT_PUBLIC_APP_BASE_URL`, `NEXT_PUBLIC_SITE_URL`,
`ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE`. Verified by `config.rs` unit tests (ported
`env.spec.ts`), including the refusal to start in production with a missing or weak secret.

Two optional variables are new and only locate files: `MIGRATIONS_DIR` (default
`prisma/migrations`) and `FIXTURES_DIR` (default `test/fixtures`).

Removed from `.env.example` because only the deleted NestJS database scripts read them:
`DATABASE_URL_RAW`, `DATABASE_URL_EMPTY`, `PG_CONTAINER`, `GIAPHA_DUMP`. (`DATABASE_URL_RAW` and `DATABASE_URL_TEST` are still validated as URLs when set, as before.)

## Routes

Access rule is what the NestJS decorators declared; ownership and field-level rules inside the
handlers are ported with them and covered by the cases counted here.

| Done | Route | Access rule | AI reload | Rust handler | Cases | Statuses compared | NestJS vs Rust |
|---|---|---|---|---|---|---|---|
| [x] | `GET /v1/health` | public |  | `health` | 2 | 200 | 2/2 identical |
| [x] | `GET /v1/health/db` | public |  | `health_db` | 1 | 200 | 1/1 identical |
| [x] | `POST /v1/auth/phone/check` | public |  | `auth::phone_check` | 12 | 200, 400, 413 | 12/12 identical |
| [x] | `POST /v1/auth/phone/login` | public |  | `auth::phone_login` | 24 | 200, 400, 401, 429 | 24/24 identical |
| [x] | `POST /v1/auth/phone/register` | public |  | `auth::phone_register` | 3 | 200, 400, 409 | 3/3 identical |
| [x] | `POST /v1/auth/otp/send` | public |  | `auth::otp_send` | 7 | 200, 400, 404, 409, 429 | 7/7 identical |
| [x] | `POST /v1/auth/otp/verify` | public |  | `auth::otp_verify` | 5 | 200, 400 | 5/5 identical |
| [x] | `POST /v1/auth/password/change` | signed in (any role) |  | `auth::password_change` | 6 | 200, 400, 401 | 6/6 identical |
| [x] | `POST /v1/auth/password/reset` | public |  | `auth::password_reset` | 4 | 200, 400, 401 | 4/4 identical |
| [x] | `POST /v1/auth/profile/complete` | signed in (any role) |  | `auth::complete_profile` | 5 | 200, 400 | 5/5 identical |
| [x] | `POST /v1/auth/refresh` | public |  | `auth::refresh` | 5 | 200, 401 | 5/5 identical |
| [x] | `POST /v1/auth/logout` | public |  | `auth::logout` | 2 | 200 | 2/2 identical |
| [x] | `GET /v1/auth/me` | signed in (any role) |  | `auth::me` | 17 | 200, 401 | 17/17 identical |
| [x] | `GET /v1/users` | admin |  | `users::list` | 7 | 200, 401, 403 | 7/7 identical |
| [x] | `POST /v1/users/phone` | admin |  | `users::create_phone_user` | 9 | 400, 401, 403 | 9/9 identical |
| [x] | `PATCH /v1/users/:id/role` | admin |  | `users::set_role` | 9 | 200, 400, 401, 403, 404 | 9/9 identical |
| [x] | `PATCH /v1/users/:id/active` | admin |  | `users::set_active` | 8 | 401, 403, 404 | 8/8 identical |
| [x] | `POST /v1/users/:id/reset-password` | admin |  | `users::reset_password` | 8 | 401, 403, 404 | 8/8 identical |
| [x] | `DELETE /v1/users/:id` | admin |  | `users::remove` | 8 | 401, 403, 404 | 8/8 identical |
| [x] | `GET /v1/admin/login-history/events` | admin |  | `login_history::events` | 11 | 200, 401, 403 | 11/11 identical |
| [x] | `GET /v1/admin/login-history/users/:userId` | admin |  | `login_history::detail` | 7 | 401, 403, 404 | 7/7 identical |
| [x] | `POST /v1/admin/login-history/users/:userId/sessions/:familyId/revoke` | admin |  | `login_history::revoke_session` | 7 | 401, 403, 404 | 7/7 identical |
| [x] | `POST /v1/admin/login-history/users/:userId/sessions/revoke-all` | admin |  | `login_history::revoke_all` | 5 | 401, 403, 404 | 5/5 identical |
| [x] | `POST /v1/admin/login-history/users/:userId/lock` | admin |  | `login_history::lock` | 6 | 401, 403, 404 | 6/6 identical |
| [x] | `POST /v1/admin/login-history/users/:userId/unlock` | admin |  | `login_history::unlock` | 6 | 401, 403, 404 | 6/6 identical |
| [x] | `GET /v1/persons` | member, editor, admin |  | `persons::list` | 39 | 200, 401 | 39/39 identical |
| [x] | `POST /v1/persons` | editor, admin | yes | `persons::create` | 16 | 201, 400, 401, 403 | 16/16 identical |
| [x] | `GET /v1/persons/search` | member, editor, admin |  | `persons::search` | 10 | 200, 401 | 10/10 identical |
| [x] | `GET /v1/persons/lookup` | member, editor, admin |  | `persons::lookup` | 8 | 200, 401, 500 | 8/8 identical |
| [x] | `PATCH /v1/persons/bulk` | editor, admin | yes | `persons::bulk_update` | 7 | 200, 400, 401, 403 | 7/7 identical |
| [x] | `GET /v1/persons/:id` | member, editor, admin |  | `persons::get` | 13 | 200, 400, 401, 404 | 13/13 identical |
| [x] | `PATCH /v1/persons/:id` | editor, admin | yes | `persons::update` | 12 | 200, 400, 401, 403, 404 | 12/12 identical |
| [x] | `DELETE /v1/persons/:id` | editor, admin | yes | `persons::remove` | 9 | 400, 401, 403, 404, 409 | 9/9 identical |
| [x] | `GET /v1/persons/:id/private` | editor, admin |  | `persons::get_private` | 11 | 200, 400, 401, 403, 404 | 11/11 identical |
| [x] | `PUT /v1/persons/:id/private` | editor, admin | yes | `persons::upsert_private` | 9 | 200, 400, 401, 403, 404 | 9/9 identical |
| [x] | `POST /v1/persons/:id/sync-family` | editor, admin | yes | `persons::sync_family` | 7 | 200, 401, 403, 404 | 7/7 identical |
| [x] | `POST /v1/persons/:id/children` | editor, admin | yes | `persons::add_children` | 10 | 201, 400, 401, 403, 404, 500 | 10/10 identical |
| [x] | `POST /v1/persons/:id/spouse` | editor, admin | yes | `persons::add_spouse` | 7 | 201, 400, 401, 403, 404 | 7/7 identical |
| [x] | `GET /v1/persons/:id/relationships` | member, editor, admin |  | `relationships::for_person` | 9 | 200, 400, 401, 404 | 9/9 identical |
| [x] | `GET /v1/relationships` | member, editor, admin |  | `relationships::all` | 6 | 200, 401 | 6/6 identical |
| [x] | `POST /v1/relationships` | editor, admin | yes | `relationships::create` | 13 | 201, 400, 401, 403, 404, 409 | 13/13 identical |
| [x] | `DELETE /v1/relationships/:id` | editor, admin | yes | `relationships::remove` | 7 | 200, 400, 401, 403, 404 | 7/7 identical |
| [x] | `GET /v1/genealogy/graph` | member, editor, admin |  | `genealogy::graph` | 10 | 200, 401 | 10/10 identical |
| [x] | `GET /v1/events` | member, editor, admin |  | `events::list` | 7 | 200, 401 | 7/7 identical |
| [x] | `POST /v1/events` | editor, admin |  | `events::create` | 9 | 201, 400, 401, 403 | 9/9 identical |
| [x] | `PATCH /v1/events/:id` | editor, admin |  | `events::update` | 9 | 200, 400, 401, 403, 404 | 9/9 identical |
| [x] | `DELETE /v1/events/:id` | editor, admin |  | `events::remove` | 7 | 200, 401, 403, 404 | 7/7 identical |
| [x] | `GET /v1/public/landing` | public |  | `public::landing` | 6 | 200 | 6/6 identical |
| [x] | `GET /v1/public/events` | public |  | `public::events` | 5 | 200 | 5/5 identical |
| [x] | `GET /v1/stats/family` | member, editor, admin |  | `stats::family` | 5 | 200, 401 | 5/5 identical |
| [x] | `GET /v1/stats/blog` | editor, admin |  | `stats::blog` | 7 | 200, 401, 403 | 7/7 identical |
| [x] | `GET /v1/blog` | public |  | `blog::list` | 12 | 200 | 12/12 identical |
| [x] | `POST /v1/blog` | editor, admin | yes | `blog::create` | 13 | 201, 400, 401, 403, 409 | 13/13 identical |
| [x] | `GET /v1/blog/categories` | public |  | `blog::categories` | 5 | 200 | 5/5 identical |
| [x] | `GET /v1/blog/tags` | public |  | `blog::tags` | 6 | 200 | 6/6 identical |
| [x] | `POST /v1/blog/tags` | editor, admin | yes | `blog::create_tag` | 7 | 201, 400, 401, 403 | 7/7 identical |
| [x] | `GET /v1/blog/related` | public |  | `blog::related` | 7 | 200 | 7/7 identical |
| [x] | `GET /v1/blog/admin` | editor, admin |  | `blog::admin_list` | 7 | 200, 401, 403 | 7/7 identical |
| [x] | `GET /v1/blog/slug/:slug` | public |  | `blog::by_slug` | 11 | 200, 404 | 11/11 identical |
| [x] | `GET /v1/blog/admin/:id` | editor, admin |  | `blog::admin_get` | 8 | 200, 400, 401, 403, 404 | 8/8 identical |
| [x] | `POST /v1/blog/:id/views` | public |  | `blog::views` | 8 | 200, 400 | 8/8 identical |
| [x] | `PUT /v1/blog/:id` | editor, admin | yes | `blog::update` | 12 | 200, 400, 401, 403, 404 | 12/12 identical |
| [x] | `DELETE /v1/blog/:id` | editor, admin | yes | `blog::remove` | 8 | 200, 400, 401, 403, 404 | 8/8 identical |
| [x] | `POST /v1/data-requests` | member, editor, admin |  | `data_requests::submit` | 14 | 201, 400, 401, 404 | 14/14 identical |
| [x] | `GET /v1/data-requests` | member, editor, admin |  | `data_requests::list` | 8 | 200, 401 | 8/8 identical |
| [x] | `POST /v1/data-requests/sms-test` | admin |  | `data_requests::sms_test` | 6 | 200, 401, 403 | 6/6 identical |
| [x] | `GET /v1/data-requests/:id` | member, editor, admin |  | `data_requests::get_one` | 10 | 200, 401, 404 | 10/10 identical |
| [x] | `POST /v1/data-requests/:id/approve` | editor, admin | yes | `data_requests::approve` | 12 | 200, 400, 401, 403, 404 | 12/12 identical |
| [x] | `POST /v1/data-requests/:id/reject` | editor, admin |  | `data_requests::reject` | 9 | 200, 401, 403, 404 | 9/9 identical |
| [x] | `GET /v1/data-transfer/export` | admin |  | `data_transfer::export` | 16 | 200, 401, 403 | 16/16 identical |
| [x] | `POST /v1/data-transfer/import` | admin | yes | `data_transfer::import` | 16 | 400, 401, 403 | 16/16 identical |
| [x] | `GET /v1/chat-sessions` | member, editor, admin |  | `chat_sessions::list` | 23 | 200, 400, 401 | 23/23 identical |
| [x] | `POST /v1/chat-sessions` | member, editor, admin |  | `chat_sessions::upsert` | 15 | 200, 400, 401, 404 | 15/15 identical |
| [x] | `POST /v1/chat-sessions/grant` | member, editor, admin |  | `chat_sessions::grant` | 11 | 200, 400, 401, 404 | 11/11 identical |
| [x] | `GET /v1/chat-sessions/:id` | member, editor, admin |  | `chat_sessions::get` | 14 | 200, 401, 404 | 14/14 identical |
| [x] | `PATCH /v1/chat-sessions/:id` | member, editor, admin |  | `chat_sessions::patch` | 17 | 200, 400, 401, 404 | 17/17 identical |
| [x] | `DELETE /v1/chat-sessions/:id` | member, editor, admin |  | `chat_sessions::remove` | 8 | 200, 401, 404 | 8/8 identical |
| [x] | `POST /v1/internal/chat-sessions` | chat grant (Bearer) |  | `chat_sessions::internal_upsert` | 19 | 200, 400, 401, 404 | 19/19 identical |
| [x] | `POST /v1/internal/chat-sessions/append` | chat grant (Bearer) |  | `chat_sessions::internal_append` | 20 | 200, 400, 401, 404, 409 | 20/20 identical |
| [x] | `GET /v1/admin/chat-history/members` | admin |  | `chat_history::members` | 20 | 200, 401, 403 | 20/20 identical |
| [x] | `GET /v1/admin/chat-history/members/:userId/sessions` | admin |  | `chat_history::member_sessions` | 9 | 401, 403, 404 | 9/9 identical |
| [x] | `GET /v1/admin/chat-history/sessions/:id` | admin |  | `chat_history::session` | 10 | 401, 403, 404 | 10/10 identical |
| [x] | `DELETE /v1/admin/chat-history/sessions/:id` | admin |  | `chat_history::remove` | 8 | 401, 403, 404 | 8/8 identical |
| [x] | `GET /v1/admin/chat-history/stats` | admin |  | `chat_history::stats` | 11 | 200, 401, 403 | 11/11 identical |
| [x] | `GET /v1/ai/graph-snapshot` | X-AI-Service-Key |  | `ai::graph_snapshot` | 7 | 200, 401 | 7/7 identical |
| [x] | `POST /v1/ai/vector-search` | X-AI-Service-Key |  | `ai::vector_search` | 11 | 200, 400, 401 | 11/11 identical |
| [x] | `GET /v1/ai/documents/index` | X-AI-Service-Key |  | `ai::documents_index` | 5 | 200, 401 | 5/5 identical |
| [x] | `PUT /v1/ai/documents` | X-AI-Service-Key |  | `ai::replace_documents` | 7 | 200, 400, 401 | 7/7 identical |
| [x] | `PATCH /v1/ai/documents` | X-AI-Service-Key |  | `ai::patch_documents` | 5 | 200, 400, 401 | 5/5 identical |
| [x] | `POST /v1/media/upload` | editor, admin |  | `media::upload_image` | 30 | 200, 400, 401, 403, 413, 500 | 30/30 identical |
| [x] | `PUT /v1/persons/:id/avatar` | editor, admin | yes | `media::set_avatar` | 10 | 200, 400, 401, 403, 404 | 10/10 identical |
| [x] | `DELETE /v1/persons/:id/avatar` | editor, admin | yes | `media::remove_avatar` | 5 | 200, 400, 401, 403, 404 | 5/5 identical |

Express matched some literal paths with the `:id` routes of the same controller (they answered 400/404 there, not 405). These are routed explicitly so the answers stay the same:

| Done | Request | Cases | Principal and status | NestJS vs Rust |
|---|---|---|---|---|
| [x] | `DELETE /v1/users/phone` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `PATCH /v1/persons/search` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `DELETE /v1/persons/search` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `PATCH /v1/persons/lookup` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `DELETE /v1/persons/lookup` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `GET /v1/persons/bulk` | 3 | anon 401, member 400, admin 400 | identical |
| [x] | `DELETE /v1/persons/bulk` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `PUT /v1/blog/categories` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `DELETE /v1/blog/categories` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `PUT /v1/blog/tags` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `DELETE /v1/blog/tags` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `PUT /v1/blog/related` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `DELETE /v1/blog/related` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `PUT /v1/blog/admin` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `DELETE /v1/blog/admin` | 3 | anon 401, member 403, admin 400 | identical |
| [x] | `POST /v1/blog/slug/x` | 3 | anon 404, member 404, admin 404 | identical |
| [x] | `POST /v1/blog/admin/abc` | 3 | anon 404, member 404, admin 404 | identical |
| [x] | `GET /v1/data-requests/sms-test` | 3 | anon 401, member 404, admin 404 | identical |
| [x] | `GET /v1/chat-sessions/grant` | 3 | anon 401, member 404, admin 404 | identical |
| [x] | `PATCH /v1/chat-sessions/grant` | 3 | anon 401, member 404, admin 404 | identical |
| [x] | `DELETE /v1/chat-sessions/grant` | 3 | anon 401, member 404, admin 404 | identical |

Requests outside the route table (unknown paths, trailing slash, other methods):

| Done | Request | Case | Status | NestJS vs Rust |
|---|---|---|---|---|
| [x] | `GET /health/` | trailing slash | 200 | identical |
| [x] | `GET /nope/` | unknown route | 404 | identical |
| [x] | `POST /health` | wrong method | 404 | identical |
| [x] | `OPTIONS /persons` | OPTIONS | 404 | identical |
| [x] | `HEAD /health` | HEAD health | 200 | identical |

Total: 976/976 compared responses identical.

## Tests

| Done | NestJS spec | Rust test |
|---|---|---|
| [x] | `src/ai/reload-notifier.service.spec.ts` | `src/reload.rs` |
| [x] | `src/auth/auth.service.spec.ts`, `auth.service.audit.spec.ts` | `src/auth.rs`, `tests/e2e/auth.rs`, `tests/e2e/login_audit.rs` |
| [x] | `src/auth/otp.service.spec.ts` | `src/auth.rs` (otp vectors) |
| [x] | `src/auth/password.service.spec.ts` | `src/users.rs` |
| [x] | `src/auth/token.service.spec.ts` | `src/tokens.rs` |
| [x] | `src/blog/blog.mapper.spec.ts` | `src/blog.rs` |
| [x] | `src/chat-sessions/chat-grant.service.spec.ts`, `chat-sessions.service.spec.ts` | `src/tokens.rs`, `src/chat_sessions.rs` |
| [x] | `src/chat-sessions/structured.schema.spec.ts` | `src/structured.rs` (same fixtures) |
| [x] | `src/common/guards/guards.spec.ts` | `src/http.rs`, `tests/e2e/authz.rs` |
| [x] | `src/common/http/request-ip.spec.ts` | `src/http.rs` |
| [x] | `src/config/env.spec.ts` | `src/config.rs` |
| [x] | `src/data-transfer/csv.spec.ts` | `src/data_transfer.rs` |
| [x] | `src/login-audit/login-audit.service.spec.ts` | `src/login_audit.rs` |
| [x] | `src/users/users-admin.service.spec.ts` | `src/users.rs`, `tests/e2e/users.rs` |
| [x] | `test/authz.e2e-spec.ts` | `tests/e2e/authz.rs` |
| [x] | `test/auth.e2e-spec.ts` | `tests/e2e/auth.rs` |
| [x] | `test/users.e2e-spec.ts` | `tests/e2e/users.rs` |
| [x] | `test/persons.e2e-spec.ts` | `tests/e2e/persons.rs` |
| [x] | `test/events.e2e-spec.ts` | `tests/e2e/events.rs` |
| [x] | `test/stats.e2e-spec.ts` | `tests/e2e/stats.rs` |
| [x] | `test/blog.e2e-spec.ts` | `tests/e2e/blog.rs` |
| [x] | `test/media.e2e-spec.ts` | `tests/e2e/media.rs` |
| [x] | `test/data-requests.e2e-spec.ts` | `tests/e2e/data_requests.rs` |
| [x] | `test/data-transfer.e2e-spec.ts` | `tests/e2e/data_transfer.rs` |
| [x] | `test/chat-sessions.e2e-spec.ts` | `tests/e2e/chat_sessions.rs` |
| [x] | `test/admin-chat-history.e2e-spec.ts` | `tests/e2e/chat_history.rs` |
| [x] | `test/admin-login-history.e2e-spec.ts` | `tests/e2e/login_history.rs` |
| [x] | `test/login-audit.e2e-spec.ts`, `login-audit-retention.e2e-spec.ts` | `tests/e2e/login_audit.rs`, `login_audit_retention.rs` |
| [x] | `test/ai-endpoints.e2e-spec.ts` | `tests/e2e/ai.rs` |
| [x] | `test/ai-reload-coverage.e2e-spec.ts` | `tests/e2e/reload_coverage.rs` |
| [x] | `test/e2e-ai-persons.spec.ts` | `src/cli.rs` |
| [x] | `test/db/password-compat.spec.ts`, `ops-migrate-default-password.spec.ts` | `tests/e2e/passwords.rs` |

## Known differences

None of these is reachable from the frontend or the AI service.

- `X-Powered-By: Express` is not sent.
- Express matched paths case-insensitively (`/V1/Health`); Axum does not.
- Query strings with array or nested syntax (`a[]=1`, `a[b]=1`), and the same edge cases in
  urlencoded bodies, are parsed by `qs` in Express; only the forms the API accepts are ported.
  A repeated `include` parameter on the graph snapshot route is read differently.
- Request bodies with an unsupported `Content-Encoding`, JSON nested deeper than serde_json's
  recursion limit, lone UTF-16 surrogates and numbers like `1e999` get a different 4xx text.
- Dates that only JavaScript's `Date.parse` understands (non-ISO text) are rejected.
- JSON objects with integer-like keys keep insertion order (JavaScript sorts such keys first).
- 400 responses that quoted a Prisma error text (only reachable with corrupt data) have a
  different text. Prisma's interactive-transaction timeout is not reproduced.
- Warning texts logged when Telegram, SMS or Cloudinary fail differ (the HTTP client's wording).
- Exported ZIP files differ byte for byte (compression), their contents are identical.

## Security behaviour carried over unchanged

Ported as it was in NestJS, not fixed:

- No CORS policy, no security headers (helmet), no CSRF protection.
- `GET /v1/blog/slug/:slug` trusts the role inside an unexpired access token without re-reading the user.
- `PATCH /v1/users/:id/role` has no guard against demoting other admins.
- OTP stub mode accepts the fixed code when it is enabled by env.
- Token signatures are base64-decoded leniently.
- The "not on yourself" checks in user administration compare id strings as given, so an
  upper-case form of the admin's own UUID passes them.
- Data requests resolve a relationship target only when the UUID is written in lower case.
- The chat grant session binding compares id strings case-sensitively.
