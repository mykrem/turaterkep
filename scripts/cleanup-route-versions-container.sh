#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "Docker Engine és Docker Compose szükséges." >&2
  exit 1
fi

# Run maintenance inside the existing API image; only the package directory is writable.
exec docker compose run --build --rm --no-deps --user 0:0 \
  -v "$ROOT_DIR/scripts:/maintenance:ro" \
  api python /maintenance/cleanup-route-versions.py \
  --package-dir /data/packages "$@"
