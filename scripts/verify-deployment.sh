#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

command -v docker >/dev/null 2>&1 || { echo "Docker is not installed." >&2; exit 1; }
docker compose version >/dev/null

echo "[1/4] Validating Compose configuration"
docker compose config --quiet

echo "[2/4] Checking required deployment files"
for file in Dockerfile docker-compose.yml backend/Dockerfile deploy/nginx.conf .env.example; do
  [[ -f "$file" ]] || { echo "Missing required file: $file" >&2; exit 1; }
done

echo "[3/4] Checking shell scripts"
bash -n scripts/backup-data.sh
bash -n scripts/verify-deployment.sh

echo "[4/5] Checking backend runtime configuration wiring"
for setting in ROUTE_CACHE_TTL ROUTE_CACHE_MAX_ENTRIES OVERPASS_MAX_CONCURRENT_REQUESTS OVERPASS_MAX_RETRIES MAX_BBOX_AREA OVERPASS_URL CORS_ORIGINS; do
  grep -Fq "      ${setting}:" docker-compose.yml || { echo "Compose does not pass backend setting: ${setting}" >&2; exit 1; }
done

echo "[5/5] Checking Compose service definitions"
docker compose config --services

echo "Deployment configuration checks passed."
echo "This validates configuration only; it does not deploy or test the target Raspberry Pi."
