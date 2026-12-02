#!/usr/bin/env bash
# Validates a pg_dump -Fc archive with `pg_restore --list` (inside the postgres container).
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

if [ ! -s "$backup_file" ]; then
  echo "Backup file missing or empty: $backup_file" >&2
  exit 1
fi

archive_list="$(mktemp)"
trap 'rm -f "$archive_list"' EXIT

compose_cmd exec -T postgres \
  pg_restore -U "$POSTGRES_USER" --list < "$backup_file" > "$archive_list"

if [ ! -s "$archive_list" ]; then
  echo "Backup archive has an empty object list: $backup_file" >&2
  exit 1
fi

if ! grep -Eq '[[:space:]](SCHEMA|EXTENSION|TABLE|TABLE DATA|SEQUENCE)[[:space:]]' "$archive_list"; then
  echo "Backup archive contains no restorable schema objects: $backup_file" >&2
  exit 1
fi

archive_hash="$(sha256sum "$backup_file" | awk '{print $1}')"
archive_entries="$(grep -Ec '^[0-9]+;' "$archive_list")"

echo "Validated PostgreSQL archive: $backup_file"
echo "SHA256: $archive_hash"
echo "Archive entries: $archive_entries"
