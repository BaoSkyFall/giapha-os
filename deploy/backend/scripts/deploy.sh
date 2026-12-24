#!/usr/bin/env bash
# Production deploy (run from the active release dir, see .github/workflows/backend-deploy.yml):
# config -> images tagged GIT_SHA (loaded by the workflow, built here if missing) -> up postgres -> backup + validate + restore rehearsal
# -> migrate deploy + status -> [awaiting seed? stop here] -> up api dozzle -> verify
# (on failure: restart the previous release's api image) -> prune old backups.
# There is no bootstrap/seed step: the initial data load is the one-time seed-from-dump.sh.
#
# Exit 0 + GIAPHA_DEPLOY_STATUS=deployed       api verified
# Exit 0 + GIAPHA_DEPLOY_STATUS=awaiting-seed  schema migrated, persons empty, api NOT started
# Exit 1                                       failure (api restarted on the previous tag if any)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$REPO_DIR"

# shellcheck source=load-env.sh
. "$SCRIPT_DIR/load-env.sh"

KEEP_BACKUPS="${KEEP_BACKUPS:-14}"

if [ "${NODE_ENV:-}" != "production" ]; then
  echo "NODE_ENV must be production for deploy" >&2
  exit 1
fi

# The tag running before this deploy (the workflow writes current-sha only after success).
previous_sha="$(cat "$GIAPHA_APP_DIR/current-sha" 2>/dev/null || true)"
echo "Deploying image tag $GIT_SHA (previous: ${previous_sha:-none})"

# Stable (not per-release) copy of the postgres first-start init scripts.
install -d -m 755 "$GIAPHA_APP_DIR/postgres-init"
install -m 644 "$REPO_DIR"/deploy/backend/postgres/init/*.sql "$GIAPHA_APP_DIR/postgres-init/"

compose_cmd config >/dev/null
if ! docker image inspect "giapha-backend-api:$GIT_SHA" "giapha-backend-migrate:$GIT_SHA" >/dev/null 2>&1; then
  echo "Images of $GIT_SHA were not loaded; building them here (slow)"
  compose_cmd build api migrate
fi
compose_cmd up -d postgres

backup_record="$(mktemp)"
trap 'rm -f "$backup_record"' EXIT
bash "$SCRIPT_DIR/backup-postgres.sh" > "$backup_record"
backup_file="$(cat "$backup_record")"
echo "Created and validated backup: $backup_file"
bash "$SCRIPT_DIR/rehearse-postgres-restore.sh" "$backup_file"

compose_cmd run --rm migrate giapha-backend migrate deploy
compose_cmd run --rm migrate giapha-backend migrate status

persons_rows="$(persons_row_count)"
if [ "$persons_rows" = "0" ]; then
  # First run, before the one-time data load: never serve an empty family tree.
  compose_cmd stop api >/dev/null 2>&1 || true
  compose_cmd up -d dozzle
  echo "Database has no persons yet: api NOT started."
  echo "Next step: bash deploy/backend/scripts/seed-from-dump.sh --password-checksum <md5> <dump> (see deploy/backend/README.md)"
  write_deploy_status awaiting-seed
  exit 0
fi

compose_cmd up -d api dozzle
if ! bash "$SCRIPT_DIR/verify.sh"; then
  echo "Verification of $GIT_SHA FAILED." >&2
  if [[ "$previous_sha" =~ ^[0-9a-f]{40}$ ]] && [ "$previous_sha" != "$GIT_SHA" ] \
    && docker image inspect "giapha-backend-api:$previous_sha" >/dev/null 2>&1; then
    echo "Restarting the previous api image giapha-backend-api:$previous_sha" >&2
    GIT_SHA="$previous_sha" compose_cmd up -d --no-build api || true
    GIT_SHA="$previous_sha" bash "$SCRIPT_DIR/verify.sh" >&2 || echo "Previous api image failed verification too" >&2
  else
    echo "No previous api image to restart; api left as is." >&2
  fi
  echo "Migrations of $GIT_SHA may already be applied. Pre-migration backup for a DB rollback:" >&2
  echo "  $backup_file  (bash deploy/backend/scripts/rollback-release.sh <sha> <backup>)" >&2
  write_deploy_status failed
  exit 1
fi

# Retention: keep the newest KEEP_BACKUPS automatic backups.
find "$GIAPHA_BACKUP_DIR" -maxdepth 1 -type f -name 'giapha-*.dump' -printf '%T@ %p\n' \
  | sort -rn | tail -n "+$((KEEP_BACKUPS + 1))" | cut -d' ' -f2- \
  | while IFS= read -r old_backup; do
      rm -f -- "$old_backup"
      echo "Pruned old backup: $old_backup"
    done

write_deploy_status deployed
