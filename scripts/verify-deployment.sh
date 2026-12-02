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

echo "[4/4] Checking Compose service definitions"
docker compose config --services

echo "Deployment configuration checks passed."
echo "This validates configuration only; it does not deploy or test the target Raspberry Pi."
