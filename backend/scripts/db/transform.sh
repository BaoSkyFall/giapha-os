#!/usr/bin/env bash
# Steps 1.2 + 1.3 — giapha := TEMPLATE giapha_raw, then transform.sql in ONE transaction
# (G-PW password gate inside; any failure rolls back and leaves giapha without public.users).
# Afterwards: records the password checksum in .db-state.json and lists ''-hash users in
# backend/.reports/empty-hash-users.csv (gitignored; never printed).
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"

[[ "$(psql_val giapha_raw "SELECT to_regclass('auth.users') IS NOT NULL")" == t ]] \
  || die "giapha_raw has no auth.users (run db:restore first)"

log "recreate giapha from template giapha_raw"
recreate_db giapha giapha_raw

log "apply transform.sql (single transaction)"
psql_db giapha <"$DB_SCRIPTS_DIR/transform.sql" 2>&1 | sed 's/^/  /' >&2
[[ "${PIPESTATUS[0]}" == 0 ]] || die "transform.sql failed (rolled back)"

# ---------------------------------------------------------------- gate evidence
CHK_RAW=$(psql_val giapha_raw "SELECT md5(string_agg(id::text||':'||coalesce(NULLIF(encrypted_password,''),''), ',' ORDER BY id)) FROM auth.users")
CHK_NEW=$(psql_val giapha "SELECT md5(string_agg(id::text||':'||coalesce(password_hash,''), ',' ORDER BY id)) FROM public.users")
[[ -n "$CHK_NEW" && "$CHK_RAW" == "$CHK_NEW" ]] || die "G-PW checksum mismatch after commit"
N_USERS=$(psql_val giapha "SELECT count(*) FROM public.users")
psql_val giapha_raw "COPY (SELECT id, email FROM auth.users WHERE encrypted_password = '' ORDER BY id) TO STDOUT WITH CSV HEADER" \
  >"$REPORTS_DIR/empty-hash-users.csv"
N_EMPTY=$(( $(wc -l <"$REPORTS_DIR/empty-hash-users.csv") - 1 ))
state_merge "{\"transformed_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"password_checksum\":\"$CHK_NEW\",\"password_gate\":{\"users\":$N_USERS,\"mismatches\":0,\"empty_hash_users\":$N_EMPTY}}"
log "G-PW PASS: users=$N_USERS empty-hash=$N_EMPTY (listed in .reports/empty-hash-users.csv); checksum stored"

# giapha was recreated, so re-mark the committed baseline as applied (step 1.4; never migrate dev).
if [[ -f "$BACKEND_DIR/prisma/migrations/0_baseline/migration.sql" ]]; then
  log "prisma migrate resolve --applied 0_baseline (giapha)"
  (cd "$BACKEND_DIR" && DATABASE_URL="postgresql://postgres:postgres@localhost:${POSTGRES_HOST_PORT:-5434}/giapha" \
    npx prisma migrate resolve --applied 0_baseline >/dev/null)
fi
log "done"
