#!/usr/bin/env bash
# ONE-TIME initial data load of the production database from the locally transformed `giapha`
# DB (pg_dump -Fc; it already contains _prisma_migrations, users with byte-identical password
# hashes, and documents).
#
#   seed-from-dump.sh [--force] [--password-checksum <md5>] /path/to/giapha-transformed.dump
#
# The expected password checksum can also be given as EXPECTED_PASSWORD_CHECKSUM. It is the
# `password_checksum` recorded locally by `npm run db:password-gate` (backend/.db-state.json):
#   md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) over public.users
#
# Refuses to run when public.persons already has rows, unless --force. A validated safety backup
# of the current database is always taken first.
set -euo pipefail

usage() {
  echo "Usage: $0 [--force] [--password-checksum <md5>] /path/to/transformed.dump" >&2
  exit 1
}

force=false
expected_checksum="${EXPECTED_PASSWORD_CHECKSUM:-}"
dump_arg=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --force) force=true; shift ;;
    --password-checksum)
      [ "$#" -ge 2 ] || usage
      expected_checksum="$2"; shift 2 ;;
    --password-checksum=*) expected_checksum="${1#*=}"; shift ;;
    -h|--help) usage ;;
    -*) echo "Unknown option: $1" >&2; usage ;;
    *) [ -z "$dump_arg" ] || usage; dump_arg="$1"; shift ;;
  esac
done
[ -n "$dump_arg" ] || usage

if ! [[ "$expected_checksum" =~ ^[0-9a-f]{32}$ ]]; then
  echo "An expected password checksum (32 hex chars) is required: --password-checksum or EXPECTED_PASSWORD_CHECKSUM" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
dump_file="$(cd "$(dirname "$dump_arg")" && pwd)/$(basename "$dump_arg")"
cd "$REPO_DIR"

# shellcheck source=load-env.sh
. "$SCRIPT_DIR/load-env.sh"

bash "$SCRIPT_DIR/validate-postgres-backup.sh" "$dump_file"

# 0_baseline in the dump must be the exact migration in this release (Prisma stores the sha256
# of migration.sql). Checked on the archive, before anything is touched.
baseline_file="$REPO_DIR/backend/prisma/migrations/0_baseline/migration.sql"
repo_checksum="$(sha256sum "$baseline_file" | awk '{print $1}')"

compose_cmd up -d postgres
wait_for_postgres

dump_checksum="$(
  compose_cmd exec -T postgres pg_restore --data-only --table=_prisma_migrations -f - < "$dump_file" \
    | awk -F'\t' '$4 == "0_baseline" { print $2 }' | head -n 1
)"
if [ -z "$dump_checksum" ]; then
  echo "The dump has no 0_baseline row in _prisma_migrations" >&2
  exit 1
fi
if [ "$dump_checksum" != "$repo_checksum" ]; then
  echo "0_baseline checksum mismatch: dump=$dump_checksum repo=$repo_checksum ($baseline_file)" >&2
  exit 1
fi
echo "0_baseline checksum matches the repo migration ($repo_checksum)."

persons_rows="$(persons_row_count)"
if [ "$persons_rows" != "0" ] && [ "$force" != "true" ]; then
  echo "Refusing to seed: $POSTGRES_DB.public.persons already has $persons_rows rows (use --force to replace it)" >&2
  exit 1
fi

backup_record="$(mktemp)"
trap 'rm -f "$backup_record"' EXIT
bash "$SCRIPT_DIR/backup-postgres.sh" > "$backup_record"
safety_backup="$(cat "$backup_record")"
echo "Safety backup of the current database: $safety_backup"

on_error() {
  echo "Seed FAILED. The api is stopped. To return to the previous state run:" >&2
  echo "  bash $SCRIPT_DIR/restore-postgres.sh $safety_backup && docker compose -f $GIAPHA_COMPOSE_FILE up -d api" >&2
}
trap on_error ERR

# Stops api, drops + recreates POSTGRES_DB (search_path re-applied), pg_restore --exit-on-error
# --no-owner --no-acl.
bash "$SCRIPT_DIR/restore-postgres.sh" "$dump_file"

baseline_applied="$(db_val "SELECT count(*) FROM public._prisma_migrations WHERE migration_name = '0_baseline' AND checksum = '$repo_checksum' AND finished_at IS NOT NULL AND rolled_back_at IS NULL")"
if [ "$baseline_applied" != "1" ]; then
  echo "0_baseline is not recorded as applied (with the repo checksum) in the restored _prisma_migrations" >&2
  false
fi
# Applies any migration newer than the dump, then must report the schema up to date.
compose_cmd run --rm migrate npx prisma migrate deploy
compose_cmd run --rm migrate npx prisma migrate status

users_count="$(db_val "SELECT count(*) FROM public.users")"
actual_checksum="$(db_val "SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) FROM public.users")"
if [ "$actual_checksum" != "$expected_checksum" ]; then
  echo "Password checksum MISMATCH after restore (users=$users_count): hashes differ from the local transform" >&2
  false
fi
echo "Password checksum matches (users=$users_count)."

persons_rows="$(db_val "SELECT count(*) FROM public.persons")"
documents_rows="$(db_val "SELECT count(*) FROM public.documents")"
echo "Restored rows: persons=$persons_rows users=$users_count documents=$documents_rows"

compose_cmd up -d api dozzle
bash "$SCRIPT_DIR/verify.sh"
trap - ERR
write_deploy_status deployed
echo "Seed from $dump_file completed."
