# Shared helpers for backend/scripts/db/*.sh (sourced, not executed).
# All PostgreSQL client tools run INSIDE the docker-compose Postgres container, so no local
# psql/pg_restore is needed. Git Bash: disable MSYS path conversion for container paths.
set -euo pipefail
export MSYS_NO_PATHCONV=1

# `pwd -W` (Git Bash) yields C:/... paths that node/docker understand without MSYS conversion.
DB_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && { pwd -W 2>/dev/null || pwd; })"
BACKEND_DIR="$(cd "$DB_SCRIPTS_DIR/../.." && { pwd -W 2>/dev/null || pwd; })"
TMP_DIR="$BACKEND_DIR/.tmp/db"
REPORTS_DIR="$BACKEND_DIR/.reports"
STATE_FILE="$BACKEND_DIR/.db-state.json"
mkdir -p "$TMP_DIR" "$REPORTS_DIR"

# Load only the non-secret keys the shell scripts need from backend/.env.
if [[ -f "$BACKEND_DIR/.env" ]]; then
  while IFS='=' read -r key value; do
    case "$key" in
      PG_CONTAINER|GIAPHA_DUMP)
        if [[ -z "${!key:-}" ]]; then export "$key=${value%$'\r'}"; fi ;;
    esac
  done < <(grep -E '^(PG_CONTAINER|GIAPHA_DUMP)=' "$BACKEND_DIR/.env" || true)
fi
PGC="${PG_CONTAINER:-giapha-postgres}"
C_WORK=/tmp/giapha-db
# Read-only mount of the dump directory (docker-compose.yml).
C_DUMPS=/dumps

log() { printf '[%s] %s\n' "$(basename "$0")" "$*" >&2; }
die() { printf '[%s] ERROR: %s\n' "$(basename "$0")" "$*" >&2; exit 1; }

# psql_db <db> [psql args...]  (stdin is forwarded)
psql_db() {
  local db="$1"; shift
  docker exec -i "$PGC" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"
}
# psql_val <db> <sql> -> single unaligned value
psql_val() {
  docker exec -i "$PGC" psql -X -At -v ON_ERROR_STOP=1 -U postgres -d "$1" -c "$2"
}
in_container() { docker exec -i "$PGC" "$@"; }
# to_container <host-file> <container-path>: copy via stdin (no MSYS/Windows path issues).
to_container() { docker exec -i "$PGC" sh -c "cat > '$2'" <"$1"; }

docker inspect -f '{{.State.Health.Status}}' "$PGC" 2>/dev/null | grep -q healthy \
  || die "container $PGC is not running/healthy (run: docker compose up -d)"
in_container mkdir -p "$C_WORK"

# state_merge <json-object-literal>: shallow-merges keys into backend/.db-state.json.
state_merge() {
  node -e '
    const fs = require("fs"); const f = process.argv[1];
    let s = {}; try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    Object.assign(s, JSON.parse(process.argv[2]));
    fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n");
  ' "$STATE_FILE" "$1"
}

# set_search_path <db>: iteration 7 — every local DB resolves public, then extensions.
set_search_path() {
  psql_db postgres -c "ALTER DATABASE \"$1\" SET search_path = public, extensions;"
}

# create_prod_extensions <db>: D11 prod placement (pg_trgm/unaccent/vector in public,
# pgcrypto in extensions). Same statements as the 0_baseline header.
create_prod_extensions() {
  psql_db "$1" <<'SQL'
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
SQL
}

# recreate_db <name> [template]: drops (FORCE) and recreates a database, re-applying the
# search_path (database settings are not copied from a template).
recreate_db() {
  local name="$1" template="${2:-}"
  psql_db postgres -c "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE);"
  if [[ -n "$template" ]]; then
    # a template must have no other sessions
    psql_db postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$template' AND pid <> pg_backend_pid();" >/dev/null
    psql_db postgres -c "CREATE DATABASE \"$name\" TEMPLATE \"$template\";"
  else
    psql_db postgres -c "CREATE DATABASE \"$name\";"
  fi
  set_search_path "$name"
}

# container_dump_path <host-dump-file>: path of the dump inside the container. Uses the
# read-only /dumps mount when the file is there (same basename + size), else docker cp.
container_dump_path() {
  local host="$1" base size csize
  base="$(basename "$host")"; size=$(wc -c <"$host" | tr -d ' ')
  csize=$(in_container sh -c "wc -c < '$C_DUMPS/$base' 2>/dev/null" | tr -d ' \r' || true)
  if [[ "$csize" == "$size" ]]; then
    printf '%s/%s' "$C_DUMPS" "$base"
  else
    to_container "$host" "$C_WORK/source.dump"
    printf '%s/source.dump' "$C_WORK"
  fi
}
