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

# Coordinate with the route builder, backup, and retention job.
exec 9>"$TARGET_DIR/.route-package.lock"
flock -x 9

VERSION_DIR=""
VERSION_PUBLISHED=false
PUBLISH_STARTED=false
COMMITTED=false
BACKUP_DIR="$TARGET_DIR/.hu-rollback-$(basename "$STAGE_DIR")"
FILES=(hu.pmtiles hu.pmtiles.sha256 hu.routes.index.json hu.routes.index.json.sha256)

rollback() {
  result=$?
  if [[ "$COMMITTED" != true ]]; then
    echo "Publikálás nem teljesült; a korábbi aktív csomag visszaállítása." >&2
    set +e
    if [[ "$PUBLISH_STARTED" == true ]]; then
      for file in "${FILES[@]}"; do
        if [[ -e "$BACKUP_DIR/.had-$file" ]]; then
          restore="$TARGET_DIR/.$file.restore.$$"
          cp -a -- "$BACKUP_DIR/$file" "$restore" && mv -f -- "$restore" "$TARGET_DIR/$file"
        else
          rm -f -- "$TARGET_DIR/$file"
        fi
      done
    fi
    if [[ "$VERSION_PUBLISHED" == true && -n "$VERSION_DIR" ]]; then
      rm -rf -- "$TARGET_DIR/$VERSION_DIR"
    fi
    rm -rf -- "$BACKUP_DIR" "$STAGE_DIR"
    exit "$result"
  fi
  rm -rf -- "$BACKUP_DIR" "$STAGE_DIR"
}
trap rollback EXIT

VERSION_DIR="$(cd "$PROJECT_DIR" && docker compose run --rm --no-deps --user 0:0 \
  -v "$STAGE_DIR:/staging:ro" api python -c 'import json; print(json.load(open("/staging/hu.routes.index.json", encoding="utf-8"))["directory"])')"
if [[ ! "$VERSION_DIR" =~ ^hu[.]routes[.][0-9]{8}T[0-9]{6}Z[.]d$ || ! -d "$STAGE_DIR/$VERSION_DIR" ]]; then
  echo "Hibás vagy hiányzó route snapshot." >&2
  exit 1
fi

# An existing immutable version is reusable only when every file matches,
# not merely its index. This prevents silently retaining damaged chunks.
if [[ -e "$TARGET_DIR/$VERSION_DIR" || -L "$TARGET_DIR/$VERSION_DIR" ]]; then
  if [[ -L "$TARGET_DIR/$VERSION_DIR" ]] || ! diff -qr "$STAGE_DIR/$VERSION_DIR" "$TARGET_DIR/$VERSION_DIR" >/dev/null; then
    echo "A céloldali verziókönyvtár létezik, de tartalma eltérő vagy nem biztonságos; megszakítom a publikálást." >&2
    exit 1
  fi
  rm -rf -- "$STAGE_DIR/$VERSION_DIR"
else
  mv -- "$STAGE_DIR/$VERSION_DIR" "$TARGET_DIR/$VERSION_DIR"
  VERSION_PUBLISHED=true
fi

# Back up every mutable public file before changing any of them.
mkdir -m 700 "$BACKUP_DIR"
for file in "${FILES[@]}"; do
  if [[ -e "$TARGET_DIR/$file" || -L "$TARGET_DIR/$file" ]]; then
    cp -a -- "$TARGET_DIR/$file" "$BACKUP_DIR/$file"
    : > "$BACKUP_DIR/.had-$file"
  fi
done

# No active file is touched until the complete rollback set is ready.
PUBLISH_STARTED=true
mv -- "$STAGE_DIR/hu.pmtiles" "$TARGET_DIR/hu.pmtiles"
mv -- "$STAGE_DIR/hu.pmtiles.sha256" "$TARGET_DIR/hu.pmtiles.sha256"
mv -- "$STAGE_DIR/hu.routes.index.json.sha256" "$TARGET_DIR/hu.routes.index.json.sha256"
mv -- "$STAGE_DIR/hu.routes.index.json" "$TARGET_DIR/hu.routes.index.json"
COMMITTED=true
echo "A magyar offline térkép és útvonalindex publikálva."
REMOTE_SCRIPT

REMOTE_STAGE_CREATED=false
echo "Sikeres átvitel és távoli integritásellenőrzés."
echo "A távoli alkalmazás adatait frissítetted; futó stack esetén ellenőrizd: cd '$REMOTE_DIR' && bash scripts/health-check.sh"
