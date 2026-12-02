#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# -ne 2 ]]; then
  echo "Használat: bash scripts/build-country-routes.sh <ISO2> <Overpass-ISO3166-1>"
  echo "Példa: bash scripts/build-country-routes.sh hu HU"
  exit 2
fi

ISO2="${1,,}"
AREA_CODE="${2^^}"
if [[ ! "$ISO2" =~ ^[a-z]{2}$ || ! "$AREA_CODE" =~ ^[A-Z]{2}$ ]]; then
  echo "Hiba: kétbetűs ISO országkód szükséges." >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="${PACKAGE_DIR:-$ROOT_DIR/data/packages}"
OVERPASS_URL="${OVERPASS_URL:-https://overpass-api.de/api/interpreter}"
mkdir -p "$PACKAGE_DIR"
TEMP_JSON="$(mktemp)"
TEMP_GEOJSON="$PACKAGE_DIR/$ISO2.routes.building.geojson"
FINAL_GEOJSON="$PACKAGE_DIR/$ISO2.routes.geojson"
trap 'rm -f "$TEMP_JSON" "$TEMP_GEOJSON"' EXIT

QUERY="[out:json][timeout:180];area[\"ISO3166-1\"=\"$AREA_CODE\"][admin_level=2]->.country;relation[\"route\"=\"hiking\"](area.country);out geom;"
echo "Túraútvonalak lekérése: $AREA_CODE"
curl --fail --location --retry 3 --retry-delay 5 --max-time 240 \
  --user-agent "TuraTerkep/0.3 (offline hiking route package builder)" \
  --data-urlencode "data=$QUERY" "$OVERPASS_URL" --output "$TEMP_JSON"

python3 - "$TEMP_JSON" "$TEMP_GEOJSON" <<'PY'
import json
import sys

source, destination = sys.argv[1:3]
with open(source, encoding="utf-8") as handle:
    payload = json.load(handle)

features = []
for relation in payload.get("elements", []):
    if relation.get("type") != "relation":
        continue
    tags = relation.get("tags", {})
    properties = {
        "relation_id": relation.get("id"),
        "name": tags.get("name", "Névtelen útvonal"),
        "ref": tags.get("ref", ""),
        "network": tags.get("network", ""),
        "operator": tags.get("operator", ""),
        "osmc_symbol": tags.get("osmc:symbol", ""),
        "distance": tags.get("distance", ""),
        "official": False,
        "official_source": "",
        "official_verified_at": "",
    }
    lines = []
    for member in relation.get("members", []):
        if member.get("type") != "way":
            continue
        coordinates = [
            [point["lon"], point["lat"]]
            for point in member.get("geometry", [])
            if "lon" in point and "lat" in point
        ]
        if len(coordinates) >= 2:
            lines.append(coordinates)
    if lines:
        features.append({
            "type": "Feature",
            "id": str(relation.get("id")),
            "properties": properties,
            "geometry": {"type": "MultiLineString", "coordinates": lines},
        })

if not features:
    raise SystemExit("Nem érkezett megjeleníthető túraútvonal; a régi csomag változatlan marad.")

collection = {"type": "FeatureCollection", "features": features}
with open(destination, "w", encoding="utf-8") as handle:
    json.dump(collection, handle, ensure_ascii=False, separators=(",", ":"))
print(f"GeoJSON szakaszok: {len(features)}")
PY

mv -f "$TEMP_GEOJSON" "$FINAL_GEOJSON"
(cd "$PACKAGE_DIR" && sha256sum "$ISO2.routes.geojson" > "$ISO2.routes.geojson.sha256")
echo "Kész: $FINAL_GEOJSON"
echo "SHA-256: $(cut -d ' ' -f 1 "$FINAL_GEOJSON.sha256")"
