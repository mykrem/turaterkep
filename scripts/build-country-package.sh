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

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="${PACKAGE_DIR:-$ROOT_DIR/data/packages}"
mkdir -p "$PACKAGE_DIR"
PACKAGE_DIR="$(cd "$PACKAGE_DIR" && pwd)"

TEMP_FILE="$PACKAGE_DIR/$ISO2.building.pmtiles"
FINAL_FILE="$PACKAGE_DIR/$ISO2.pmtiles"
CHECKSUM_FILE="$FINAL_FILE.sha256"

cleanup() {
  rm -f "$TEMP_FILE"
}
trap cleanup EXIT

if ! command -v docker >/dev/null 2>&1; then
  echo "Hiba: Docker szükséges a Planetiler futtatásához." >&2
  exit 1
fi

echo "Országcsomag készítése: $ISO2 (Geofabrik: $AREA)"
echo "Kimenet: $FINAL_FILE"
echo "Java heap: $HEAP"
echo "Figyelem: a feldolgozás több GB RAM-ot és szabad lemezterületet igényelhet."

rm -f "$TEMP_FILE"
docker run --rm --pull=always \
  -e "JAVA_TOOL_OPTIONS=-Xmx$HEAP" \
  -v "$PACKAGE_DIR:/data" \
  ghcr.io/onthegomap/planetiler:latest \
  --download \
  --area="$AREA" \
  --output="/data/$ISO2.building.pmtiles" \
  --force

if [[ ! -s "$TEMP_FILE" ]]; then
  echo "Hiba: a Planetiler nem készített érvényes, nem üres kimeneti fájlt." >&2
  exit 1
fi

mv -f "$TEMP_FILE" "$FINAL_FILE"
(
  cd "$PACKAGE_DIR"
  sha256sum "$ISO2.pmtiles" > "$ISO2.pmtiles.sha256"
)

echo "Kész: $FINAL_FILE"
echo "SHA-256: $(cut -d ' ' -f 1 "$CHECKSUM_FILE")"
