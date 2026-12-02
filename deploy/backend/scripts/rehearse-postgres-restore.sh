#!/usr/bin/env bash
# Restores an archive into a disposable database and checks that every public table in the
# archive came back. An archive of an empty database (first deploy) passes with 0 tables.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 /path/to/backup.dump" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
backup_file="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
cd "$REPO_DIR"

# shellcheck source=load-env.sh
. "$SCRIPT_DIR/load-env.sh"

bash "$SCRIPT_DIR/validate-postgres-backup.sh" "$backup_file"

rehearsal_db="giapha_restore_check_$(date -u +%Y%m%d%H%M%S)_$$"

cleanup() {
  compose_cmd exec -T postgres \
    dropdb -U "$POSTGRES_USER" --if-exists --force "$rehearsal_db" >/dev/null 2>&1 || true
}
trap cleanup EXIT

expected_tables="$(
  compose_cmd exec -T postgres pg_restore -U "$POSTGRES_USER" --list < "$backup_file" \
    | grep -Ec '^[0-9]+; [0-9]+ [0-9]+ TABLE public ' || true
)"

compose_cmd exec -T postgres createdb -U "$POSTGRES_USER" "$rehearsal_db"
compose_cmd exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
  -c "ALTER DATABASE \"$rehearsal_db\" SET search_path = public, extensions"

compose_cmd exec -T postgres \
  pg_restore \
    -U "$POSTGRES_USER" \
    -d "$rehearsal_db" \
    --exit-on-error \
    --no-owner \
    --no-acl < "$backup_file"

public_table_count="$(
  compose_cmd exec -T postgres \
    psql -X -U "$POSTGRES_USER" -d "$rehearsal_db" -Atqc \
      "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = 'public'"
)"
public_table_count="${public_table_count//[[:space:]]/}"

if [ "$public_table_count" != "$expected_tables" ]; then
  echo "Restore rehearsal mismatch: archive has $expected_tables public tables, restored $public_table_count" >&2
  exit 1
fi

if [ "$public_table_count" = "0" ]; then
  echo "Restore rehearsal passed (empty database archive, 0 public tables: expected on first deploy)."
else
  echo "Restore rehearsal passed with $public_table_count public tables."
fi
