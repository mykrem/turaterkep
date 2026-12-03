#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Használat: bash scripts/build-country-package.sh <ISO2> <Geofabrik-area> [heap]"
  echo "Példa: bash scripts/build-country-package.sh hu hungary 3g"
  exit 2
fi

ISO2="${1,,}"
AREA="$2"
HEAP="${3:-${PLANETILER_HEAP:-4g}}"

if [[ ! "$ISO2" =~ ^[a-z]{2}$ ]]; then
  echo "Hiba: az ISO2 országkód két betű legyen." >&2
  exit 2
fi
if [[ ! "$AREA" =~ ^[a-z0-9-]+$ ]]; then
  echo "Hiba: érvénytelen Geofabrik area azonosító." >&2
  exit 2
fi
if [[ ! "$HEAP" =~ ^[1-9][0-9]*[kKmMgG]$ ]]; then
  echo "Hiba: a heap mérete például 512m vagy 4g legyen." >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="${PACKAGE_DIR:-$ROOT_DIR/data/packages}"
mkdir -p "$PACKAGE_DIR"
PACKAGE_DIR="$(cd "$PACKAGE_DIR" && pwd)"

if ! command -v docker >/dev/null 2>&1; then
  echo "Hiba: Docker szükséges a Planetiler futtatásához." >&2
  exit 1
fi
if ! command -v flock >/dev/null 2>&1; then
  echo "Hiba: a flock parancs szükséges (util-linux)." >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d "$PACKAGE_DIR/.$ISO2.build.XXXXXX")"
TEMP_FILE="$STAGE_DIR/$ISO2.pmtiles"
TEMP_CHECKSUM="$STAGE_DIR/$ISO2.pmtiles.sha256"
FINAL_FILE="$PACKAGE_DIR/$ISO2.pmtiles"
CHECKSUM_FILE="$FINAL_FILE.sha256"
BACKUP_FILE="$STAGE_DIR/previous.pmtiles"
BACKUP_CHECKSUM="$STAGE_DIR/previous.pmtiles.sha256"
HAD_FINAL=false
HAD_CHECKSUM=false
PUBLISH_STARTED=false
PUBLISH_SUCCEEDED=false

finish() {
  local status=$?
  if [[ "$PUBLISH_STARTED" == true && "$PUBLISH_SUCCEEDED" != true ]]; then
    echo "A publikálás nem fejeződött be; az előző csomag visszaállítása." >&2
    if [[ "$HAD_FINAL" == true ]]; then
      cp -a "$BACKUP_FILE" "$PACKAGE_DIR/.$ISO2.restore.pmtiles"
      mv -f "$PACKAGE_DIR/.$ISO2.restore.pmtiles" "$FINAL_FILE"
    else
      rm -f "$FINAL_FILE"
    fi
    if [[ "$HAD_CHECKSUM" == true ]]; then
      cp -a "$BACKUP_CHECKSUM" "$PACKAGE_DIR/.$ISO2.restore.pmtiles.sha256"
      mv -f "$PACKAGE_DIR/.$ISO2.restore.pmtiles.sha256" "$CHECKSUM_FILE"
    else
      rm -f "$CHECKSUM_FILE"
    fi
  fi
  rm -rf "$STAGE_DIR"
  exit "$status"
}
trap finish EXIT

echo "Országcsomag készítése: $ISO2 (Geofabrik: $AREA)"
echo "Java heap: $HEAP"
echo "A régi publikált csomag a teljes ellenőrzésig változatlan marad."

docker run --rm --pull=always \
  -e "JAVA_TOOL_OPTIONS=-Xmx$HEAP" \
  -v "$STAGE_DIR:/build" \
  ghcr.io/onthegomap/planetiler:latest \
  --download \
  --area="$AREA" \
  --output="/build/$ISO2.pmtiles" \
  --force

if [[ ! -s "$TEMP_FILE" || $(stat -c '%s' "$TEMP_FILE") -lt 127 ]]; then
  echo "Hiba: a Planetiler nem készített legalább 127 byte méretű PMTiles fájlt." >&2
  exit 1
fi
HEADER="$(od -An -t u1 -N8 "$TEMP_FILE" | xargs)"
if [[ "$HEADER" != "80 77 84 105 108 101 115 3" ]]; then
  echo "Hiba: a kimenet nem PMTiles v3 fájl." >&2
  exit 1
fi

(
  cd "$STAGE_DIR"
  sha256sum "$ISO2.pmtiles" > "$ISO2.pmtiles.sha256"
  sha256sum --check "$ISO2.pmtiles.sha256"
)

# Lock only for publication: API readers wait on this lock, and generating the
# archive can take an hour.
exec 9>"$PACKAGE_DIR/.route-package.lock"
flock -x 9

if [[ -e "$FINAL_FILE" ]]; then
  cp -a "$FINAL_FILE" "$BACKUP_FILE"
  HAD_FINAL=true
fi
if [[ -e "$CHECKSUM_FILE" ]]; then
  cp -a "$CHECKSUM_FILE" "$BACKUP_CHECKSUM"
  HAD_CHECKSUM=true
fi

# Each rename is atomic. If the second publication step fails, the EXIT trap
# restores both previous files (or removes newly-created files on first install).
PUBLISH_STARTED=true
mv -f "$TEMP_FILE" "$FINAL_FILE"
mv -f "$TEMP_CHECKSUM" "$CHECKSUM_FILE"
PUBLISH_SUCCEEDED=true

echo "Kész: $FINAL_FILE"
echo "SHA-256: $(awk '{print $1}' "$CHECKSUM_FILE")"
