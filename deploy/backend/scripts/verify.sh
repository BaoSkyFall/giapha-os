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

if compose_cmd port postgres 5432 >/dev/null 2>&1; then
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
