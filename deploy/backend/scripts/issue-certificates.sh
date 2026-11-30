#!/usr/bin/env bash
# Idempotent Let's Encrypt (HTTP-01, webroot) for API_DOMAIN + LOGS_DOMAIN in ONE certificate
# named giapha-backend. Skips issuance when the certificate exists, covers both names and is valid
# for more than RENEW_BEFORE_DAYS. Uses `certonly`, so certbot never edits nginx files; the site
# is (re)rendered by install-nginx.sh. First issuance: the DNS records must be DNS-only
# (grey cloud) so Let's Encrypt reaches this host; turn the Cloudflare proxy on afterwards.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

API_DOMAIN="${API_DOMAIN:-api.tocphamphu.com}"
LOGS_DOMAIN="${LOGS_DOMAIN:-logs.tocphamphu.com}"
ACME_ROOT="${ACME_ROOT:-/var/www/giapha-backend-acme}"
CERT_NAME="${CERT_NAME:-giapha-backend}"
RENEW_BEFORE_DAYS="${RENEW_BEFORE_DAYS:-30}"
cert_file="/etc/letsencrypt/live/$CERT_NAME/fullchain.pem"

cert_is_current() {
  sudo test -f "$cert_file" || return 1
  sudo openssl x509 -in "$cert_file" -noout -checkend "$((RENEW_BEFORE_DAYS * 86400))" >/dev/null || return 1
  local sans
  sans="$(sudo openssl x509 -in "$cert_file" -noout -text | grep -o 'DNS:[^,[:space:]]*' || true)"
  grep -qx "DNS:$API_DOMAIN" <<<"$sans" && grep -qx "DNS:$LOGS_DOMAIN" <<<"$sans"
}

if cert_is_current; then
  echo "Certificate $CERT_NAME is present, covers $API_DOMAIN + $LOGS_DOMAIN and is valid > $RENEW_BEFORE_DAYS days; skipping issuance."
else
  if [ -z "${CERTBOT_EMAIL:-}" ]; then
    echo "CERTBOT_EMAIL is required to issue the certificate" >&2
    exit 1
  fi
  if ! command -v certbot >/dev/null 2>&1; then
    echo "certbot is not installed on this server" >&2
    exit 1
  fi
  sudo install -d -m 755 "$ACME_ROOT"
  # The HTTP-only site (install-nginx.sh) serves $ACME_ROOT on port 80 for both names.
  sudo certbot certonly \
    --webroot -w "$ACME_ROOT" \
    --cert-name "$CERT_NAME" \
    --non-interactive \
    --agree-tos \
    --email "$CERTBOT_EMAIL" \
    --keep-until-expiring \
    --expand \
    --deploy-hook "systemctl reload nginx" \
    -d "$API_DOMAIN" \
    -d "$LOGS_DOMAIN"
fi

# Switch/keep the site on the HTTPS template (no-op when already rendered).
bash "$SCRIPT_DIR/install-nginx.sh"

deploy_status="$(cat "${GIAPHA_APP_DIR:-/srv/giapha/backend}/deploy-status" 2>/dev/null || true)"

# Authoritative check: through this host's nginx + certificate, without depending on the
# public path (Oracle NAT hairpin / Cloudflare). Before the one-time seed the api is
# intentionally stopped, so only the TLS handshake is required then.
local_ok=false
for _attempt in $(seq 1 10); do
  code="$(curl -sS -o /dev/null -w '%{http_code}' --resolve "$API_DOMAIN:443:127.0.0.1" \
    "https://$API_DOMAIN/v1/health" || true)"
  if [ "$code" = "200" ] || { [ "$deploy_status" = "awaiting-seed" ] && [ "$code" != "000" ]; }; then
    local_ok=true
    break
  fi
  sleep 3
done
if [ "$local_ok" != "true" ]; then
  echo "Local HTTPS check failed: https://$API_DOMAIN/v1/health via 127.0.0.1 (last HTTP code: ${code:-none})" >&2
  exit 1
fi
echo "Local HTTPS check passed (HTTP $code, deploy status: ${deploy_status:-unknown})."

code="$(curl -sS -o /dev/null -w '%{http_code}' --resolve "$LOGS_DOMAIN:443:127.0.0.1" \
  "https://$LOGS_DOMAIN/" || true)"
if [ "$code" = "401" ]; then
  echo "Dozzle auth challenge verified."
else
  echo "Dozzle did not return an unauthenticated 401 challenge (HTTP $code)" >&2
  exit 1
fi

# Public path: informational only.
if curl -fsS -o /dev/null --max-time 15 "https://$API_DOMAIN/v1/health"; then
  echo "Public HTTPS health check passed: https://$API_DOMAIN/v1/health"
else
  echo "::warning title=Public health check::https://$API_DOMAIN/v1/health not reachable from the server (NAT hairpin, DNS or Cloudflare?); local check passed"
fi
