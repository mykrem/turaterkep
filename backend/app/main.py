from __future__ import annotations

import asyncio
import fcntl
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import json
import math
import os
from collections import OrderedDict
import re
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.getenv("DATA_DIR", "/data"))
PACKAGE_DIR = DATA_DIR / "packages"
REGISTRY_FILE = APP_DIR / "data" / "official_routes.json"
DEFAULT_OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter,"
    "https://overpass.private.coffee/api/interpreter,"
    "https://overpass.kumi.systems/api/interpreter"
)
# Comma-separated, tried in order.
OVERPASS_URLS = [
    url.strip() for url in (os.getenv("OVERPASS_URL") or DEFAULT_OVERPASS_URLS).split(",") if url.strip()
]
CACHE_TTL = int(os.getenv("ROUTE_CACHE_TTL", "900"))
CACHE_MAX_ENTRIES = max(1, int(os.getenv("ROUTE_CACHE_MAX_ENTRIES", "256")))
OVERPASS_MAX_CONCURRENT_REQUESTS = max(1, int(os.getenv("OVERPASS_MAX_CONCURRENT_REQUESTS", "4")))
OVERPASS_MAX_RETRIES = min(2, max(0, int(os.getenv("OVERPASS_MAX_RETRIES", "1"))))
OVERPASS_RETRYABLE_STATUS_CODES = {429, 502, 503, 504}
_overpass_semaphore = asyncio.Semaphore(OVERPASS_MAX_CONCURRENT_REQUESTS)
GEOCODER_URL = os.getenv("GEOCODER_URL", "https://nominatim.openstreetmap.org/search")
GEOCODER_MIN_INTERVAL = 1.1
_geocoder_lock = asyncio.Lock()
_last_geocoder_request = float("-inf")
MAX_BBOX_AREA = float(os.getenv("MAX_BBOX_AREA", "25"))
_cache: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()



@contextmanager
def _package_read_lock():
    """Hold a shared package lock while reading a consistent published snapshot."""
    lock_path = PACKAGE_DIR / ".route-package.lock"
    try:
        descriptor = os.open(lock_path, os.O_RDONLY | getattr(os, "O_CLOEXEC", 0))
    except FileNotFoundError:
        yield
        return
    try:
        fcntl.flock(descriptor, fcntl.LOCK_SH)
        yield
    finally:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)

def _get_cached_routes(key: str, now: float) -> dict[str, Any] | None:
    cached = _cache.get(key)
    if cached is None:
        return None
    if now - cached[0] >= CACHE_TTL:
        del _cache[key]
        return None
    _cache.move_to_end(key)
    return cached[1]


def _store_cached_routes(key: str, value: dict[str, Any], now: float) -> None:
    # Remove expired entries first so idle keys do not occupy the bounded cache.
    expired = [cache_key for cache_key, (created_at, _) in _cache.items() if now - created_at >= CACHE_TTL]
    for cache_key in expired:
        _cache.pop(cache_key, None)
    _cache.pop(key, None)
    while len(_cache) >= CACHE_MAX_ENTRIES:
        _cache.popitem(last=False)
    _cache[key] = (now, value)

app = FastAPI(title="Túratérkép API", version="0.2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "*").split(","),
    allow_methods=["GET"],
    allow_headers=["*"],
)



def _retry_delay(retry_after: str | None, attempt: int) -> float:
    """Return a bounded delay, honoring numeric or HTTP-date Retry-After values."""
    if retry_after:
        try:
            return min(10.0, max(0.0, float(retry_after)))
        except ValueError:
            try:
                retry_at = parsedate_to_datetime(retry_after)
                if retry_at.tzinfo is None:
                    retry_at = retry_at.replace(tzinfo=timezone.utc)
                return min(10.0, max(0.0, (retry_at - datetime.now(timezone.utc)).total_seconds()))
            except (TypeError, ValueError, OverflowError):
                pass
    return min(5.0, 0.5 * (2 ** attempt))


async def _fetch_overpass(query: str, user_agent: str) -> dict[str, Any]:
    """Fetch Overpass JSON, falling back to the next configured server on failure."""
    async with _overpass_semaphore:
        for position, url in enumerate(OVERPASS_URLS):
            try:
                return await _fetch_overpass_from(url, query, user_agent)
            except (httpx.HTTPError, ValueError):
                if position == len(OVERPASS_URLS) - 1:
                    raise
    raise RuntimeError("No Overpass server is configured")


async def _fetch_overpass_from(url: str, query: str, user_agent: str) -> dict[str, Any]:
    for attempt in range(OVERPASS_MAX_RETRIES + 1):
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(45.0, connect=6.0),
                headers={"User-Agent": user_agent},
            ) as client:
                response = await client.post(url, data={"data": query})
            if response.status_code in OVERPASS_RETRYABLE_STATUS_CODES and attempt < OVERPASS_MAX_RETRIES:
                await asyncio.sleep(_retry_delay(response.headers.get("Retry-After"), attempt))
                continue
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("Unexpected Overpass response")
            # Overpass reports timeouts/out-of-memory with HTTP 200 and a
            # remark; the elements are then silently truncated.
            remark = payload.get("remark")
            if isinstance(remark, str) and "error" in remark.lower():
                raise ValueError(f"Incomplete Overpass response: {remark}")
            return payload
        except httpx.TransportError:
            if attempt >= OVERPASS_MAX_RETRIES:
                raise
            await asyncio.sleep(_retry_delay(None, attempt))
    raise RuntimeError("Overpass retry loop ended unexpectedly")


def _local_country_codes() -> list[str]:
    if not PACKAGE_DIR.is_dir():
        return []
    return [
        path.name[:2] for path in sorted(PACKAGE_DIR.glob("*.routes.index.json"))
        if re.fullmatch(r"[a-z]{2}\.routes\.index\.json", path.name)
    ]


def _local_routes(south: float, west: float, north: float, east: float) -> dict[str, Any] | None:
    """Viewport routes from installed country packages; None if they hold none."""
    features: dict[str, dict[str, Any]] = {}
    with _package_read_lock():
        for code in _local_country_codes():
            try:
                collection = _load_indexed_route_chunks(code, south, west, north, east)
            except (FileNotFoundError, HTTPException):
                continue
            for feature in collection["features"]:
                features[str(feature.get("id"))] = feature
    return {"type": "FeatureCollection", "features": list(features.values())} if features else None


def _local_full_route(relation_id: int) -> dict[str, Any] | None:
    with _package_read_lock():
        for code in _local_country_codes():
            try:
                index, _ = _read_country_route_index(code)
                directory = PACKAGE_DIR / index.get("directory", f"{code}.routes.d")
                for chunk in index["chunks"]:
                    raw = (directory / chunk["file"]).read_bytes()
                    if hashlib.sha256(raw).hexdigest() != chunk["sha256"].lower():
                        continue
                    for feature in json.loads(raw)["features"]:
                        if str(feature.get("id")) == str(relation_id):
                            return {"type": "FeatureCollection", "features": [feature]}
            except (HTTPException, OSError, ValueError, KeyError, TypeError):
                continue
    return None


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
        lines = []
        for member in relation.get("members", []):
            if member.get("type") != "way":
                continue
            geometry = member.get("geometry") or []
            coordinates = [[point["lon"], point["lat"]] for point in geometry if "lon" in point and "lat" in point]
            if len(coordinates) >= 2:
                lines.append(coordinates)
        if lines:
            features.append({
                "type": "Feature",
                "id": str(relation.get("id")),
                "properties": props,
                "geometry": {"type": "MultiLineString", "coordinates": lines},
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
    # Keep cache identity aligned with the exact bounds sent to Overpass.
    # Three-decimal rounding can otherwise return data for a nearby viewport.
    key = f"{south!r}:{west!r}:{north!r}:{east!r}"
    now = time.monotonic()
    cached = _get_cached_routes(key, now)
    if cached is not None:
        return cached
    local = await asyncio.to_thread(_local_routes, south, west, north, east)
    if local is not None:
        _store_cached_routes(key, local, now)
        return local
    query = f'[out:json][timeout:35];relation["route"="hiking"]({south},{west},{north},{east});out geom;'
    try:
        payload = await _fetch_overpass(query, "TuraTerkep/0.2 (self-hosted hiking map)")
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, f"OSM route data provider unavailable: {exc}") from exc
    result = route_geojson(payload)
    _store_cached_routes(key, result, now)
    return result


@app.get("/api/routes/{relation_id}")
async def full_route(relation_id: int) -> dict[str, Any]:
    """Fetch one complete hiking relation geometry, independent of the current viewport."""
    if relation_id <= 0:
        raise HTTPException(400, "Relation ID must be a positive integer")
    key = f"relation:{relation_id}"
    now = time.monotonic()
    cached = _get_cached_routes(key, now)
    if cached is not None:
        return cached
    local = await asyncio.to_thread(_local_full_route, relation_id)
    if local is not None:
        _store_cached_routes(key, local, now)
        return local
    query = f'[out:json][timeout:35];relation({relation_id})["route"="hiking"];out geom;'
    try:
        payload = await _fetch_overpass(query, "TuraTerkep/0.5 (self-hosted hiking map)")
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, f"OSM route data provider unavailable: {exc}") from exc
    result = route_geojson(payload)
    if not result["features"]:
        raise HTTPException(404, "Hiking relation or complete geometry not found")
    _store_cached_routes(key, result, now)
    return result


async def _fetch_places(query: str) -> list[dict[str, Any]]:
    """Query Nominatim, spacing requests as its usage policy requires."""
    global _last_geocoder_request
    async with _geocoder_lock:
        wait = _last_geocoder_request + GEOCODER_MIN_INTERVAL - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        _last_geocoder_request = time.monotonic()
        async with httpx.AsyncClient(
            timeout=15.0,
            headers={"User-Agent": "TuraTerkep/0.2 (self-hosted hiking map)"},
        ) as client:
            response = await client.get(
                GEOCODER_URL,
                params={"q": query, "format": "jsonv2", "limit": 8, "accept-language": "hu"},
            )
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, list):
            raise ValueError("Unexpected geocoder response")
        return payload


@app.get("/api/search")
async def search_places(q: str = Query(..., min_length=2, max_length=120)) -> dict[str, Any]:
    """Explicit (non-autocomplete) place search."""
    query = " ".join(q.split())
    if len(query) < 2:
        raise HTTPException(422, "Search text is too short")
    key = f"search:{query.casefold()}"
    now = time.monotonic()
    cached = _get_cached_routes(key, now)
    if cached is not None:
        return cached
    results: list[dict[str, Any]] = []
    try:
        for place in await _fetch_places(query):
            # Nominatim order: south, north, west, east.
            box = [float(value) for value in place.get("boundingbox") or []]
            results.append({
                "name": str(place.get("display_name", "")),
                "type": str(place.get("type", "")),
                "lat": float(place["lat"]),
                "lon": float(place["lon"]),
                "bounds": [box[2], box[0], box[3], box[1]] if len(box) == 4 else None,
            })
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise HTTPException(502, "Place search provider unavailable") from exc
    result = {"results": results}
    _store_cached_routes(key, result, now)
    return result


POI_GRID = 0.05
POI_MAX_SPAN = 0.8
POI_TAGS = {
    "natural": "peak|spring|cave_entrance|saddle",
    "tourism": "viewpoint|alpine_hut|wilderness_hut|camp_site|picnic_site|attraction|museum|information|guest_house|hotel",
    "amenity": "drinking_water|shelter|parking|restaurant|cafe|pub|toilets",
    "historic": "castle|ruins|monument|memorial|archaeological_site",
    "highway": "bus_stop",
    "railway": "station|halt",
    "man_made": "tower|observation_tower",
}
POI_DETAILS = ("ele", "opening_hours", "description", "website", "phone", "operator")


def poi_geojson(osm: dict[str, Any]) -> dict[str, Any]:
    features: list[dict[str, Any]] = []
    for element in osm.get("elements", []):
        tags = element.get("tags") or {}
        point = element if "lat" in element else element.get("center") or {}
        kind = next((tags[key] for key, values in POI_TAGS.items() if tags.get(key) in values.split("|")), None)
        if kind is None or "lat" not in point or "lon" not in point:
            continue
        properties = {
            "kind": kind,
            "name": tags.get("name", ""),
            "osm_type": element.get("type"),
            "osm_id": element.get("id"),
        }
        properties.update({key: tags[key] for key in POI_DETAILS if tags.get(key)})
        features.append({
            "type": "Feature",
            "properties": properties,
            "geometry": {"type": "Point", "coordinates": [point["lon"], point["lat"]]},
        })
    return {"type": "FeatureCollection", "features": features}


@app.get("/api/pois")
async def pois(
    south: float = Query(..., ge=-85, le=85),
    west: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-85, le=85),
    east: float = Query(..., ge=-180, le=180),
) -> dict[str, Any]:
    if south >= north or west >= east:
        raise HTTPException(422, "Invalid POI viewport bounds")
    if north - south > POI_MAX_SPAN or east - west > POI_MAX_SPAN:
        raise HTTPException(413, "Area too large. Zoom in before loading points of interest.")
    # Snap outward to a grid so that small map movements reuse the cache.
    box = ",".join(
        f"{value * POI_GRID:.2f}"
        for value in (
            math.floor(south / POI_GRID), math.floor(west / POI_GRID),
            math.ceil(north / POI_GRID), math.ceil(east / POI_GRID),
        )
    )
    key = f"pois:{box}"
    now = time.monotonic()
    cached = _get_cached_routes(key, now)
    if cached is not None:
        return cached
    selectors = "".join(f'nwr["{tag}"~"^({values})$"]({box});' for tag, values in POI_TAGS.items())
    try:
        payload = await _fetch_overpass(
            f"[out:json][timeout:25];({selectors});out center tags 3000;",
            "TuraTerkep/0.2 (self-hosted hiking map)",
        )
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "POI data provider unavailable") from exc
    result = poi_geojson(payload)
    _store_cached_routes(key, result, now)
    return result


@app.get("/api/official-routes")
async def official_routes() -> dict[str, Any]:
    return {"routes": list(official_registry().values())}


@app.get("/api/offline/countries")
async def offline_countries() -> dict[str, Any]:
    """List only packages actually present; no placeholder country is advertised as downloadable."""
    manifest: list[dict[str, Any]] = []
    # The API is a read-only consumer of the host-managed package directory.
    # Do not mutate the bind mount when no offline packages have been deployed.
    if not PACKAGE_DIR.is_dir():
        return {"packages": manifest, "count": 0}
    for file in sorted(PACKAGE_DIR.glob("*.pmtiles")):
        code = file.stem.lower()
        if not (len(code) == 2 and code.isalpha()):
            continue
        stat = file.stat()
        checksum_file = file.with_suffix(file.suffix + ".sha256")
        checksum = None
        try:
            import re
            checksum_match = re.match(r"^([a-fA-F0-9]{64})\s", checksum_file.read_text(encoding="utf-8"))
            if checksum_match:
                checksum = checksum_match.group(1).lower()
        except OSError:
            pass
        route_file = PACKAGE_DIR / f"{code}.routes.geojson"
        route_index_file = PACKAGE_DIR / f"{code}.routes.index.json"
        route_source_file = route_index_file if route_index_file.is_file() else route_file
        route_checksum_file = route_source_file.with_suffix(route_source_file.suffix + ".sha256")
        route_checksum = None
        try:
            import re
            match = re.match(r"^([a-fA-F0-9]{64})\s", route_checksum_file.read_text(encoding="utf-8"))
            if match:
                route_checksum = match.group(1).lower()
        except OSError:
            pass
        manifest.append({
            "code": code,
            "name": code.upper(),
            "format": "pmtiles",
            "size_bytes": stat.st_size,
            "sha256": checksum,
            "download_url": f"/api/offline/countries/{code}/download",
            "routes_size_bytes": route_source_file.stat().st_size if route_source_file.is_file() else None,
            "routes_sha256": route_checksum,
            "routes_version": route_checksum if route_index_file.is_file() and route_checksum else None,
            "routes_download_url": f"/api/offline/countries/{code}/routes" if route_checksum else None,
            "routes_indexed": route_index_file.is_file() and route_checksum is not None,
        })
    return {"packages": manifest, "count": len(manifest)}
 

def clip_route_line(coordinates: list[list[float]], west: float, south: float, east: float, north: float) -> list[list[list[float]]]:
    """Clip a polyline to a viewport, preserving every visible continuous part."""
    parts: list[list[list[float]]] = []
    current: list[list[float]] = []
    for first, second in zip(coordinates, coordinates[1:]):
        x0, y0 = first
        x1, y1 = second
        dx, dy = x1 - x0, y1 - y0
        lower, upper = 0.0, 1.0
        for p, q in ((-dx, x0 - west), (dx, east - x0), (-dy, y0 - south), (dy, north - y0)):
            if p == 0:
                if q < 0:
                    lower, upper = 1.0, 0.0
                    break
                continue
            ratio = q / p
            if p < 0:
                lower = max(lower, ratio)
            else:
                upper = min(upper, ratio)
            if lower > upper:
                break
        if lower > upper:
            if len(current) >= 2:
                parts.append(current)
            current = []
            continue
        start = [x0 + lower * dx, y0 + lower * dy]
        end = [x0 + upper * dx, y0 + upper * dy]
        if current and current[-1] != start:
            if len(current) >= 2:
                parts.append(current)
            current = []
        if not current:
            current.append(start)
        if current[-1] != end:
            current.append(end)
    if len(current) >= 2:
        parts.append(current)
    return parts


def clip_route_collection(data: dict[str, Any], west: float, south: float, east: float, north: float) -> dict[str, Any]:
    features = []
    for feature in data.get("features", []):
        geometry = feature.get("geometry") or {}
        lines = geometry.get("coordinates", []) if geometry.get("type") == "MultiLineString" else [geometry.get("coordinates", [])]
        clipped_lines = []
        for line in lines:
            clipped_lines.extend(clip_route_line(line, west, south, east, north))
        if clipped_lines:
            item = dict(feature)
            item["geometry"] = {"type": "MultiLineString", "coordinates": clipped_lines}
            features.append(item)
    return {"type": "FeatureCollection", "features": features}


def _valid_viewport(south: float, west: float, north: float, east: float) -> None:
    if south >= north or west >= east:
        raise HTTPException(422, "Invalid route viewport bounds")
    if (north - south) * (east - west) > MAX_BBOX_AREA:
        raise HTTPException(413, "Area too large. Zoom in before loading hiking routes.")


def _load_indexed_route_chunks(code: str, south: float, west: float, north: float, east: float) -> dict[str, Any]:
    index_file = (PACKAGE_DIR / f"{code}.routes.index.json").resolve()
    if index_file.parent != PACKAGE_DIR.resolve() or not index_file.is_file():
        raise FileNotFoundError
    try:
        index = json.loads(index_file.read_text(encoding="utf-8"))
        if index.get("format") != "tura-route-grid-v1" or not isinstance(index.get("chunks"), list):
            raise ValueError("Invalid route index")
        directory = index.get("directory", f"{code}.routes.d")
        if not isinstance(directory, str) or Path(directory).name != directory or not directory.startswith(f"{code}.routes.") or not directory.endswith(".d"):
            raise ValueError("Invalid route chunk directory")
        selected = [
            chunk for chunk in index["chunks"]
            if chunk.get("west", 181) < east and chunk.get("east", -181) > west
            and chunk.get("south", 86) < north and chunk.get("north", -86) > south
        ]
        features_by_id: dict[str, dict[str, Any]] = {}
        for chunk in selected:
            filename = chunk.get("file", "")
            if not isinstance(filename, str) or Path(filename).name != filename:
                raise ValueError("Invalid route chunk filename")
            chunk_file = (PACKAGE_DIR / directory / filename).resolve()
            chunk_dir = (PACKAGE_DIR / directory).resolve()
            if chunk_dir.parent != PACKAGE_DIR.resolve() or chunk_dir not in chunk_file.parents or not chunk_file.is_file():
                continue
            raw_chunk = chunk_file.read_bytes()
            expected_hash = chunk.get("sha256")
            if not isinstance(expected_hash, str) or hashlib.sha256(raw_chunk).hexdigest() != expected_hash.lower():
                raise ValueError(f"Route chunk checksum mismatch: {filename}")
            if chunk.get("size_bytes") is not None and len(raw_chunk) != chunk["size_bytes"]:
                raise ValueError(f"Route chunk size mismatch: {filename}")
            payload = json.loads(raw_chunk)
            if payload.get("type") != "FeatureCollection" or not isinstance(payload.get("features"), list):
                raise ValueError("Invalid route chunk")
            for feature in payload["features"]:
                feature_id = str(feature.get("id", feature.get("properties", {}).get("relation_id", "")))
                if feature_id:
                    features_by_id[feature_id] = feature
        clipped = clip_route_collection(
            {"type": "FeatureCollection", "features": list(features_by_id.values())},
            west, south, east, north,
        )
        return clipped
    except (OSError, json.JSONDecodeError, TypeError, ValueError) as exc:
        raise HTTPException(500, "Offline hiking route index or chunk is invalid") from exc


def _read_country_route_index(code: str, expected_sha256: str | None = None) -> tuple[dict[str, Any], bytes]:
    active_index_file = (PACKAGE_DIR / f"{code}.routes.index.json").resolve()
    if active_index_file.parent != PACKAGE_DIR.resolve() or not active_index_file.is_file():
        raise HTTPException(404, "Indexed offline hiking routes are not available for this country")
    try:
        if expected_sha256 is not None and not re.fullmatch(r"[a-fA-F0-9]{64}", expected_sha256):
            raise HTTPException(400, "Invalid route index version")
        index_file = active_index_file
        if expected_sha256 is not None:
            active_raw = active_index_file.read_bytes()
            if hashlib.sha256(active_raw).hexdigest() != expected_sha256.lower():
                # Immutable snapshots live beside the chunks. Keep old versions
                # readable while clients finish a viewport request after an update.
                matches = []
                for snapshot in PACKAGE_DIR.glob(f"{code}.routes.*.d/index.json"):
                    snapshot_raw = snapshot.read_bytes()
                    if hashlib.sha256(snapshot_raw).hexdigest() == expected_sha256.lower():
                        matches.append((snapshot, snapshot_raw))
                if len(matches) != 1:
                    raise HTTPException(409, "Requested route package version is no longer available")
                index_file, raw = matches[0]
            else:
                raw = active_raw
        else:
            raw = index_file.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if expected_sha256 is not None and digest != expected_sha256.lower():
            raise ValueError("Route index version mismatch")
        if index_file == active_index_file:
            sidecar = index_file.with_suffix(index_file.suffix + ".sha256")
            match = re.match(r"^([a-fA-F0-9]{64})\s", sidecar.read_text(encoding="utf-8"))
            if not match or match.group(1).lower() != digest:
                raise ValueError("Route index checksum mismatch")
        index = json.loads(raw)
        if not isinstance(index, dict) or index.get("format") != "tura-route-grid-v1" or not isinstance(index.get("chunks"), list):
            raise ValueError("Invalid route index")
        for item in index["chunks"]:
            if (
                not isinstance(item, dict)
                or not isinstance(item.get("id"), str)
                or not isinstance(item.get("file"), str)
                or Path(item["file"]).name != item["file"]
                or not isinstance(item.get("sha256"), str)
                or not re.fullmatch(r"[a-fA-F0-9]{64}", item["sha256"])
                or not isinstance(item.get("size_bytes"), int)
                or item["size_bytes"] < 0
                or not all(isinstance(item.get(key), (int, float)) for key in ("west", "south", "east", "north"))
                or item["west"] >= item["east"]
                or item["south"] >= item["north"]
            ):
                raise ValueError("Invalid route chunk entry")
        directory = index.get("directory", f"{code}.routes.d")
        if not isinstance(directory, str) or Path(directory).name != directory or not directory.startswith(f"{code}.routes.") or not directory.endswith(".d"):
            raise ValueError("Invalid route chunk directory")
        return index, raw
    except (OSError, json.JSONDecodeError, TypeError, ValueError) as exc:
        raise HTTPException(500, "Offline hiking route index is invalid") from exc


@app.get("/api/offline/countries/{country_code}/route-index")
def download_country_route_index(country_code: str) -> Response:
    with _package_read_lock():
        code = country_code.lower()
        if len(code) != 2 or not code.isalpha():
            raise HTTPException(400, "Country code must be a two-letter ISO code")
        index, raw = _read_country_route_index(code)
        digest = hashlib.sha256(raw).hexdigest()
        return Response(
            content=raw,
            media_type="application/json",
            headers={"X-Content-SHA256": digest, "ETag": f'"{digest}"', "Cache-Control": "no-cache"},
        )


@app.get("/api/offline/countries/{country_code}/route-chunks/{chunk_id}")
def download_country_route_chunk(
    country_code: str,
    chunk_id: str,
    index_sha256: str | None = None,
) -> Response:
    with _package_read_lock():
        code = country_code.lower()
        if len(code) != 2 or not code.isalpha():
            raise HTTPException(400, "Country code must be a two-letter ISO code")
        index, _ = _read_country_route_index(code, index_sha256)
        matches = [item for item in index["chunks"] if str(item.get("id")) == chunk_id]
        if len(matches) != 1:
            raise HTTPException(404, "Route chunk not found")
        chunk = matches[0]
        filename = chunk.get("file", "")
        if not isinstance(filename, str) or Path(filename).name != filename:
            raise HTTPException(500, "Offline hiking route chunk metadata is invalid")
        directory = index.get("directory", f"{code}.routes.d")
        chunk_dir = (PACKAGE_DIR / directory).resolve()
        file = (chunk_dir / filename).resolve()
        if chunk_dir.parent != PACKAGE_DIR.resolve() or chunk_dir not in file.parents or not file.is_file():
            raise HTTPException(404, "Offline hiking route chunk is not available")
        try:
            raw = file.read_bytes()
            digest = hashlib.sha256(raw).hexdigest()
            expected_hash = chunk.get("sha256")
            if not isinstance(expected_hash, str) or digest != expected_hash.lower():
                raise ValueError("Route chunk checksum mismatch")
            if chunk.get("size_bytes") is not None and len(raw) != chunk["size_bytes"]:
                raise ValueError("Route chunk size mismatch")
            payload = json.loads(raw)
            if payload.get("type") != "FeatureCollection" or not isinstance(payload.get("features"), list):
                raise ValueError("Invalid route chunk")
        except (OSError, json.JSONDecodeError, TypeError, ValueError) as exc:
            raise HTTPException(500, "Offline hiking route chunk is invalid") from exc
        return Response(
            content=raw,
            media_type="application/geo+json",
            headers={"X-Content-SHA256": digest, "Cache-Control": "public, max-age=3600"},
        )


@app.get("/api/offline/countries/{country_code}/routes")
def download_country_routes(
    country_code: str,
    south: float | None = Query(None, ge=-85, le=85),
    west: float | None = Query(None, ge=-180, le=180),
    north: float | None = Query(None, ge=-85, le=85),
    east: float | None = Query(None, ge=-180, le=180),
) -> Any:
    with _package_read_lock():
        code = country_code.lower()
        if len(code) != 2 or not code.isalpha():
            raise HTTPException(400, "Country code must be a two-letter ISO code")
        supplied = (south is not None, west is not None, north is not None, east is not None)
        if any(supplied) and not all(supplied):
            raise HTTPException(422, "south, west, north and east must be supplied together")
        if not all(supplied):
            # Full-file response is retained only for legacy packages and maintenance.
            file = (PACKAGE_DIR / f"{code}.routes.geojson").resolve()
            if file.parent != PACKAGE_DIR.resolve() or not file.is_file():
                raise HTTPException(404, "Offline hiking routes are not available for this country")
            try:
                handle = file.open("rb")
                size = os.fstat(handle.fileno()).st_size
            except OSError as exc:
                raise HTTPException(404, "Offline hiking routes are not available for this country") from exc

            async def stream_legacy_routes():
                try:
                    while True:
                        block = handle.read(1024 * 1024)
                        if not block:
                            break
                        yield block
                finally:
                    handle.close()

            return StreamingResponse(
                stream_legacy_routes(),
                media_type="application/geo+json",
                headers={
                    "Content-Disposition": f'attachment; filename="{code}.routes.geojson"',
                    "Content-Length": str(size),
                },
            )

        _valid_viewport(south, west, north, east)
        index_file = PACKAGE_DIR / f"{code}.routes.index.json"
        if index_file.is_file():
            _read_country_route_index(code)
            return JSONResponse(
                content=_load_indexed_route_chunks(code, south, west, north, east),
                media_type="application/geo+json",
            )

        # Backward compatibility: legacy single-file country packages are still supported.
        file = (PACKAGE_DIR / f"{code}.routes.geojson").resolve()
        if file.parent != PACKAGE_DIR.resolve() or not file.is_file():
            raise HTTPException(404, "Offline hiking routes are not available for this country")
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise HTTPException(500, "Offline hiking route package is invalid") from exc
        return JSONResponse(
            content=clip_route_collection(data, west, south, east, north),
            media_type="application/geo+json",
        )


@app.get("/api/offline/countries/{country_code}/download")
def download_country(country_code: str, request: Request) -> StreamingResponse:
    code = country_code.lower()
    if len(code) != 2 or not code.isalpha():
        raise HTTPException(400, "Country code must be a two-letter ISO code")

    file = (PACKAGE_DIR / f"{code}.pmtiles").resolve()
    if file.parent != PACKAGE_DIR.resolve():
        raise HTTPException(404, "Offline package is not available for this country")

    # Open the inode while holding the shared lock. The publisher replaces the
    # pathname atomically; an already-open descriptor continues serving the
    # complete previous package even after the lock is released.
    with _package_read_lock():
        try:
            handle = file.open("rb")
            stat = os.fstat(handle.fileno())
        except OSError as exc:
            raise HTTPException(404, "Offline package is not available for this country") from exc

        size = stat.st_size
        modified = stat.st_mtime_ns
        etag = f'"{size:x}-{modified:x}"'
        range_header = request.headers.get("range")
        start, end, status_code = 0, size - 1, 200
        if range_header:
            import re
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
            if not match or (not match.group(1) and not match.group(2)):
                handle.close()
                raise HTTPException(416, "Invalid byte range", headers={"Content-Range": f"bytes */{size}"})
            if not match.group(1):
                suffix = int(match.group(2))
                start = max(0, size - suffix)
            else:
                start = int(match.group(1))
                if match.group(2):
                    end = int(match.group(2))
            if start >= size or start > end:
                handle.close()
                raise HTTPException(416, "Requested range is not satisfiable", headers={"Content-Range": f"bytes */{size}"})
            end = min(end, size - 1)
            status_code = 206

    # Plain function/generator: Starlette runs both in worker threads, so waiting
    # for the package lock or a slow disk cannot stall the event loop.
    def stream_file():
        try:
            handle.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                block = handle.read(min(1024 * 1024, remaining))
                if not block:
                    break
                remaining -= len(block)
                yield block
        finally:
            handle.close()

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(end - start + 1),
        "Content-Disposition": f'attachment; filename="{code}.pmtiles"',
        "ETag": etag,
        "Cache-Control": "public, max-age=3600",
    }
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return StreamingResponse(stream_file(), status_code=status_code, media_type="application/vnd.pmtiles", headers=headers)
