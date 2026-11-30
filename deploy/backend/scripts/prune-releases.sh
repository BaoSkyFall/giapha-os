#!/usr/bin/env bash
# Retention after a successful deploy: keep the newest KEEP_RELEASES release dirs (always
# including current-sha / previous-sha) and only the api/migrate images of kept releases.
# Backups are pruned by deploy.sh (KEEP_BACKUPS, default 14).
set -euo pipefail

GIAPHA_APP_DIR="${GIAPHA_APP_DIR:-/srv/giapha/backend}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
releases_dir="$GIAPHA_APP_DIR/releases"

current_sha="$(cat "$GIAPHA_APP_DIR/current-sha" 2>/dev/null || true)"
previous_sha="$(cat "$GIAPHA_APP_DIR/previous-sha" 2>/dev/null || true)"
active_target="$(readlink -f "$GIAPHA_APP_DIR/repo" 2>/dev/null || true)"

mapfile -t releases < <(
  find "$releases_dir" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%T@ %f\n' \
    | sort -rn | cut -d' ' -f2-
)

declare -A keep=()
[ -n "$current_sha" ] && keep["$current_sha"]=1
[ -n "$previous_sha" ] && keep["$previous_sha"]=1
for name in "${releases[@]:0:$KEEP_RELEASES}"; do
  keep["$name"]=1
done

for name in "${releases[@]}"; do
  if [ -z "${keep[$name]:-}" ] && [ "$releases_dir/$name" != "$active_target" ]; then
    rm -rf -- "${releases_dir:?}/$name"
    echo "Pruned release: $name"
  fi
done

for repo in giapha-backend-api giapha-backend-migrate; do
  docker image ls "$repo" --format '{{.Tag}}' | while IFS= read -r tag; do
    if [[ "$tag" =~ ^[0-9a-f]{40}$ ]] && [ -z "${keep[$tag]:-}" ]; then
      docker image rm "$repo:$tag" >/dev/null 2>&1 && echo "Pruned image: $repo:$tag" || true
    fi
  done
done
