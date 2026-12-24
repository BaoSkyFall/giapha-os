# Backend Deployment (giapha-backend)

Production deploy of the Rust + Axum API to the shared Oracle ARM64 host (Ubuntu, host nginx,
certbot, docker compose). **The host also runs other production apps: these scripts only touch
`/srv/giapha/backend`, the compose project `giapha-backend` (+ its `giapha-backend-api:<sha>` /
`giapha-backend-migrate:<sha>` images), the nginx site `/etc/nginx/sites-available/giapha-backend`
(+ its htpasswd and Cloudflare snippet) and the Let's Encrypt certificate `giapha-backend`.**

Every GitHub Environment / Vercel value is listed in [`docs/deploy/ENVIRONMENT.md`](../../docs/deploy/ENVIRONMENT.md).

## Runtime shape

| Piece | Where |
| --- | --- |
| Public entrypoint | host nginx: `api.tocphamphu.com` (API), `logs.tocphamphu.com` (Dozzle, basic auth), behind Cloudflare (proxied, SSL Full (strict)) |
| API container | `127.0.0.1:4310` -> container `4000` (`giapha-backend`, user `app`), image `giapha-backend-api:<git sha>` |
| Dozzle | `amir20/dozzle:v11.5.0` on `127.0.0.1:8095`, filtered to `com.docker.compose.project=giapha-backend` containers only |
| Postgres | `pgvector/pgvector:pg16`, **not published**; compose network only; volume `giapha-backend_postgres_data` |
| AI service (existing, systemd `rag-chatbot`) | host `0.0.0.0:5000`; the API reaches it at `http://host.docker.internal:5000` (`extra_hosts: host-gateway`) |
| Runtime env | `/srv/giapha/backend/runtime/.env` (600, dir 700, written by the workflow), `runtime/deploy.env` (nginx/certbot ops values) |
| Releases | `/srv/giapha/backend/releases/<sha>`, active one = symlink `/srv/giapha/backend/repo`; `current-sha`, `previous-sha`, `deploy-status` |
| Backups | `/srv/giapha/backend/backups/postgres/giapha-<UTC>.dump` (`pg_dump -Fc`, dir 700) |

nginx: Cloudflare real-IP restore (snippet `/etc/nginx/snippets/giapha-backend-cloudflare-realip.conf`
with Cloudflare's IPv4/IPv6 ranges, `real_ip_header CF-Connecting-IP`, included only by the giapha
server blocks); `client_max_body_size 12m`; `location ~* ^/v1/+ai(/|$)` returns 403 (case-insensitive,
duplicate-slash safe; the AI service calls `http://127.0.0.1:4310/v1/ai/...` directly);
`/v1/internal/` stays public (Vercel calls `/v1/internal/chat-sessions` with a chat grant).

### Client IP (per-IP rate limits: OTP send, PIN login)

All real traffic reaches nginx from Vercel (Next rewrites `/api/v1/*`, `serverFetch`, the chat
route), so nginx's peer is a Vercel/Cloudflare address, never the user.

- Frontend (`proxy.ts`, `lib/api/server.ts`, `app/api/chat/route.ts`) sends
  `x-giapha-client-ip` (first `x-forwarded-for` entry as Vercel sees it) and
  `x-giapha-edge-secret` = `EDGE_SHARED_SECRET`, overwriting any client-sent values.
- nginx sets `X-Real-IP` and `X-Forwarded-For` to `$remote_addr` only, blanks `CF-Connecting-IP`,
  `X-Vercel-Forwarded-For`, `Fly-Client-IP`, and passes `x-giapha-*` unchanged.
- Backend `getRequestIp`: `x-giapha-client-ip` **only** when the edge secret matches
  (constant-time); otherwise `req.ip` (`trust proxy` = `TRUST_PROXY`, set in compose to loopback +
  docker bridge ranges, i.e. nginx via docker-proxy). CDN headers are never trusted.
- `EDGE_SHARED_SECRET` must be identical in GitHub and Vercel; a mismatch silently collapses all
  users into the Vercel-IP bucket (rate limits trip for everyone).

## What one deploy does

`.github/workflows/backend-deploy.yml` on push to `main` (paths `backend/**`, `deploy/backend/**`,
the workflow) or manual dispatch:

1. **backend-ci**: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo build`,
   `cargo run -- seed-test` (fresh `giapha_test` on the pgvector service container: migrations +
   fixtures), `cargo test` with `SKIP_PROD_DB_TESTS=1`. In parallel **image** builds the ARM64 image
   and smoke-tests it (migrate + health). Both also run on pull requests; deploy only on `main`.
2. **deploy** (GitHub Environment `environment`): validates every value (incl. the known_hosts
   host field), writes the runtime `.env`, `git archive`s only `backend`, `deploy/backend` and the
   workflow, uploads into private `mktemp` files in `runtime/` (removed by a trap) and, under `flock`:
   1. unpacks to `releases/<sha>` and swaps the `repo` symlink;
   2. **`deploy.sh`** (rollback scope: on failure the `repo` symlink goes back): compose config ->
      `api` + `migrate` images tagged `<sha>` (loaded by the workflow) -> `up -d postgres` ->
      `backup-postgres.sh` (pg_dump + `validate-postgres-backup.sh`) -> `rehearse-postgres-restore.sh`
      (throwaway DB, public table count must match the archive) -> `giapha-backend migrate deploy` +
      `status` -> **if `persons` is missing/empty: api is NOT started, `deploy-status=awaiting-seed`,
      exit 0** -> `up -d api dozzle` -> `verify.sh` (4310/8095 loopback only, postgres unpublished,
      `GET http://127.0.0.1:4310/v1/health`). If verify fails, the previous `giapha-backend-api:<previous-sha>`
      image is restarted and the job fails (the pre-migration backup path is printed for a DB rollback).
      On success: keep the newest 14 backups, `deploy-status=deployed`;
   3. `current-sha` / `previous-sha` are written as soon as `deploy.sh` succeeds;
      `prune-releases.sh` keeps the newest 5 releases (+ current/previous) and their images;
   4. **non-rollback steps** (failure fails the job, the release stays active):
      `install-nginx.sh` (HTTP-only or HTTPS template depending on the certificate, `nginx -t`,
      reload; on `nginx -t` failure the previous giapha site is restored) and
      `issue-certificates.sh` (skips when the certificate exists, covers both names and is valid
      > 30 days, else `certbot certonly --webroot`; then checks
      `curl --resolve api.tocphamphu.com:443:127.0.0.1 https://api.tocphamphu.com/v1/health`
      (TLS only while awaiting seed) and the Dozzle 401; the public-URL check is only a warning).

A run that ends in **awaiting seed** is green with a "Awaiting seed" warning annotation.

## First-time cutover

Prerequisites on the server (once, by hand): docker + compose plugin, nginx with
`sites-available/sites-enabled`, certbot, `ubuntu` in the `docker` group, passwordless sudo.

1. **DNS (Cloudflare), grey cloud first**: create `A` records `api.tocphamphu.com` and
   `logs.tocphamphu.com` -> the Oracle public IP as **DNS only (grey cloud)**, so Let's Encrypt
   HTTP-01 reaches this host. Ports 80/443 open in the Oracle security list.
2. **GitHub Environment `environment`**: fill every value from `docs/deploy/ENVIRONMENT.md`.
   `OTP_CODE_SALT` **must be the current production value**. `EDGE_SHARED_SECRET` is new: generate
   it once and put the same value in Vercel. `AI_RELOAD_ENABLED=false` until the rag repo is
   migrated (prod AI has no `/admin/reload`).
3. **First deploy**: merge to `main` (or dispatch the workflow). It migrates the empty DB
   (`0_baseline`), sees no persons and stops with **awaiting seed** (api not started; Dozzle up),
   installs nginx and issues the certificate. The job is green with the warning.
4. **Load the data (one time)**. Dump the locally transformed `giapha` DB **with pg_dump <= 16**
   (the server runs Postgres 16; a newer pg_dump writes an archive pg16's pg_restore rejects). The
   local `giapha-postgres` container is pg16, so dump from inside it:
   ```bash
   # local machine; write inside the container + docker cp (a shell redirect can corrupt binary output on Windows)
   docker exec giapha-postgres pg_dump -U postgres -d giapha -Fc -f /tmp/giapha-transformed.dump
   docker cp giapha-postgres:/tmp/giapha-transformed.dump ./giapha-transformed.dump
   # expected checksum (md5 over id:hash; prints no hashes)
   docker exec giapha-postgres psql -U postgres -d giapha -Atc "SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) FROM public.users"
   scp -P <port> giapha-transformed.dump ubuntu@<host>:/srv/giapha/backend/backups/
   ```
   On the server:
   ```bash
   cd /srv/giapha/backend/repo
   bash deploy/backend/scripts/seed-from-dump.sh \
     --password-checksum <md5-from-the-local-database> \
     /srv/giapha/backend/backups/giapha-transformed.dump
   ```
   It validates the archive, checks that its `0_baseline` checksum equals this release's
   `migration.sql` sha256, refuses when `persons` already has rows (unless `--force`), takes a
   validated safety backup, stops the api, drops/recreates the DB (search_path re-applied),
   `pg_restore --exit-on-error --no-owner --no-acl`, runs `giapha-backend migrate deploy` + `status`,
   compares the users `id:password_hash` checksum, then starts api + dozzle, runs `verify.sh` and
   sets `deploy-status=deployed`. On failure it prints the exact restore command for the safety backup.
5. **Cloudflare grey -> orange**: only after the certificate exists and step 4 passed, switch both
   records to **Proxied (orange cloud)** and set SSL/TLS mode **Full (strict)**. Renewals keep
   working (ACME webroot served on 80 and 443). Later deploys never need the grey cloud again.
6. **Vercel**: Root Directory `frontend`; set `BACKEND_INTERNAL_URL=https://api.tocphamphu.com`,
   `JWT_ACCESS_SECRET` and `EDGE_SHARED_SECRET` (both identical to the backend); remove every
   `SUPABASE_*` variable. Redeploy the frontend.
7. Smoke: login with an existing account, tree view, search, an upload, AI chat; check the API log
   shows real client IPs (not Vercel's) for auth requests.

Check once that the api container reaches the AI service (Oracle images ship restrictive iptables
INPUT rules): `docker compose -p giapha-backend exec api curl -s -o /dev/null -w '%{http_code}\n' http://host.docker.internal:5000/`.

## Manual operations

On the server, from the active release (`GIT_SHA` defaults to `current-sha`):

```bash
cd /srv/giapha/backend/repo
export GIAPHA_APP_DIR=/srv/giapha/backend
set -a; . /srv/giapha/backend/runtime/deploy.env; set +a   # only for nginx/cert scripts
```

| Task | Command |
| --- | --- |
| Backup now | `bash deploy/backend/scripts/backup-postgres.sh` |
| Validate a dump | `bash deploy/backend/scripts/validate-postgres-backup.sh <file>` |
| Rehearse a restore | `bash deploy/backend/scripts/rehearse-postgres-restore.sh <file>` |
| Restore (api stays stopped) | `bash deploy/backend/scripts/restore-postgres.sh <file> && docker compose -f deploy/backend/docker-compose.yml up -d --no-build api` |
| Verify | `bash deploy/backend/scripts/verify.sh` |
| Re-render nginx | `bash deploy/backend/scripts/install-nginx.sh` |
| Certificate check/issue | `bash deploy/backend/scripts/issue-certificates.sh` |
| Retention | `bash deploy/backend/scripts/prune-releases.sh` (5 releases; backups: 14, pruned by `deploy.sh`) |

## Rollback

- **api only** (bad code, no schema change): a failed `verify.sh` already restarts the previous
  image automatically. By hand: `GIT_SHA=$(cat /srv/giapha/backend/previous-sha) docker compose -f
  deploy/backend/docker-compose.yml up -d --no-build api`. For the permanent fix, `git revert` on
  `main` (the deploy job only runs for `refs/heads/main`).
- **release + database** (the bad deploy migrated the schema):
  ```bash
  ls -1t /srv/giapha/backend/backups/postgres/ | head    # the backup taken by the bad deploy
  cd /srv/giapha/backend/repo
  bash deploy/backend/scripts/rollback-release.sh \
    "$(cat /srv/giapha/backend/previous-sha)" \
    /srv/giapha/backend/backups/postgres/<backup>.dump
  ```
  Under the deploy lock it validates the archive, restores it while the api is stopped, points
  `repo` at the retained release, starts its `giapha-backend-api:<sha>` image (rebuilt only if
  pruned), runs `verify.sh`, then updates `current-sha` / `previous-sha`. Writes made after the
  backup are lost; take a fresh backup first if they matter.

## Logs

- Dozzle: `https://logs.tocphamphu.com` (basic auth `DOZZLE_BASIC_AUTH_USER` / `_PASSWORD`); only
  giapha-backend containers are visible.
- CLI: `docker compose -p giapha-backend logs -f --tail=200 api` (also `postgres`, `dozzle`).
- nginx: `/var/log/nginx/access.log`, `/var/log/nginx/error.log` (Cloudflare real IP restored;
  for proxied app traffic that is Vercel's egress IP, the user IP is in the API's own records).
- Container logs are json-file, 5 x 20 MB per container.

## Notes

- Cloudflare IP ranges live in `deploy/backend/nginx/cloudflare-realip.conf`; refresh from
  <https://www.cloudflare.com/ips/> when Cloudflare changes them.
- Values written to `runtime/.env` must not contain a single quote or a newline (compose
  `env_file` cannot escape them); the workflow refuses such values.
- The postgres init SQL (`deploy/backend/postgres/init/01-extensions.sql`, copied to
  `/srv/giapha/backend/postgres-init/`) only runs on an empty volume: `extensions` schema +
  pgcrypto, pg_trgm/unaccent/vector in `public`, `search_path = public, extensions`.
- `.gitattributes` forces LF for `*.sh`, `deploy/**`, the workflow and the migrations
  (`_prisma_migrations` stores the sha256 of each `migration.sql`, byte for byte).
- Do not commit runtime `.env`, htpasswd files, dumps, certificates or private keys.

## Migrations

- SQL migrations live in `backend/prisma/migrations/<name>/migration.sql` and are copied into the
  image. `giapha-backend migrate deploy` applies the pending ones in name order (each file sent
  as one statement batch, as Prisma did) and records them in `public._prisma_migrations` with the
  same columns and sha256 checksum Prisma wrote, so the history created by the NestJS/Prisma
  backend stays valid. A migration that failed earlier stops the deploy until it is resolved.
  `giapha-backend migrate status` exits 1 while anything is pending or failed.
- New migration: add a directory `backend/prisma/migrations/<YYYYMMDDHHMMSS>_<name>/` with a
  plain-SQL `migration.sql`; the next deploy applies it.
- The workflow builds the image on an ARM64 GitHub runner and loads it on the server, which has no
  buildx. `deploy.sh` builds it on the server only when the image is missing (slow on 2 cores).
- First deploy after the NestJS image: if `verify.sh` fails, `deploy.sh` restarts the previous
  (NestJS) api image with this release's compose file. That image has no `curl`, so Docker shows
  the container as `unhealthy`; it serves normally (nothing depends on the container health state).

## Login history (`login_events`)

- Migration `20261202000000_login_events` adds the `login_events` table only (additive). The
  normal deploy applies it with `giapha-backend migrate deploy`. Rolling back the api image with
  `rollback-release.sh` is safe: the older api simply ignores the extra table.
- Every login attempt (success and failure) and every admin session action (revoke one/all,
  lock/unlock) writes a row. Failed attempts on phone numbers with no account are kept with the
  entered phone number, and **admins can see those numbers** in `/dashboard/login-history`.
- Login-attempt rows are buffered in memory and written by a single writer, so login never waits
  on them. If the buffer overflows (500 events), the oldest are dropped and an `audit_dropped` row
  records the count (log line `{"event":"login_audit.dropped",...}`). Admin action rows are written
  in the same transaction as the action itself.
- Retention is 90 days. An in-process timer purges older rows 60 s after boot and then every 24 h,
  in batches of 5k under `pg_try_advisory_xact_lock`. Log line:
  `{"event":"login_events.purge","deleted":N,"durationMs":M}`. Failures log
  `login_events.purge_failed`.
- Weekly spot check:

  ```sql
  SELECT event_type, count(*), min(created_at), max(created_at)
  FROM public.login_events GROUP BY event_type ORDER BY 2 DESC;
  ```
