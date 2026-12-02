#!/usr/bin/env bash
# Installs/refreshes ONLY the giapha-backend nginx site (shared host: other sites are never
# touched). Renders the HTTPS template once the certificate exists, the HTTP-only template before.
# On `nginx -t` failure the previous site file is restored and nginx is not reloaded.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NGINX_SRC_DIR="$SCRIPT_DIR/../nginx"

API_DOMAIN="${API_DOMAIN:-api.tocphamphu.com}"
LOGS_DOMAIN="${LOGS_DOMAIN:-logs.tocphamphu.com}"
API_UPSTREAM="${API_UPSTREAM:-http://127.0.0.1:4310}"
DOZZLE_UPSTREAM="${DOZZLE_UPSTREAM:-http://127.0.0.1:8095}"
HTPASSWD_FILE="${HTPASSWD_FILE:-/etc/nginx/.giapha-backend-dozzle.htpasswd}"
SITE_NAME="giapha-backend"
SITE_FILE="${SITE_FILE:-/etc/nginx/sites-available/$SITE_NAME}"
SITE_LINK="/etc/nginx/sites-enabled/$SITE_NAME"
REALIP_SNIPPET="${REALIP_SNIPPET:-/etc/nginx/snippets/giapha-backend-cloudflare-realip.conf}"
ACME_ROOT="${ACME_ROOT:-/var/www/giapha-backend-acme}"
CERT_NAME="${CERT_NAME:-giapha-backend}"

if [ -z "${DOZZLE_BASIC_AUTH_USER:-}" ] || [ -z "${DOZZLE_BASIC_AUTH_PASSWORD:-}" ]; then
  echo "DOZZLE_BASIC_AUTH_USER and DOZZLE_BASIC_AUTH_PASSWORD are required" >&2
  exit 1
fi

if sudo test -f "/etc/letsencrypt/live/$CERT_NAME/fullchain.pem"; then
  template="$NGINX_SRC_DIR/giapha-backend.https.conf.template"
  mode="https"
else
  template="$NGINX_SRC_DIR/giapha-backend.http.conf.template"
  mode="http"
fi

tmp_file="$(mktemp)"
tmp_htpasswd="$(umask 077 && mktemp)"
trap 'rm -f "$tmp_file" "$tmp_htpasswd"' EXIT

hash="$(printf '%s\n' "$DOZZLE_BASIC_AUTH_PASSWORD" | openssl passwd -apr1 -stdin)"
(
  umask 077
  printf '%s:%s\n' "$DOZZLE_BASIC_AUTH_USER" "$hash" > "$tmp_htpasswd"
)
sudo install -m 640 -o root -g www-data "$tmp_htpasswd" "$HTPASSWD_FILE"

sudo install -d -m 755 "$ACME_ROOT" "$(dirname "$REALIP_SNIPPET")"
sudo install -m 644 "$NGINX_SRC_DIR/cloudflare-realip.conf" "$REALIP_SNIPPET"
sed \
  -e "s#__API_DOMAIN__#$API_DOMAIN#g" \
  -e "s#__LOGS_DOMAIN__#$LOGS_DOMAIN#g" \
  -e "s#__API_UPSTREAM__#$API_UPSTREAM#g" \
  -e "s#__DOZZLE_UPSTREAM__#$DOZZLE_UPSTREAM#g" \
  -e "s#__HTPASSWD_FILE__#$HTPASSWD_FILE#g" \
  -e "s#__REALIP_SNIPPET__#$REALIP_SNIPPET#g" \
  -e "s#__ACME_ROOT__#$ACME_ROOT#g" \
  -e "s#__CERT_NAME__#$CERT_NAME#g" \
  "$template" > "$tmp_file"

if grep -q '__[A-Z_]*__' "$tmp_file"; then
  echo "Unrendered placeholder in nginx template: $(grep -o '__[A-Z_]*__' "$tmp_file" | sort -u | tr '\n' ' ')" >&2
  exit 1
fi

backup_file=""
if sudo test -f "$SITE_FILE"; then
  if sudo cmp -s "$tmp_file" "$SITE_FILE" && [ -L "$SITE_LINK" ]; then
    echo "nginx site unchanged ($mode): $SITE_FILE"
    exit 0
  fi
  backup_file="$SITE_FILE.pre-giapha-$(date -u +%Y%m%dT%H%M%SZ)"
  sudo cp "$SITE_FILE" "$backup_file"
fi

had_link=false
[ -L "$SITE_LINK" ] && had_link=true

sudo install -m 644 "$tmp_file" "$SITE_FILE"
sudo ln -sfn "$SITE_FILE" "$SITE_LINK"

if ! sudo nginx -t; then
  echo "nginx -t failed; restoring the previous giapha-backend site (other sites untouched)" >&2
  if [ -n "$backup_file" ]; then
    sudo cp "$backup_file" "$SITE_FILE"
  else
    sudo rm -f "$SITE_FILE"
  fi
  if [ "$had_link" != "true" ]; then
    sudo rm -f "$SITE_LINK"
  fi
  exit 1
fi

sudo systemctl reload nginx
echo "Installed nginx site ($mode): $SITE_FILE"
