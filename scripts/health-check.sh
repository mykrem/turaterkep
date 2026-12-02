#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  echo "Hiányzik a .env fájl. Másold le az .env.example alapján." >&2
  exit 1
fi
PORT="$(sed -n 's/^TURATERKEP_PORT=//p' .env | tail -n 1)"
PORT="${PORT:-8080}"
if [[ ! "$PORT" =~ ^[0-9]{1,5}$ ]] || ((PORT < 1 || PORT > 65535)); then
  echo "Érvénytelen TURATERKEP_PORT: $PORT" >&2
  exit 1
fi

echo "[1/4] Compose szolgáltatások"
docker compose ps

echo "[2/4] Frontend HTTP"
curl --fail --silent --show-error --max-time 10 "http://127.0.0.1:$PORT/" >/dev/null
echo "Frontend válaszol a(z) $PORT porton."

echo "[3/4] Backend health"
docker compose exec -T api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=5).read().decode())"

echo "[4/4] Offline országkatalógus"
docker compose exec -T api python -c "import json,urllib.request; d=json.load(urllib.request.urlopen('http://127.0.0.1:8000/api/offline/countries', timeout=10)); p=d.get('packages', []); print('Elérhető országcsomagok:', d.get('count', len(p))); print('Magyarország HU:', next((x for x in p if x.get('code','').lower()=='hu'), 'még nincs telepítve'))"

echo "[5/5] Helyi Magyarország csomag integritása"
if [[ -f data/packages/hu.pmtiles ]]; then
  docker compose run --rm --no-deps --user 0:0 -v "$ROOT_DIR/scripts:/maintenance:ro" api python /maintenance/verify-country-package.py /data/packages --country hu
else
  echo "Magyarország offline térképcsomagja még nincs a szerveren; az alkalmazás ettől még elindulhat."
fi

echo "Az alapvető szolgáltatás-ellenőrzések sikeresek."
