# Production environment values

Source of truth for `.github/workflows/backend-deploy.yml` (GitHub Environment named
**`environment`**, Settings -> Environments) and for the Vercel frontend project.
Runbook: [`deploy/backend/README.md`](../../deploy/backend/README.md).

- **secret** = GitHub *secret*; **variable** = GitHub *variable* (repository or Environment level). Every value is read as `secrets.X || vars.X`, so either tab works; the
  workflow reads `secrets.X || vars.X`, either works; prefer the column shown.
- "Required" = the deploy job fails fast when it is empty. Values with a default may be left unset.
- Runtime values are written to `/srv/giapha/backend/runtime/.env` as `NAME='value'`. **No value may
  contain a single quote `'` or a newline** (docker compose cannot escape them; the workflow refuses).
- Hex secrets (`openssl rand -hex 32`) avoid every quoting/URL-encoding problem.

## Must stay identical across systems

| Value | Must equal |
| --- | --- |
| `JWT_ACCESS_SECRET` | backend (GitHub) **=** frontend (Vercel). `proxy.ts` verifies the `gp_at` cookie locally. |
| `EDGE_SHARED_SECRET` | backend (GitHub) **=** frontend (Vercel). Gates `x-giapha-client-ip`; a mismatch puts every user in one rate-limit bucket (Vercel's IP). |
| `AI_SNAPSHOT_SERVICE_KEY` | backend **=** the AI service's key for calling `/v1/ai/*` (once the rag repo is migrated). |
| `AI_ADMIN_API_KEY` | backend **=** the AI service's `/admin/reload` key (`X-Admin-Key`). |
| `OTP_CODE_SALT` | **the current production value** (existing OTP / reset records were hashed with it). Never regenerate. |
| `RESET_GRANT_PEPPER` | current production value if one is set; otherwise leave empty (falls back to `OTP_CODE_SALT`). |
| `CLOUDINARY_URL` | the existing production Cloudinary account (existing image URLs). |

## SSH / ops (not written to the runtime .env)

| Name | Secret or variable | Required? | Example / default | How to generate | Notes |
| --- | --- | --- | --- | --- | --- |
| `ORACLE_HOST` | secret | yes | `203.0.113.10` | Oracle console public IP | Must appear in `ORACLE_KNOWN_HOSTS`. |
| `ORACLE_USER` | secret | yes | `ubuntu` | - | Needs passwordless sudo and the `docker` group. |
| `ORACLE_PORT` | secret or variable | yes (default 22) | `22` | - | |
| `ORACLE_SSH_KEY` | secret | yes | `-----BEGIN OPENSSH PRIVATE KEY-----...` | `ssh-keygen -t ed25519 -C giapha-deploy -f giapha_deploy` then append `giapha_deploy.pub` to `~/.ssh/authorized_keys` on the server | Dedicated deploy key; full private key text. |
| `ORACLE_KNOWN_HOSTS` | secret | yes | `203.0.113.10 ssh-ed25519 AAAA...` | `ssh-keyscan -p 22 <host>` (no `-H`; verify the fingerprint out of band) | The host field must equal `ORACLE_HOST` exactly (`[host]:port` for a non-22 port); hashed entries are rejected. |
| `DOZZLE_BASIC_AUTH_USER` | secret or variable | yes | `ops` | - | nginx basic auth for `logs.tocphamphu.com`. |
| `DOZZLE_BASIC_AUTH_PASSWORD` | secret | yes | - | `openssl rand -hex 24` | Stored as an apr1 hash in `/etc/nginx/.giapha-backend-dozzle.htpasswd`. |
| `CERTBOT_EMAIL` | secret or variable | yes | `admin@tocphamphu.com` | - | Let's Encrypt account / expiry mail. |
| `API_DOMAIN` | variable | no | `api.tocphamphu.com` | - | nginx `server_name` + certificate SAN. |
| `LOGS_DOMAIN` | variable | no | `logs.tocphamphu.com` | - | Dozzle host + certificate SAN. |

## Backend runtime (written to runtime/.env)

`backend/src/config.rs` plus the keys read from the environment at request time (same names and
defaults as the former NestJS backend).

| Name | Secret or variable | Required? | Example / default | How to generate | Notes |
| --- | --- | --- | --- | --- | --- |
| `NODE_ENV` | variable | yes (default) | `production` | - | Deploy refuses anything else. |
| `PORT` | (fixed) | - | `4000` | - | Set by the workflow and forced by compose; host port is `127.0.0.1:4310`. |
| `DATABASE_URL` | (derived) | - | `postgresql://giapha:<pw>@postgres:5432/giapha` | - | Built by the workflow from `POSTGRES_*` (URL-encoded); host = compose service `postgres`. Do not set. |
| `POSTGRES_DB` | variable | yes (default) | `giapha` | - | `^[a-z_][a-z0-9_]*$`. |
| `POSTGRES_USER` | variable | yes (default) | `giapha` | - | `^[a-z_][a-z0-9_]*$`. Superuser of the container DB. |
| `POSTGRES_PASSWORD` | secret | yes | - | `openssl rand -hex 32` | Only used on the first start of an empty volume; changing it later needs `ALTER USER` in the DB too. |
| `FRONTEND_ORIGIN` | variable | yes (default) | `https://tocphamphu.com` | - | Used for links in notifications. Use the canonical frontend host (see open question on `www`). |
| `APP_BASE_URL` | variable | no | `https://tocphamphu.com` | - | Overrides `FRONTEND_ORIGIN` for links in Telegram/SMS notifications. |
| `JWT_ACCESS_SECRET` | secret | yes | - | `openssl rand -hex 32` | >= 32 chars. **Same value in Vercel.** Rotating it logs everyone out of access tokens. |
| `JWT_ACCESS_TTL_SECONDS` | variable | no | `900` | - | |
| `REFRESH_TTL_DAYS` | variable | no | `30` | - | |
| `REFRESH_REUSE_GRACE_SECONDS` | variable | no | `30` | - | |
| `COOKIE_SECURE` | variable | yes (default) | `true` | - | Deploy refuses `false`. |
| `CHAT_GRANT_SECRET` | secret | yes | - | `openssl rand -hex 32` | >= 32 chars. Signs grants for `/v1/internal/chat-sessions`. |
| `CHAT_GRANT_TTL_SECONDS` | variable | no | `3600` | - | |
| `EDGE_SHARED_SECRET` | secret | yes | - | `openssl rand -hex 32` | >= 32 chars (backend refuses to start in production without it). **Same value in Vercel.** Only with it does the backend trust `x-giapha-client-ip` (per-client OTP/PIN rate limits). |
| `TRUST_PROXY` | (fixed in compose) | - | `loopback, 172.16.0.0/12, 192.168.0.0/16` | - | Express `trust proxy`: nginx via docker-proxy. Not a GitHub value. |
| `OTP_CODE_SALT` | secret | yes | - | **copy the current production value** | Never generate a new one. |
| `RESET_GRANT_PEPPER` | secret | no | empty | current prod value if any | Defaults to `OTP_CODE_SALT`. |
| `OTP_GATEWAY_MODE` | variable | yes (default) | `live` | - | Deploy refuses `stub` (stub accepts a fixed code). |
| `OTP_GATEWAY_API_KEY` | secret | yes* | - | from the OTP gateway provider | *Required unless `SPEEDSMS_ACCESS_TOKEN` is set. |
| `SPEEDSMS_ACCESS_TOKEN` | secret | no | - | from SpeedSMS | Legacy fallback for `OTP_GATEWAY_API_KEY`. |
| `OTP_GATEWAY_REQUEST_URL` | variable | no | `https://otp-gateway.viethomes-jp.workers.dev/v1/partner/otp/request` | - | |
| `OTP_GATEWAY_VERIFY_URL` | variable | no | `https://otp-gateway.viethomes-jp.workers.dev/v1/partner/otp/verify` | - | |
| `MEDIA_DRIVER` | variable | yes (default) | `cloudinary` | - | |
| `CLOUDINARY_URL` | secret | yes (cloudinary) | `cloudinary://<key>:<secret>@<cloud>` | Cloudinary console | Same account as today. Uploads up to 10 MB (nginx allows 12 MB). |
| `AI_SERVICE_URL` | variable | no | `http://host.docker.internal:5000` | - | Existing `rag-chatbot` systemd service on the host (`0.0.0.0:5000`). |
| `AI_SNAPSHOT_SERVICE_KEY` | secret | no | - | `openssl rand -hex 32` | Key the AI service sends to `/v1/ai/*` (via `127.0.0.1:4310`). Same value in the AI service. |
| `AI_ADMIN_API_KEY` | secret | if reload on | - | `openssl rand -hex 32` | Required when `AI_RELOAD_ENABLED=true`. Same value in the AI service. |
| `AI_RELOAD_ENABLED` | variable | no | `false` | - | Keep `false` until the rag repo is migrated: prod AI still runs main's Supabase code, no `/admin/reload`. |
| `AI_RELOAD_DEBOUNCE_MS` | variable | no | `30000` | - | |
| `AI_RELOAD_MAX_WAIT_MS` | variable | no | `120000` | - | |
| `AI_VECTOR_SEARCH_MODE` | variable | no | `exact` | - | `exact` or `hnsw`. |
| `AI_DOCUMENTS_BODY_LIMIT` | variable | no | `64mb` | - | Body limit for `PUT /v1/ai/documents` (loopback only). |
| `TELEGRAM_BOT_TOKEN` | secret | no | `123456:ABC...` | @BotFather | Data-request notifications; no-op when unset. |
| `TELEGRAM_CHAT_ID` | secret or variable | no | `-1001234567890` | - | |
| `APPROVAL_SMS_ENABLED` | variable | no | `false` | - | |
| `APPROVAL_SMS_ENDPOINT` | variable | if SMS on | `https://sms.example/send` | - | Required when `APPROVAL_SMS_ENABLED=true`. |
| `APPROVAL_SMS_API_KEY` | secret | if SMS on | - | from the SMS provider | Required when `APPROVAL_SMS_ENABLED=true`. |
| `APPROVAL_SMS_AUTH_HEADER` | variable | no | `X-API-Key` | - | |
| `APPROVAL_SMS_PHONE_FIELD` | variable | no | `phone` | - | |
| `APPROVAL_SMS_MESSAGE_FIELD` | variable | no | `message` | - | |
| `APPROVAL_SMS_PHONE_FORMAT` | variable | no | empty (international) | - | `domestic` for 0xxxxxxxxx. |
| `ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE` | variable | no | empty | - | Phone used by `POST /v1/data-requests/sms-test`. |

Not set in production: `DATABASE_URL_RAW`, `DATABASE_URL_TEST`, `OTP_STUB_CODE` (local/test only),
`NEXT_PUBLIC_APP_BASE_URL` / `NEXT_PUBLIC_SITE_URL` (backend fallbacks for `APP_BASE_URL`).

## CI (backend-ci job)

No GitHub values needed. The job uses a `pgvector/pgvector:pg16` service container and throwaway
in-workflow values (`JWT_ACCESS_SECRET`, `CHAT_GRANT_SECRET`, `OTP_CODE_SALT`), seeds `giapha_test`
with `cargo run -- seed-test` and sets `SKIP_PROD_DB_TESTS=1` (skips the tests that need the
restored prod copy `giapha`: real-hash password check, vector-search parity, search-snapshot parity).

## Vercel (frontend)

Project settings: **Root Directory = `frontend`**. **Remove every `SUPABASE_*` / `NEXT_PUBLIC_SUPABASE_*`
variable** (the frontend no longer talks to Supabase). Variables read by `frontend/` code:

| Name | Secret? | Required? | Example / default | How to generate | Notes |
| --- | --- | --- | --- | --- | --- |
| `BACKEND_INTERNAL_URL` | no | yes | `https://api.tocphamphu.com` | - | Server-side calls (`lib/api/server.ts`, `proxy.ts`) and the `/api/v1/*` rewrite in `next.config.ts`. No trailing slash. |
| `JWT_ACCESS_SECRET` | yes (Sensitive) | yes | - | **same value as the backend** | `proxy.ts` verifies the `gp_at` cookie. |
| `EDGE_SHARED_SECRET` | yes (Sensitive) | yes | - | **same value as the backend** | Sent as `x-giapha-edge-secret` with `x-giapha-client-ip` by `proxy.ts` (`/api/v1/*` rewrites), `serverFetch` and `/api/chat`. Without it the backend sees only Vercel's IP. |
| `BACK_END_AI_URL` | no | yes (AI chat) | current prod value | - | `app/api/chat/route.ts` -> AI service `/chat`. Keep today's value. |
| `AI_CHAT_API_KEY` | yes (Sensitive) | yes (AI chat) | - | **same value as the AI repo's `AI_CHAT_API_KEY` secret** | Sent as `X-AI-Chat-Key` by `/api/chat`; the AI service rejects `/chat` without it, so only logged-in members (via `/api/chat`) can use the assistant. |
| `SITE_NAME` | no | no | `Tộc Phạm Phú` | - | `app/config.ts`. |
| `DEMO_DOMAIN` | no | no | `giapha-os.homielab.com` | - | `app/config.ts`; only matters for the demo deployment. |
| `EXAMPLE_EMAIL` / `EXAMPLE_PASSWORD` | no | no | empty | - | `app/config.ts` (demo login hint). Leave empty in production. |

`frontend/.env.example` also lists `NEXT_PUBLIC_SITE_URL` and `APP_BASE_URL`, and
`frontend/.env.local.example` lists `PROXY_BASE_URL` / `PROXY_API_KEY`; no frontend code reads
them today. They are harmless but can be removed from Vercel. `E2E_BASE_URL` is
Playwright-only.
