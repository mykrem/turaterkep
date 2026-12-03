#!/usr/bin/env bash
set -Eeuo pipefail

# Publish ready-to-download offline country packages on this server. The map is
# cut out of the Protomaps daily basemap build with HTTP range requests, so it
# needs little memory and runs on a Raspberry Pi.
usage() {
  echo "Használat: sudo bash scripts/install-offline-country.sh <ISO2> [ISO2...]"
  echo "Példa: sudo bash scripts/install-offline-country.sh hu sk"
  echo "Környezet: MAXZOOM=14, BBOX=nyugat,dél,kelet,észak (nem listázott országhoz)"
}
if [[ $# -lt 1 ]]; then usage; exit 2; fi

declare -A BOXES=(
  [al]=19.2,39.6,21.1,42.7 [at]=9.5,46.3,17.2,49.1 [ba]=15.7,42.5,19.7,45.3 [be]=2.5,49.4,6.5,51.6
  [bg]=22.3,41.2,28.7,44.3 [ch]=5.9,45.8,10.6,47.9 [cz]=12.0,48.5,18.9,51.1 [de]=5.8,47.2,15.1,55.1
  [dk]=8.0,54.5,15.3,57.8 [ee]=21.7,57.5,28.3,59.8 [es]=-9.4,35.9,4.4,43.9 [fi]=20.5,59.7,31.6,70.1
  [fr]=-5.2,41.3,9.6,51.2 [gb]=-8.7,49.8,1.8,60.9 [gr]=19.3,34.8,28.3,41.8 [hr]=13.4,42.3,19.5,46.6
  [hu]=16.1,45.7,22.95,48.6 [ie]=-10.7,51.4,-5.9,55.5 [it]=6.6,35.4,18.6,47.1 [li]=9.46,47.04,9.65,47.28
  [lt]=20.9,53.8,26.9,56.5 [lu]=5.7,49.4,6.6,50.2 [lv]=20.9,55.6,28.3,58.1 [me]=18.4,41.8,20.4,43.6
  [mk]=20.4,40.8,23.1,42.4 [nl]=3.3,50.7,7.3,53.6 [no]=4.5,57.9,31.2,71.3 [pl]=14.1,49.0,24.2,54.9
  [pt]=-9.6,36.9,-6.1,42.2 [ro]=20.2,43.6,29.8,48.3 [rs]=18.8,42.2,23.1,46.2 [se]=10.9,55.3,24.2,69.1
  [si]=13.3,45.4,16.6,46.9 [sk]=16.8,47.7,22.6,49.7 [ua]=22.1,44.3,40.3,52.4
)
IMAGE="${PMTILES_IMAGE:-protomaps/go-pmtiles:latest}"
MAXZOOM="${MAXZOOM:-14}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="${PACKAGE_DIR:-$ROOT_DIR/data/packages}"
mkdir -p "$PACKAGE_DIR"
PACKAGE_DIR="$(cd "$PACKAGE_DIR" && pwd)"
[[ "$MAXZOOM" =~ ^([0-9]|1[0-5])$ ]] || { echo "Hiba: a MAXZOOM 0 és 15 közötti szám legyen." >&2; exit 2; }
for command in docker curl flock sha256sum; do
  command -v "$command" >/dev/null 2>&1 || { echo "Hiba: hiányzó parancs: $command" >&2; exit 1; }
done

STAGE_DIR=""
trap '[[ -z "$STAGE_DIR" ]] || rm -rf "$STAGE_DIR"' EXIT
BUILD="${PROTOMAPS_BUILD:-$(curl --fail --silent --show-error --location --retry 3 https://build-metadata.protomaps.dev/builds.json | grep -oE '[0-9]{8}\.pmtiles' | sort | tail -n 1)}"
[[ "$BUILD" =~ ^[0-9]{8}\.pmtiles$ ]] || { echo "Hiba: nem található Protomaps build." >&2; exit 1; }

FAILED=0
for argument in "$@"; do
  ISO2="${argument,,}"
  BOX=""
  if [[ "$ISO2" =~ ^[a-z]{2}$ ]]; then BOX="${BBOX:-${BOXES[$ISO2]:-}}"; fi
  if [[ -z "$BOX" ]]; then
    echo "Hiba: ismeretlen ország: $argument (adj meg BBOX értéket)." >&2
    exit 2
  fi
  echo "Offline térkép készítése: ${ISO2^^} ($BUILD, zoom 0-$MAXZOOM)"
  STAGE_DIR="$(mktemp -d "$PACKAGE_DIR/.$ISO2.build.XXXXXX")"
  docker run --rm -v "$STAGE_DIR:/build" "$IMAGE" extract "https://build.protomaps.com/$BUILD" "/build/$ISO2.pmtiles" --bbox="$BOX" --maxzoom="$MAXZOOM"
  docker run --rm -v "$STAGE_DIR:/build:ro" "$IMAGE" verify "/build/$ISO2.pmtiles"
  (cd "$STAGE_DIR" && sha256sum "$ISO2.pmtiles" > "$ISO2.pmtiles.sha256")
  chmod 644 "$STAGE_DIR/$ISO2.pmtiles" "$STAGE_DIR/$ISO2.pmtiles.sha256"
  (
    flock -x 9
    # Without a checksum the app refuses the download, so an interruption here is safe.
    rm -f "$PACKAGE_DIR/$ISO2.pmtiles.sha256"
    mv -f "$STAGE_DIR/$ISO2.pmtiles" "$PACKAGE_DIR/$ISO2.pmtiles"
    mv -f "$STAGE_DIR/$ISO2.pmtiles.sha256" "$PACKAGE_DIR/$ISO2.pmtiles.sha256"
  ) 9>"$PACKAGE_DIR/.route-package.lock"
  rm -rf "$STAGE_DIR"
  STAGE_DIR=""
  echo "Térkép kész: $PACKAGE_DIR/$ISO2.pmtiles ($(du -h "$PACKAGE_DIR/$ISO2.pmtiles" | cut -f1))"
  if ! PACKAGE_DIR="$PACKAGE_DIR" bash "$ROOT_DIR/scripts/build-country-routes.sh" "$ISO2" "$ISO2"; then
    echo "FIGYELEM: a(z) ${ISO2^^} túraútvonalai most nem tölthetők le; a térkép ettől használható." >&2
    echo "Próbáld újra: sudo bash scripts/build-country-routes.sh $ISO2 $ISO2" >&2
    FAILED=1
  fi
done
exit "$FAILED"
