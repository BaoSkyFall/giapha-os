#!/usr/bin/env bash
# db:schema-diff — giapha_empty := fresh DB + `prisma migrate deploy` (0_baseline), then compares
# the normalized `pg_dump -s` of giapha vs giapha_empty, plus extension placement and the
# database search_path. Exit 0 and no output diff == empty.
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
cd "$BACKEND_DIR"
[[ -f prisma/migrations/0_baseline/migration.sql ]] || die "no 0_baseline (run db:baseline)"

recreate_db giapha_empty
log "prisma migrate deploy -> giapha_empty"
DATABASE_URL="postgresql://postgres:postgres@localhost:${POSTGRES_HOST_PORT:-5434}/giapha_empty" \
  npx prisma migrate deploy >&2

dump_norm() {
  in_container pg_dump -s --no-owner --no-acl -n public -n extensions -T public._prisma_migrations \
    -U postgres "$1" | bash "$DB_SCRIPTS_DIR/schema-normalize.sh"
}
meta() {
  psql_val "$1" "SELECT string_agg(extname || '@' || extnamespace::regnamespace::text, ',' ORDER BY extname) FROM pg_extension"
  psql_val postgres "SELECT array_to_string(s.setconfig, ',') FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = '$1' AND s.setrole = 0"
}
dump_norm giapha >"$TMP_DIR/schema.giapha.sql"
dump_norm giapha_empty >"$TMP_DIR/schema.giapha_empty.sql"
meta giapha >>"$TMP_DIR/schema.giapha.sql"
meta giapha_empty >>"$TMP_DIR/schema.giapha_empty.sql"
if diff -u "$TMP_DIR/schema.giapha.sql" "$TMP_DIR/schema.giapha_empty.sql" >"$TMP_DIR/schema.diff"; then
  log "schema diff EMPTY ($(wc -l <"$TMP_DIR/schema.giapha.sql" | tr -d ' ') normalized lines; $(tail -2 "$TMP_DIR/schema.giapha.sql" | paste -sd'|'))"
else
  cat "$TMP_DIR/schema.diff"
  die "schema diff NOT empty (see .tmp/db/schema.diff)"
fi
