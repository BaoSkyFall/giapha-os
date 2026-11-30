#!/usr/bin/env bash
# Sourced by the other deploy scripts: resolves GIAPHA_* paths, loads runtime/.env and fails
# fast on missing or unsafe production values (mirrors backend/src/config/env.ts).
set -euo pipefail

GIAPHA_APP_DIR="${GIAPHA_APP_DIR:-/srv/giapha/backend}"
GIAPHA_RUNTIME_DIR="${GIAPHA_RUNTIME_DIR:-$GIAPHA_APP_DIR/runtime}"
GIAPHA_BACKUP_DIR="${GIAPHA_BACKUP_DIR:-$GIAPHA_APP_DIR/backups/postgres}"
GIAPHA_COMPOSE_FILE="${GIAPHA_COMPOSE_FILE:-deploy/backend/docker-compose.yml}"
# Image tag of api/migrate (compose: giapha-backend-api:${GIT_SHA}). The workflow exports the
# commit being deployed; manual runs default to the active release.
GIT_SHA="${GIT_SHA:-$(cat "$GIAPHA_APP_DIR/current-sha" 2>/dev/null || echo local)}"

if [ ! -f "$GIAPHA_RUNTIME_DIR/.env" ]; then
  echo "Missing runtime env: $GIAPHA_RUNTIME_DIR/.env" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
. "$GIAPHA_RUNTIME_DIR/.env"
set +a

required_vars=(
  NODE_ENV
  DATABASE_URL
  FRONTEND_ORIGIN
  JWT_ACCESS_SECRET
  CHAT_GRANT_SECRET
  OTP_CODE_SALT
  POSTGRES_DB
  POSTGRES_USER
  POSTGRES_PASSWORD
)

for var_name in "${required_vars[@]}"; do
  if [ -z "${!var_name:-}" ]; then
    echo "Missing required runtime env: $var_name" >&2
    exit 1
  fi
done

for var_name in JWT_ACCESS_SECRET CHAT_GRANT_SECRET; do
  secret_value="${!var_name}"
  if [ "${#secret_value}" -lt 32 ]; then
    echo "$var_name must be at least 32 characters" >&2
    exit 1
  fi
done
unset secret_value

if [ "$NODE_ENV" = "production" ]; then
  # Stub OTP accepts a fixed code for any phone: never in production.
  if [ "${OTP_GATEWAY_MODE:-stub}" != "live" ]; then
    echo "OTP_GATEWAY_MODE must be live in production" >&2
    exit 1
  fi
  if [ -z "${OTP_GATEWAY_API_KEY:-}" ] && [ -z "${SPEEDSMS_ACCESS_TOKEN:-}" ]; then
    echo "OTP_GATEWAY_API_KEY (or SPEEDSMS_ACCESS_TOKEN) is required when OTP_GATEWAY_MODE=live" >&2
    exit 1
  fi
  if [ "${COOKIE_SECURE:-false}" != "true" ]; then
    echo "COOKIE_SECURE must be true in production" >&2
    exit 1
  fi
  # Gates the x-giapha-client-ip header (per-client rate limits); same value in Vercel.
  edge_secret="${EDGE_SHARED_SECRET:-}"
  if [ "${#edge_secret}" -lt 32 ]; then
    echo "EDGE_SHARED_SECRET (>= 32 characters) is required in production" >&2
    exit 1
  fi
  unset edge_secret
fi

if [ "${MEDIA_DRIVER:-fake}" = "cloudinary" ] && [ -z "${CLOUDINARY_URL:-}" ]; then
  echo "CLOUDINARY_URL is required when MEDIA_DRIVER=cloudinary" >&2
  exit 1
fi

if [ "${AI_RELOAD_ENABLED:-true}" = "true" ] && [ -z "${AI_ADMIN_API_KEY:-}" ]; then
  echo "Warning: AI_RELOAD_ENABLED=true without AI_ADMIN_API_KEY; reload notifications are disabled" >&2
fi

if [ "${APPROVAL_SMS_ENABLED:-false}" = "true" ]; then
  for var_name in APPROVAL_SMS_ENDPOINT APPROVAL_SMS_API_KEY; do
    if [ -z "${!var_name:-}" ]; then
      echo "Missing required env while APPROVAL_SMS_ENABLED=true: $var_name" >&2
      exit 1
    fi
  done
fi

export GIAPHA_APP_DIR
export GIAPHA_RUNTIME_DIR
export GIAPHA_BACKUP_DIR
export GIAPHA_COMPOSE_FILE
export GIT_SHA

# compose_cmd <args...>: docker compose against the production stack.
compose_cmd() {
  docker compose -f "$GIAPHA_COMPOSE_FILE" "$@"
}

# wait_for_postgres: `up -d postgres` may recreate the container; wait until it accepts connections.
wait_for_postgres() {
  local _attempt
  for _attempt in $(seq 1 60); do
    # TCP (not the socket): during first-start initdb postgres only listens on the socket.
    if compose_cmd exec -T postgres pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "Postgres did not become ready in time" >&2
  return 1
}

# db_val <sql>: single unaligned value from POSTGRES_DB.
db_val() {
  compose_cmd exec -T postgres \
    psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1" | tr -d '[:space:]'
}

# persons_row_count: rows in public.persons, 0 when the table does not exist yet.
persons_row_count() {
  if [ "$(db_val "SELECT to_regclass('public.persons') IS NOT NULL")" = "t" ]; then
    db_val "SELECT count(*) FROM public.persons"
  else
    echo 0
  fi
}

# write_deploy_status <status>: read by the workflow (and issue-certificates.sh).
write_deploy_status() {
  printf '%s\n' "$1" > "$GIAPHA_APP_DIR/deploy-status"
  echo "GIAPHA_DEPLOY_STATUS=$1"
}
