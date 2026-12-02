#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Használat: bash scripts/deploy-hungary-packages.sh <user@host> [abszolút-projektkönyvtár]"
  echo "Példa: bash scripts/deploy-hungary-packages.sh pi@raspberrypi /opt/turaterkep"
  exit 2
fi

REMOTE="$1"
REMOTE_DIR="${2:-/opt/turaterkep}"
if [[ ! "$REMOTE" =~ ^[A-Za-z0-9_.@:-]+$ ]]; then
  echo "Hiba: érvénytelen SSH cél." >&2
  exit 2
fi
if [[ ! "$REMOTE_DIR" =~ ^/[A-Za-z0-9_./-]+$ || "$REMOTE_DIR" == *"/../"* || "$REMOTE_DIR" == *"/.." ]]; then
  echo "Hiba: a távoli projektkönyvtár abszolút, egyszerű útvonal legyen." >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
PACKAGE_DIR="${PACKAGE_DIR:-$ROOT_DIR/data/packages}"
INDEX="$PACKAGE_DIR/hu.routes.index.json"

for command in ssh rsync python3; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "Hiba: hiányzó parancs: $command" >&2
    exit 1
  }
done

[[ -s "$PACKAGE_DIR/hu.pmtiles" ]] || { echo "Hiányzó data/packages/hu.pmtiles." >&2; exit 1; }
[[ -s "$INDEX" ]] || { echo "Hiányzó magyarországi térbeli útvonalindex." >&2; exit 1; }
python3 scripts/verify-country-package.py "$PACKAGE_DIR" --country hu

VERSION_DIR="$(python3 - "$INDEX" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    print(json.load(handle)["directory"])
PY
)"
if [[ ! "$VERSION_DIR" =~ ^hu\.routes\.[0-9]{8}T[0-9]{6}Z\.d$ || ! -d "$PACKAGE_DIR/$VERSION_DIR" ]]; then
  echo "Hiba: az aktív útvonal-index érvénytelen vagy hiányzik a verziókönyvtár." >&2
  exit 1
fi

BUILD_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
LOCAL_STAGE="$(mktemp -d)"
REMOTE_STAGE="$REMOTE_DIR/data/packages/.hu-deploy-$BUILD_ID"
REMOTE_STAGE_CREATED=false
cleanup() {
  rm -rf "$LOCAL_STAGE"
  if [[ "$REMOTE_STAGE_CREATED" == true ]]; then
    ssh "$REMOTE" "rm -rf -- '$REMOTE_STAGE'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

cp "$PACKAGE_DIR/hu.pmtiles" "$PACKAGE_DIR/hu.pmtiles.sha256" "$LOCAL_STAGE/"
cp "$INDEX" "$LOCAL_STAGE/hu.routes.index.json"
cp "$INDEX.sha256" "$LOCAL_STAGE/hu.routes.index.json.sha256"
cp -a "$PACKAGE_DIR/$VERSION_DIR" "$LOCAL_STAGE/"

echo "Távoli előellenőrzés: $REMOTE"
ssh "$REMOTE" "command -v docker >/dev/null && docker compose version >/dev/null && command -v flock >/dev/null && test -s '$REMOTE_DIR/scripts/verify-country-package.py' && test -f '$REMOTE_DIR/docker-compose.yml' && test -d '$REMOTE_DIR'"

echo "Távoli előkészítés: $REMOTE:$REMOTE_STAGE"
ssh "$REMOTE" "mkdir -p '$REMOTE_STAGE' '$REMOTE_DIR/data/packages'"
REMOTE_STAGE_CREATED=true
rsync --archive --delete "$LOCAL_STAGE/" "$REMOTE:$REMOTE_STAGE/"

ssh "$REMOTE" bash -s -- "$REMOTE_DIR" "$REMOTE_STAGE" <<'VERIFY_SCRIPT'
set -Eeuo pipefail
PROJECT_DIR="$1"
STAGE_DIR="$2"
cd "$PROJECT_DIR"
docker compose run --rm --no-deps --user 0:0 \
  -v "$PROJECT_DIR/scripts:/maintenance:ro" \
  -v "$STAGE_DIR:/staging:ro" \
  api python /maintenance/verify-country-package.py /staging --country hu
VERIFY_SCRIPT

ssh "$REMOTE" bash -s -- "$REMOTE_DIR" "$REMOTE_STAGE" <<'REMOTE_SCRIPT'
set -Eeuo pipefail
PROJECT_DIR="$1"
STAGE_DIR="$2"
TARGET_DIR="$PROJECT_DIR/data/packages"
mkdir -p "$TARGET_DIR"
trap 'rm -rf -- "$STAGE_DIR"' EXIT

# Coordinate with the route builder and retention job.
exec 9>"$TARGET_DIR/.route-package.lock"
flock -x 9

VERSION_DIR="$(cd "$PROJECT_DIR" && docker compose run --rm --no-deps --user 0:0 \
  -v "$STAGE_DIR:/staging:ro" api python -c 'import json; print(json.load(open("/staging/hu.routes.index.json", encoding="utf-8"))["directory"])')"
if [[ ! "$VERSION_DIR" =~ ^hu\.routes\.[0-9]{8}T[0-9]{6}Z\.d$ || ! -d "$STAGE_DIR/$VERSION_DIR" ]]; then
  echo "Hibás vagy hiányzó route snapshot." >&2
  exit 1
fi

# Publish immutable chunks first; the new index is exposed only at the end.
if [[ -e "$TARGET_DIR/$VERSION_DIR" ]]; then
  if cmp -s "$STAGE_DIR/$VERSION_DIR/index.json" "$TARGET_DIR/$VERSION_DIR/index.json"; then
    rm -rf "$STAGE_DIR/$VERSION_DIR"
  else
    echo "A céloldali verziókönyvtár létezik, de eltérő tartalmú; megszakítom a publikálást." >&2
    exit 1
  fi
else
  mv "$STAGE_DIR/$VERSION_DIR" "$TARGET_DIR/$VERSION_DIR"
fi
mv "$STAGE_DIR/hu.pmtiles" "$TARGET_DIR/hu.pmtiles"
mv "$STAGE_DIR/hu.pmtiles.sha256" "$TARGET_DIR/hu.pmtiles.sha256"
mv "$STAGE_DIR/hu.routes.index.json.sha256" "$TARGET_DIR/hu.routes.index.json.sha256"
mv "$STAGE_DIR/hu.routes.index.json" "$TARGET_DIR/hu.routes.index.json"
rmdir "$STAGE_DIR"
echo "A magyar offline térkép és útvonalindex publikálva."
REMOTE_SCRIPT

REMOTE_STAGE_CREATED=false
echo "Sikeres átvitel és távoli integritásellenőrzés."
echo "A távoli alkalmazás adatait frissítetted; futó stack esetén ellenőrizd: cd '$REMOTE_DIR' && bash scripts/health-check.sh"
