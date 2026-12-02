#!/usr/bin/env bash
# pg_dump -Fc of POSTGRES_DB into GIAPHA_BACKUP_DIR, validated; prints the backup path on stdout.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$REPO_DIR"

# shellcheck source=load-env.sh
. "$SCRIPT_DIR/load-env.sh"

mkdir -p "$GIAPHA_BACKUP_DIR"
chmod 700 "$GIAPHA_BACKUP_DIR"
wait_for_postgres

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_file="$GIAPHA_BACKUP_DIR/giapha-$timestamp.dump"

cleanup_invalid_backup() {
  if [ -f "$backup_file" ]; then
    rm -f "$backup_file"
  fi
}
trap cleanup_invalid_backup ERR

(
  umask 077
  compose_cmd exec -T postgres \
    pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$backup_file"
)

if [ ! -s "$backup_file" ]; then
  echo "Backup file is empty: $backup_file" >&2
  exit 1
fi

bash "$SCRIPT_DIR/validate-postgres-backup.sh" "$backup_file" >&2
trap - ERR
echo "$backup_file"
