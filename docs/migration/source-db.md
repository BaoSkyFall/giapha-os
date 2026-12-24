# Source database (production Supabase) — migration facts

> Historical record of the Supabase -> PostgreSQL cutover (done). The `npm run db:*` commands and
> `backend/scripts/db/*` files named below were removed together with the NestJS backend; they are
> in the git history before the Rust port. Migrations are now applied with
> `giapha-backend migrate deploy` (see `deploy/backend/README.md`).

Plan: `.omc/plans/supabase-to-nestjs-migration.md`, Phase 1. This file lists facts only.
It contains no credentials and no personal data: no emails, phones, hashes or PINs.

## Server

| Item | Value |
|---|---|
| Hosting | Self-hosted Supabase (docker compose) on an aarch64 Ubuntu VM |
| DB container | `supabase-db` |
| Image | `supabase/postgres:15.8.1.085` (PostgreSQL 15.8, aarch64) |
| Access used | SSH, then `docker exec` (no `-t`) running `pg_dump`, streamed to the local machine. Read-only: nothing was written on the server. |
| Server address / SSH key | Kept outside the repo (`C:/Users/Admin/giapha-secrets/`). Not recorded here. |

## Dump artifacts (taken 2026-11-27 16:23, local time)

Kept outside the repo in `C:/Users/Admin/giapha-dumps/`. That folder is mounted read-only at `/dumps` in the `giapha-postgres` container.

| File | Format | Size (bytes) | sha256 |
|---|---|---|---|
| `giapha-20261127-1623.dump` | `pg_dump -Fc`, schemas `public`, `auth`, `extensions` | 16,255,950 | `08b9075fcee77480c72ab83c7a082590b9052ca27ff1a4a78329ae075182de17` |
| `giapha-20261127-1623-schema.sql` | schema-only plain SQL, same schemas | 143,803 | `7638b0eb011c0eea484bc77ce6f26c2da3ef76b6bbd948ad09c5ae6d21697109` |

- The TOC has 471 entries. `pg_restore -l` reads it cleanly with the PG16 client (`pgvector/pgvector:pg16`, PostgreSQL 16).
- Because the dump is schema-filtered (`-n`), it contains no `CREATE EXTENSION` entries. Extension placement is therefore inferred from the DDL that references extension objects (see below).
- `restore-raw.sh` records the dump sha256, size and per-table COPY row counts in `backend/.db-state.json`.

## Working-copy references

| Item | Value |
|---|---|
| Pre-migration stash | `stash@{0}` = `37943d17be04c91cdd57cc8e76d0c73375a42b74` (made on `feat/tra-cuu-ai`, message `pre-nestjs-migration`). Restore only `public/istockphoto-*.mp4` from its untracked parent (`stash@{0}^3`) into `frontend/public/`. Do not apply its package.json, lockfile or markdown changes. |
| Baseline tag | `pre-nestjs-baseline` → `16bc76d` (= `main`) |

## Extension placement (plan D11: keep prod placement)

| Extension | Prod schema (evidence) | Local placement | Local version |
|---|---|---|---|
| `pg_trgm` | `public` (indexes use `public.gin_trgm_ops`) | `public` | 1.6 |
| `unaccent` | `public` (original `f_unaccent` body calls `unaccent('unaccent', $1)` unqualified; prod `search_path` resolves it in `public`) | `public` | 1.1 |
| `pgcrypto` | `extensions` (bodies call `extensions.crypt` / `extensions.gen_salt`) | `extensions` | 1.3 |
| `vector` | `public` (`documents.embedding public.vector(384)`, `match_documents(public.vector, …)`, HNSW `public.vector_cosine_ops`) | `public` | 0.8.7 (image `pgvector/pgvector:pg16`) |

- The prod `vector` version is not in the dump, because the dump has no extension entries. It can be read on the server with `select extversion from pg_extension where extname='vector'` if HNSW parity ever needs it.
- Every local database sets `search_path = public, extensions` (iteration 7). This is applied by the init SQL, `recreate_db`, `transform.sql`, the `0_baseline` header and `seed-test`.
- Because the vector operator lives in `public`, NestJS raw SQL uses `OPERATOR(public.<=>)`. This is recorded as `vector_distance_operator` in `.db-state.json`.

### `f_unaccent` patch (the only change to `giapha_raw`)

The prod body is `SELECT unaccent('unaccent', $1)`, which depends on `search_path`. `pg_restore` runs with an empty `search_path`, and PG16 inlines `f_unaccent` while creating the generated column `persons.name_search` in pre-data.

`restore-raw.sh` therefore creates `public.f_unaccent` before pre-data with a schema-qualified body:

```sql
SELECT public.unaccent('public.unaccent'::regdictionary, $1)
```

It also drops the dump's own `f_unaccent` TOC entry.

## Excluded objects

| Object | Why |
|---|---|
| `public.search_persons_fuzzy(text, double precision, integer)` + its ACL entry | No caller. `git grep search_persons_fuzzy main` returns only docs and planning files in giapha-os and nothing in rag-langchain-main. |
| Schema `extensions` objects: Supabase platform event-trigger helpers `grant_pg_cron_access`, `grant_pg_graphql_access`, `grant_pg_net_access`, `pgrst_ddl_watch`, `pgrst_drop_watch`, `set_graphql_placeholder`, plus the schema's ACL and default ACLs | Platform plumbing that nothing references. The restore is scoped with `-n public -n auth`. |

**Restored (AI spec v2):** `documents`, `match_documents`, the `vector` type, and the HNSW index `documents_embedding_idx`.

## Transform summary (`backend/scripts/db/transform.sql`, single transaction)

- **`auth.users` → `public.users`.** Same ids, and `password_hash = NULLIF(encrypted_password,'')` with no other expression.
  - FKs from `profiles`, `chat_sessions`, `blog_posts` and `custom_events` are re-pointed to `public.users`.
  - The `custom_events.created_by` default (`auth.uid()`) is dropped.
- **RLS and policies dropped.**
  - Dropped functions: `is_admin` and the 8 ported RPCs (`set_user_role`, `delete_user`, `admin_create_user`, `admin_create_phone_user`, `set_user_active_status`, `admin_reset_user_password`, `get_admin_users`, `increment_blog_views`), `handle_new_user`, `handle_first_user_confirmation`, and type `admin_user_data`.
  - Their bodies are saved in `backend/scripts/db/legacy-functions.sql` and `backend/src/users/legacy-sql/`.
  - Kept: `handle_updated_at`, `handle_blog_publish`, `f_unaccent`, `f_name_search_norm`, `auth_consume_rate_limit`, `auth_consume_otp_attempt`, `match_documents`.
- **New `refresh_tokens` table.**
- **`documents` gains `content_hash` and `source_key`.**
  - `content_hash` = sha256 hex of the UTF-8 content.
  - `source_key` = `metadata->>'source' || '#' || content_hash`.
  - New indexes: a unique index on `source_key` and a btree index on `(metadata->>'type')`. The dump had 0 duplicate (source, content) rows.
- **Guards, run while `auth` still exists:** `pg_proc`, `pg_attrdef`, `pg_views`, `pg_policy` and cross-schema `pg_depend`.
  - Then the `auth` objects are dropped explicitly, followed by `DROP SCHEMA auth RESTRICT`. The dump has no `storage` schema.

## Row counts (dump COPY = `giapha_raw` = `giapha`)

| Table | Rows |
|---|---|
| additional_data_requests | 6 |
| auth_rate_limits | 337 |
| blog_categories | 6 |
| blog_post_categories | 26 |
| blog_post_tags | 20 |
| blog_posts | 15 |
| blog_tags | 6 |
| chat_sessions | 23 |
| custom_events | 1 |
| documents | 7,857 (person 3,885 / relationship 3,960 / blog_post 12); 31 MB incl. HNSW |
| person_details_private | 262 |
| persons | 4,031 (`name_search` present → search path `fast`) |
| phone_otp_requests | 21 |
| profiles | 49 |
| relationships | 4,111 |
| auth.users → users | 49 (id sets equal) |

## Password hash census (G-PW, counts only)

| Metric | Count |
|---|---|
| `auth.users` | 49 |
| `$2a$` (bcrypt, GoTrue) | 49 |
| `$2b$` / `$2y$` / other prefixes | 0 |
| NULL or empty (`''` → NULL) `encrypted_password` | 0 (`.reports/empty-hash-users.csv` has only a header) |
| OTP-alias accounts (`member-<digits>@otp.giapha.local`) | 45 |
| Accounts still verifying the documented default PIN (`000000`) | 9 |
| bcryptjs vs pgcrypto `extensions.crypt` agreement for `000000` | 49 / 49 |

- G-PW checksum: `md5(string_agg(id||':'||hash ORDER BY id))`. It is equal across `auth.users` and `users`, and is stored as `password_checksum` in `backend/.db-state.json`.
- Every user has a profile, a confirmed email and no `deleted_at` / `banned_until`.

## Runbook (Phase 1)

```bash
docker compose up -d                       # pgvector/pgvector:pg16 on :5434
cd backend
npm run db:restore                          # -> giapha_raw (+ .db-state.json)
npm run db:transform                        # -> giapha (G-PW gate inside)
npm run db:password-gate                    # independent re-verification + checksum
npm run db:counts
npm run db:baseline                         # only when the schema changes; writes 0_baseline
npm run db:schema-diff                      # must be empty
npx prisma validate
npm run db:smoke                            # f_unaccent, search index, match_documents via Prisma
npm run db:seed-test && npm run db:seed-e2e
npm run db:password-compat                  # AC 35
npm run db:search-parity                    # needs test/fixtures/search-snapshot.json
npm run db:password-gate -- --recheck       # end of runbook (AC 36)
```
