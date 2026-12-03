#!/usr/bin/env bash
set -Eeuo pipefail

# Publish the app over HTTPS on your own domain with a Cloudflare Tunnel.
# The token is read without echo and stored only in .env (mode 600).
if [[ $# -ne 1 || ! "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; then
  echo "Használat: sudo bash scripts/setup-https-tunnel.sh <domain>" >&2
  echo "Példa: sudo bash scripts/setup-https-tunnel.sh tura.pelda.hu" >&2
  exit 2
fi
DOMAIN="$1"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
[[ -f .env ]] || { echo "Hiba: nincs .env; előbb telepítsd az alkalmazást." >&2; exit 1; }

IFS= read -rsp "Cloudflare Tunnel token (nem látszik gépelés közben): " TOKEN
echo
# Accept the whole "cloudflared ... <token>" command copied from the dashboard.
TOKEN="${TOKEN%"${TOKEN##*[![:space:]]}"}"
TOKEN="${TOKEN##*[[:space:]]}"
if [[ ! "$TOKEN" =~ ^[A-Za-z0-9+/=_-]{50,}$ ]]; then
  echo "Hiba: ez nem tűnik érvényes tunnel tokennek." >&2
  exit 1
fi

umask 077
TEMP_ENV="$(mktemp .env.XXXXXX)"
trap 'rm -f "$TEMP_ENV"' EXIT
grep -vE '^(CLOUDFLARE_TUNNEL_TOKEN|COMPOSE_PROFILES)=' .env > "$TEMP_ENV" || true
printf '\nCOMPOSE_PROFILES=tunnel\nCLOUDFLARE_TUNNEL_TOKEN=%s\n' "$TOKEN" >> "$TEMP_ENV"
mv -f "$TEMP_ENV" .env

docker compose up -d --no-build --no-deps cloudflared
echo "Ellenőrzés: https://$DOMAIN/"
for attempt in $(seq 1 30); do
  if curl --fail --silent --max-time 5 "https://$DOMAIN/health" | grep -Fq '"status":"ok"'; then
    echo "Kész: https://$DOMAIN/ (telepíthető PWA, GPS és offline mód)"
    exit 0
  fi
  sleep 3
done
echo "A tunnel elindult, de a https://$DOMAIN/health még nem válaszol." >&2
echo "Ellenőrizd a Cloudflare-ben: Public Hostname = $DOMAIN, Service = http://turaterkep:80" >&2
docker compose logs --tail=20 cloudflared >&2
exit 1
