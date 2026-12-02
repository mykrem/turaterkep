from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.middleware.cors import CORSMiddleware

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.getenv("DATA_DIR", "/data"))
PACKAGE_DIR = DATA_DIR / "packages"
REGISTRY_FILE = APP_DIR / "data" / "official_routes.json"
OVERPASS_URL = os.getenv("OVERPASS_URL", "https://overpass-api.de/api/interpreter")
CACHE_TTL = int(os.getenv("ROUTE_CACHE_TTL", "900"))
MAX_BBOX_AREA = float(os.getenv("MAX_BBOX_AREA", "25"))
_cache: dict[str, tuple[float, dict[str, Any]]] = {}

app = FastAPI(title="Túratérkép API", version="0.2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "*").split(","),
    allow_methods=["GET"],
    allow_headers=["*"],
)


def official_registry() -> dict[str, dict[str, Any]]:
    try:
        raw = json.loads(REGISTRY_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return {str(item["relation_id"]): item for item in raw if item.get("relation_id")}


def route_geojson(osm: dict[str, Any]) -> dict[str, Any]:
    official = official_registry()
    features: list[dict[str, Any]] = []
    for relation in osm.get("elements", []):
        if relation.get("type") != "relation":
            continue
        tags = relation.get("tags", {})
        meta = official.get(str(relation.get("id")))
        props = {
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
        for member in relation.get("members", []):
            if member.get("type") != "way":
                continue
            geometry = member.get("geometry") or []
            coordinates = [[point["lon"], point["lat"]] for point in geometry if "lon" in point and "lat" in point]
            if len(coordinates) < 2:
                continue
            features.append({
                "type": "Feature",
                "id": f'{relation.get("id")}-{member.get("ref")}',
                "properties": props,
                "geometry": {"type": "LineString", "coordinates": coordinates},
            })
    return {"type": "FeatureCollection", "features": features}


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/routes")
async def routes(
    south: float = Query(..., ge=-85, le=85),
    west: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-85, le=85),
    east: float = Query(..., ge=-180, le=180),
) -> dict[str, Any]:
    if south >= north:
        raise HTTPException(422, "south must be smaller than north")
    if west >= east:
        raise HTTPException(422, "Bounding boxes crossing the antimeridian are not supported yet")
    if (north - south) * (east - west) > MAX_BBOX_AREA:
        raise HTTPException(413, "Area too large. Zoom in before loading hiking routes.")
    key = f"{south:.3f}:{west:.3f}:{north:.3f}:{east:.3f}"
    now = time.monotonic()
    cached = _cache.get(key)
    if cached and now - cached[0] < CACHE_TTL:
        return cached[1]
    query = f'[out:json][timeout:35];relation["route"="hiking"]({south},{west},{north},{east});out body;>;out geom;'
    try:
        async with httpx.AsyncClient(timeout=45.0, headers={"User-Agent": "TuraTerkep/0.2 (self-hosted hiking map)"}) as client:
            response = await client.post(OVERPASS_URL, data={"data": query})
            response.raise_for_status()
            payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, f"OSM route data provider unavailable: {exc}") from exc
    result = route_geojson(payload)
    _cache[key] = (now, result)
    return result


@app.get("/api/official-routes")
async def official_routes() -> dict[str, Any]:
    return {"routes": list(official_registry().values())}


@app.get("/api/offline/countries")
async def offline_countries() -> dict[str, Any]:
    """List only packages actually present; no placeholder country is advertised as downloadable."""
    PACKAGE_DIR.mkdir(parents=True, exist_ok=True)
    manifest: list[dict[str, Any]] = []
    for file in sorted(PACKAGE_DIR.glob("*.pmtiles")):
        code = file.stem.lower()
        if not (len(code) == 2 and code.isalpha()):
            continue
        stat = file.stat()
        manifest.append({
            "code": code,
            "name": code.upper(),
            "format": "pmtiles",
            "size_bytes": stat.st_size,
            "download_url": f"/api/offline/countries/{code}/download",
        })
    return {"packages": manifest, "count": len(manifest)}


@app.get("/api/offline/countries/{country_code}/download")
async def download_country(country_code: str) -> FileResponse:
    code = country_code.lower()
    if len(code) != 2 or not code.isalpha():
        raise HTTPException(400, "Country code must be a two-letter ISO code")
    file = (PACKAGE_DIR / f"{code}.pmtiles").resolve()
    if file.parent != PACKAGE_DIR.resolve() or not file.is_file():
        raise HTTPException(404, "Offline package is not available for this country")
    return FileResponse(file, media_type="application/vnd.pmtiles", filename=f"{code}.pmtiles")
