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
CUSTOM_OVERPASS=false
if [[ -n "${OVERPASS_URL:-}" ]]; then CUSTOM_OVERPASS=true; fi
# Tried in order. Only the country code is sent to these servers.
OVERPASS_URL="${OVERPASS_URL:-https://overpass-api.de/api/interpreter https://overpass.private.coffee/api/interpreter https://overpass.kumi.systems/api/interpreter https://maps.mail.ru/osm/tools/overpass/api/interpreter}"
GRID_DEGREES="${GRID_DEGREES:-1}"
mkdir -p "$PACKAGE_DIR"
PACKAGE_DIR="$(cd "$PACKAGE_DIR" && pwd)"
if ! command -v flock >/dev/null 2>&1; then
  echo "Hiba: a flock parancs szükséges (util-linux)." >&2
  exit 1
fi
BUILD_ID="$(date -u +%Y%m%dT%H%M%SZ)"
PUBLISHED_DIR="$ISO2.routes.$BUILD_ID.d"
STAGE_DIR="$(mktemp -d "$PACKAGE_DIR/.$ISO2.build.XXXXXX")"
TEMP_JSON="$STAGE_DIR/overpass.json"
TEMP_DIR="$STAGE_DIR/chunks"
TEMP_INDEX="$STAGE_DIR/$ISO2.routes.index.json"
REGISTRY_FILE="$ROOT_DIR/backend/app/data/official_routes.json"
trap 'rm -rf "$STAGE_DIR"' EXIT

QUERY="[out:json][timeout:180];area[\"ISO3166-1\"=\"$AREA_CODE\"][admin_level=2]->.country;relation[\"route\"=\"hiking\"](area.country);out geom;"
echo "Túraútvonalak lekérése: $AREA_CODE"
DOWNLOADED=false

# Geofabrik extracts are far more dependable than country-wide queries against
# the public Overpass servers. An explicitly set OVERPASS_URL takes precedence.
declare -A GEOFABRIK=(
  [al]=albania [at]=austria [ba]=bosnia-herzegovina [be]=belgium [bg]=bulgaria [ch]=switzerland
  [cz]=czech-republic [de]=germany [dk]=denmark [ee]=estonia [es]=spain [fi]=finland [fr]=france
  [gb]=united-kingdom [gr]=greece [hr]=croatia [hu]=hungary [ie]=ireland-and-northern-ireland [it]=italy
  [li]=liechtenstein [lt]=lithuania [lu]=luxembourg [lv]=latvia [me]=montenegro [mk]=macedonia
  [nl]=netherlands [no]=norway [pl]=poland [pt]=portugal [ro]=romania [rs]=serbia [se]=sweden
  [si]=slovenia [sk]=slovakia [ua]=ukraine
)
AREA_NAME="${GEOFABRIK[$ISO2]:-}"
if [[ "$CUSTOM_OVERPASS" != true && -n "$AREA_NAME" ]] && command -v docker >/dev/null 2>&1; then
  echo "OSM-kivonat letöltése: $AREA_NAME (Geofabrik)"
  if curl --fail --location --silent --show-error --retry 3 --connect-timeout 20 \
      "https://download.geofabrik.de/europe/$AREA_NAME-latest.osm.pbf" --output "$STAGE_DIR/source.osm.pbf" &&
    docker run --rm -v "$STAGE_DIR:/work" -v "$ROOT_DIR/scripts/extract-hiking-routes.py:/extract.py:ro" python:3.12-slim \
      sh -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends libexpat1 >/dev/null && pip install -q --root-user-action=ignore --disable-pip-version-check "osmium>=4,<5" && python /extract.py /work/source.osm.pbf /work/overpass.json' &&
    [[ -s "$TEMP_JSON" ]]; then
    DOWNLOADED=true
  else
    echo "A Geofabrik-feldolgozás nem sikerült; Overpass következik." >&2
  fi
  rm -f "$STAGE_DIR/source.osm.pbf"
fi

for server in ${OVERPASS_URL//,/ }; do
  if [[ "$DOWNLOADED" == true ]]; then break; fi
  echo "Szerver: $server"
  if curl --fail --location --silent --show-error --connect-timeout 15 --max-time 300 \
    --user-agent "TuraTerkep/0.4 (offline hiking route package builder)" \
    --data-urlencode "data=$QUERY" "$server" --output "$TEMP_JSON" &&
    head -c 1 "$TEMP_JSON" | grep -Fq '{' && ! tail -c 1000 "$TEMP_JSON" | grep -Eq '"remark": *"[^"]*error'; then
    DOWNLOADED=true
    break
  fi
  echo "Sikertelen vagy hiányos válasz; következő szerver." >&2
done
if [[ "$DOWNLOADED" != true ]]; then
  echo "Hiba: egyik forrás sem adott teljes választ; a régi csomag változatlan marad." >&2
  exit 1
fi

run_python() {
  if command -v python3 >/dev/null 2>&1; then
    python3 "$@"
  else
    docker run --rm -i -v "$PACKAGE_DIR:$PACKAGE_DIR" -v "$REGISTRY_FILE:$REGISTRY_FILE:ro" python:3.12-slim python "$@"
  fi
}
run_python - "$TEMP_JSON" "$TEMP_DIR" "$TEMP_INDEX" "$GRID_DEGREES" "$PUBLISHED_DIR" "$REGISTRY_FILE" <<'PY'
import hashlib
import json
import math
import os
import sys

source, output_dir, index_path, grid_arg, published_dir, registry_path = sys.argv[1:7]
grid = float(grid_arg)
if not math.isfinite(grid) or grid <= 0 or grid > 10:
    raise SystemExit("GRID_DEGREES must be > 0 and <= 10")
os.makedirs(output_dir, exist_ok=True)
with open(source, encoding="utf-8") as handle:
    payload = json.load(handle)
remark = payload.get("remark")
if isinstance(remark, str) and "error" in remark.lower():
    raise SystemExit(f"Hiányos Overpass-válasz, a régi csomag változatlan marad: {remark}")
with open(registry_path, encoding="utf-8") as handle:
    official = {str(item["relation_id"]): item for item in json.load(handle) if item.get("relation_id")}

cells = {}
route_count = 0
for relation in payload.get("elements", []):
    if relation.get("type") != "relation":
        continue
    tags = relation.get("tags", {})
    meta = official.get(str(relation.get("id")))
    properties = {
        "relation_id": relation.get("id"),
        "name": tags.get("name", "Névtelen útvonal"),
        "ref": tags.get("ref", ""),
        "network": tags.get("network", ""),
        "operator": tags.get("operator", ""),
        "osmc_symbol": tags.get("osmc:symbol", ""),
        "distance": tags.get("distance", ""),
        "official": bool(meta),
        "official_source": meta.get("source", "") if meta else "",
        "official_verified_at": meta.get("verified_at", "") if meta else "",
    }
    lines = []
    all_points = []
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
            all_points.extend(coordinates)
    if not lines:
        continue
    route_count += 1
    min_lon = min(point[0] for point in all_points)
    max_lon = max(point[0] for point in all_points)
    min_lat = min(point[1] for point in all_points)
    max_lat = max(point[1] for point in all_points)
    x0 = math.floor(min_lon / grid)
    x1 = math.floor(max_lon / grid)
    y0 = math.floor(min_lat / grid)
    y1 = math.floor(max_lat / grid)
    feature = {
        "type": "Feature",
        "id": str(relation.get("id")),
        "properties": properties,
        "geometry": {"type": "MultiLineString", "coordinates": lines},
    }
    # The complete relation is indexed into every grid cell touched by its bbox.
    # The API clips it to the requested viewport after loading only intersecting cells.
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            key = (x, y)
            cells.setdefault(key, {})[str(relation.get("id"))] = feature

chunks = []
for (x, y), feature_map in sorted(cells.items(), key=lambda item: (item[0][1], item[0][0])):
    west, south = x * grid, y * grid
    east, north = west + grid, south + grid
    filename = f"g{x}_{y}.geojson"
    path = os.path.join(output_dir, filename)
    raw = json.dumps(
        {"type": "FeatureCollection", "features": list(feature_map.values())},
        ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8")
    with open(path, "wb") as handle:
        handle.write(raw)
    chunks.append({
        "id": f"{x}:{y}", "file": filename,
        "west": west, "south": south, "east": east, "north": north,
        "size_bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
        "feature_count": len(feature_map),
    })

if not chunks:
    raise SystemExit("Nem érkezett megjeleníthető túraútvonal; a régi csomag változatlan marad.")

index = {
    "format": "tura-route-grid-v1",
    "country": os.path.basename(index_path).split(".")[0],
    "directory": published_dir,
    "grid_degrees": grid,
    "route_count": route_count,
    "chunk_count": len(chunks),
    "chunks": chunks,
}
with open(index_path, "w", encoding="utf-8") as handle:
    json.dump(index, handle, ensure_ascii=False, separators=(",", ":"))
# Store the exact same immutable index beside its chunk files. This lets
# in-flight browser requests finish against the version they originally loaded.
with open(os.path.join(output_dir, "index.json"), "wb") as handle:
    with open(index_path, "rb") as source_handle:
        handle.write(source_handle.read())
print(f"Útvonalrelációk: {route_count}; térbeli chunkok: {len(chunks)}")
print(f"Index mérete: {os.path.getsize(index_path)} byte")
PY

# Lock only for publication: API readers wait on this lock, and downloading from
# Overpass can take minutes.
(cd "$STAGE_DIR" && sha256sum "$ISO2.routes.index.json" > "$ISO2.routes.index.json.sha256")
exec 9>"$PACKAGE_DIR/.route-package.lock"
flock -x 9
if [[ -e "$PACKAGE_DIR/$PUBLISHED_DIR" ]]; then
  echo "Hiba: $PUBLISHED_DIR már létezik; indítsd újra a készítést." >&2
  exit 1
fi

# Publish immutable chunk directory first, then atomically replace the index.
# Existing requests can continue reading the previous version directory.
mv "$TEMP_DIR" "$PACKAGE_DIR/$PUBLISHED_DIR"
mv -f "$TEMP_INDEX" "$PACKAGE_DIR/$ISO2.routes.index.json"
mv -f "$TEMP_INDEX.sha256" "$PACKAGE_DIR/$ISO2.routes.index.json.sha256"
echo "Kész: $PACKAGE_DIR/$ISO2.routes.index.json"
echo "Chunk könyvtár: $PACKAGE_DIR/$PUBLISHED_DIR"
echo "Megjegyzés: a régi egybefüggő GeoJSON-csomag kompatibilitási tartalékként megmarad."
