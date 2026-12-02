#!/usr/bin/env bash
# Post-deploy checks: loopback-only binds for 4310/8095, postgres unpublished, then the API
# health endpoint.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$REPO_DIR"

# shellcheck source=load-env.sh
. "$SCRIPT_DIR/load-env.sh"

api_port="${API_HOST_PORT:-4310}"
dozzle_port="${DOZZLE_HOST_PORT:-8095}"

compose_cmd ps

if ss -ltnH | awk '{print $4}' | grep -Ev '^(127\.0\.0\.1|\[::1\]):' \
  | grep -E ":(${api_port}|${dozzle_port})$"; then
  echo "API or Dozzle is bound to a non-loopback address; expected 127.0.0.1 only" >&2
  exit 1
fi

# `docker compose port` exits 0 even when nothing is published (prints "invalid IP:0"),
# so inspect the container's host bindings instead.
pg_container="$(compose_cmd ps -q postgres 2>/dev/null | head -n1)"
pg_published=""
if [ -n "$pg_container" ]; then
  pg_published="$(docker inspect "$pg_container" \
    --format '{{range $p, $b := .NetworkSettings.Ports}}{{if $b}}{{$p}} {{end}}{{end}}' 2>/dev/null || true)"
fi
if [ -n "${pg_published// /}" ]; then
  echo "Postgres is published to the host; it must stay on the compose network only" >&2
  exit 1
fi

for attempt in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${api_port}/v1/health" >/dev/null; then
    echo "Local backend health check passed (attempt $attempt)."
    exit 0
  fi
  sleep 2
done

echo "Local backend health check failed after retries" >&2
compose_cmd logs --tail=100 api >&2
exit 1
