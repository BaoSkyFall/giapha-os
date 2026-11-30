#!/usr/bin/env bash
# Rolls back to a retained release AND the database archive taken before the bad deploy.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <release-sha> /path/to/backup.dump" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
backup_file="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
cd "$REPO_DIR"

# shellcheck source=load-env.sh
. "$SCRIPT_DIR/load-env.sh"

release_sha="$1"
releases_dir="$GIAPHA_APP_DIR/releases"
release_dir="$releases_dir/$release_sha"
repo_link="$GIAPHA_APP_DIR/repo"

if ! [[ "$release_sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Release SHA must be a full 40-character commit hash" >&2
  exit 1
fi

if [ ! -d "$release_dir" ]; then
  echo "Retained release not found: $release_dir" >&2
  exit 1
fi

bash "$SCRIPT_DIR/validate-postgres-backup.sh" "$backup_file"

(
  flock -x 200

  current_sha="$(cat "$GIAPHA_APP_DIR/current-sha" 2>/dev/null || true)"
  next_link="$GIAPHA_APP_DIR/.repo-rollback-$$"
  trap 'rm -f "$next_link"' EXIT

  # The restore script leaves the API stopped; the retained release is activated only afterward.
  bash "$SCRIPT_DIR/restore-postgres.sh" "$backup_file"

  ln -s "$release_dir" "$next_link"
  mv -Tf "$next_link" "$repo_link"

  cd "$repo_link"
  # Images are tagged per commit: reuse giapha-backend-api:<sha> when retained, else rebuild.
  export GIT_SHA="$release_sha"
  if ! docker image inspect "giapha-backend-api:$release_sha" >/dev/null 2>&1; then
    docker compose -f "$GIAPHA_COMPOSE_FILE" build api migrate
  fi
  docker compose -f "$GIAPHA_COMPOSE_FILE" up -d --no-build api dozzle
  bash "$repo_link/deploy/backend/scripts/verify.sh"
  printf '%s\n' deployed > "$GIAPHA_APP_DIR/deploy-status"

  if [[ "$current_sha" =~ ^[0-9a-f]{40}$ ]] && [ "$current_sha" != "$release_sha" ]; then
    printf '%s\n' "$current_sha" > "$GIAPHA_APP_DIR/previous-sha"
  fi
  printf '%s\n' "$release_sha" > "$GIAPHA_APP_DIR/current-sha"
) 200>"$GIAPHA_APP_DIR/deploy.lock"

echo "Rollback activated retained release $release_sha"
