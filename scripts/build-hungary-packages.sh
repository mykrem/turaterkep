#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

HEAP="${PLANETILER_HEAP:-3g}"
ROUTES_ONLY=false
case "${1:-}" in
  "") ;;
  --routes-only) ROUTES_ONLY=true ;;
  -h|--help)
    echo "Használat: bash scripts/build-hungary-packages.sh [--routes-only]"
    echo "Alapértelmezésben PMTiles (Planetiler) és országos túraútvonal-index készül."
    exit 0
    ;;
  *) echo "Ismeretlen opció: $1" >&2; exit 2 ;;
esac

echo "Magyarország offline csomagok készítése."
echo "Nagy memória- és tárhelyigény: ajánlott munkaállomáson futtatni, nem Raspberry Pi-n."
if [[ "$ROUTES_ONLY" != true ]]; then
  bash scripts/build-country-package.sh hu hungary "$HEAP"
fi
bash scripts/build-country-routes.sh hu HU

if [[ "$ROUTES_ONLY" == true ]]; then
  python3 scripts/verify-country-package.py data/packages --country hu --routes-only
else
  python3 scripts/verify-country-package.py data/packages --country hu
fi

echo "Kész: a magyarországi offline csomagok integritásellenőrzése sikeres."
echo "Telepítés után futtasd: bash scripts/health-check.sh"
