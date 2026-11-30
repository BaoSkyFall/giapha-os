#!/usr/bin/env bash
# Replaces POSTGRES_DB with the contents of an archive. Leaves the API STOPPED; the caller
# starts it (rollback-release.sh, seed-from-dump.sh) or runs `docker compose ... up -d api`.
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

compose_cmd stop api
wait_for_postgres
compose_cmd exec -T postgres \
  dropdb -U "$POSTGRES_USER" --if-exists --force "$POSTGRES_DB"
compose_cmd exec -T postgres \
  createdb -U "$POSTGRES_USER" "$POSTGRES_DB"
# Database settings are not part of the archive: re-apply the iteration-7 search_path.
compose_cmd exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
  -c "ALTER DATABASE \"$POSTGRES_DB\" SET search_path = public, extensions"
compose_cmd exec -T postgres \
  pg_restore \
    -U "$POSTGRES_USER" \
    -d "$POSTGRES_DB" \
    --exit-on-error \
    --no-owner \
    --no-acl < "$backup_file"

echo "Restored database $POSTGRES_DB from $backup_file (api is stopped)"
