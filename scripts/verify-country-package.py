#!/usr/bin/env python3
"""Validate a generated country PMTiles archive and optional indexed route package."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

HEX = re.compile(r"^[0-9a-f]{64}$")
SAFE_FILE = re.compile(r"^[A-Za-z0-9_.-]+$")


class ValidationError(Exception):
    pass


def digest_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def read_digest(path: Path) -> str:
    try:
        first = path.read_text(encoding="utf-8").split()[0].lower()
    except (OSError, IndexError) as exc:
        raise ValidationError(f"Hiányzó vagy üres checksum fájl: {path}") from exc
    if not HEX.fullmatch(first):
        raise ValidationError(f"Érvénytelen SHA-256 formátum: {path}")
    return first


def verify_digest(path: Path, sidecar: Path) -> str:
    expected = read_digest(sidecar)
    actual = digest_file(path)
    if actual != expected:
        raise ValidationError(f"Checksum eltérés: {path.name}")
    return actual


def validate_package(package_dir: Path, country: str, routes_only: bool = False) -> list[str]:
    messages: list[str] = []
    if not routes_only:
        map_file = package_dir / f"{country}.pmtiles"
        if not map_file.is_file() or map_file.stat().st_size < 127:
            raise ValidationError(f"Hiányzó vagy túl kicsi PMTiles fájl: {map_file}")
        with map_file.open("rb") as stream:
            header = stream.read(127)
        if header[:7] != b"PMTiles":
            raise ValidationError(f"A fájl nem PMTiles formátumú: {map_file}")
        if header[7] != 3:
            raise ValidationError(f"Nem támogatott PMTiles verzió ({header[7]}): {map_file}")
        verify_digest(map_file, package_dir / f"{country}.pmtiles.sha256")
        messages.append(f"PMTiles v3 és SHA-256 rendben ({map_file.stat().st_size} byte)")

    index_file = package_dir / f"{country}.routes.index.json"
    if not index_file.exists():
        legacy = package_dir / f"{country}.routes.geojson"
        if legacy.exists():
            verify_digest(legacy, package_dir / f"{country}.routes.geojson.sha256")
            try:
                payload = json.loads(legacy.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise ValidationError(f"Hibás legacy GeoJSON: {legacy}") from exc
            if payload.get("type") != "FeatureCollection" or not isinstance(payload.get("features"), list):
                raise ValidationError("A legacy útvonalcsomag nem FeatureCollection.")
            messages.append(f"Legacy GeoJSON és SHA-256 rendben ({len(payload['features'])} feature)")
        else:
            if routes_only:
                raise ValidationError("Az útvonalcsomag hiányzik.")
            messages.append("Útvonalcsomag nincs telepítve (csak az alaptérkép ellenőrizhető).")
        return messages

    index_hash = verify_digest(index_file, package_dir / f"{country}.routes.index.json.sha256")
    try:
        index: dict[str, Any] = json.loads(index_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValidationError(f"Hibás útvonal-index JSON: {index_file}") from exc
    if index.get("format") != "tura-route-grid-v1":
        raise ValidationError("Ismeretlen útvonal-index formátum.")
    if index.get("country") != country:
        raise ValidationError("Az útvonal-index országkódja nem egyezik.")
    directory = index.get("directory")
    if not isinstance(directory, str) or not re.fullmatch(rf"{country}\.routes\.\d{{8}}T\d{{6}}Z\.d", directory):
        raise ValidationError("Érvénytelen vagy nem verziózott chunk könyvtár az indexben.")
    chunk_dir = package_dir / directory
    if not chunk_dir.is_dir():
        raise ValidationError(f"Hiányzó chunk könyvtár: {chunk_dir}")
    snapshot = chunk_dir / "index.json"
    if not snapshot.is_file() or digest_file(snapshot) != index_hash:
        raise ValidationError("Az immutable index snapshot nem egyezik az aktív indexszel.")

    chunks = index.get("chunks")
    if not isinstance(chunks, list) or not chunks:
        raise ValidationError("Az útvonal-index nem tartalmaz chunkokat.")
    seen: set[str] = set()
    for chunk in chunks:
        if not isinstance(chunk, dict):
            raise ValidationError("Hibás chunk bejegyzés.")
        chunk_id, filename, expected = chunk.get("id"), chunk.get("file"), chunk.get("sha256")
        if not isinstance(chunk_id, str) or chunk_id in seen:
            raise ValidationError("Hiányzó vagy duplikált chunk ID.")
        seen.add(chunk_id)
        if not isinstance(filename, str) or not SAFE_FILE.fullmatch(filename) or filename in {".", ".."}:
            raise ValidationError(f"Nem biztonságos chunk fájlnév: {filename!r}")
        if not isinstance(expected, str) or not HEX.fullmatch(expected):
            raise ValidationError(f"Érvénytelen chunk checksum: {filename}")
        chunk_path = chunk_dir / filename
        if not chunk_path.is_file():
            raise ValidationError(f"Hiányzó chunk: {chunk_path}")
        if chunk_path.stat().st_size != chunk.get("size_bytes"):
            raise ValidationError(f"Chunk méreteltérés: {filename}")
        if digest_file(chunk_path) != expected:
            raise ValidationError(f"Chunk checksum eltérés: {filename}")
        try:
            data = json.loads(chunk_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValidationError(f"Hibás chunk GeoJSON: {filename}") from exc
        if data.get("type") != "FeatureCollection" or not isinstance(data.get("features"), list):
            raise ValidationError(f"A chunk nem FeatureCollection: {filename}")
        if len(data["features"]) != chunk.get("feature_count"):
            raise ValidationError(f"Feature darabszám eltérés: {filename}")
    if index.get("chunk_count") != len(chunks):
        raise ValidationError("Az index chunk_count értéke nem egyezik a chunkok számával.")
    messages.append(f"Index SHA-256 és {len(chunks)} route chunk rendben")
    return messages


def self_test() -> None:
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        country = "hu"
        pmtiles = root / "hu.pmtiles"
        pmtiles.write_bytes(b"PMTiles" + bytes([3]) + bytes(119))
        (root / "hu.pmtiles.sha256").write_text(f"{digest_file(pmtiles)}  hu.pmtiles\n")
        version = "hu.routes.20261202T120000Z.d"
        directory = root / version
        directory.mkdir()
        geojson = {"type": "FeatureCollection", "features": []}
        raw = json.dumps(geojson, separators=(",", ":")).encode()
        (directory / "g1_1.geojson").write_bytes(raw)
        index = {
            "format": "tura-route-grid-v1", "country": country, "directory": version,
            "chunk_count": 1, "chunks": [{
                "id": "1:1", "file": "g1_1.geojson", "size_bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(), "feature_count": 0,
            }],
        }
        index_raw = json.dumps(index, separators=(",", ":")).encode()
        index_path = root / "hu.routes.index.json"
        index_path.write_bytes(index_raw)
        (root / "hu.routes.index.json.sha256").write_text(f"{hashlib.sha256(index_raw).hexdigest()}  hu.routes.index.json\n")
        (directory / "index.json").write_bytes(index_raw)
        validate_package(root, country)
        validate_package(root, country, routes_only=True)

        chunk_path = directory / "g1_1.geojson"
        chunk_path.write_bytes(b"{}")
        try:
            validate_package(root, country)
        except ValidationError:
            pass
        else:
            raise AssertionError("A sérült route chunkot a validátornak el kell utasítania.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package_dir", nargs="?", type=Path, default=Path("data/packages"))
    parser.add_argument("--country", default="hu", help="Kétbetűs ISO országkód (alapértelmezés: hu)")
    parser.add_argument("--self-test", action="store_true", help="Ideiglenes tesztcsomaggal ellenőrzi a validátort")
    parser.add_argument("--routes-only", action="store_true", help="Csak az útvonalcsomagot ellenőrzi; PMTiles nem szükséges")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        print("OK: a csomagvalidátor önellenőrzése sikeres.")
        return 0
    country = args.country.lower()
    if not re.fullmatch(r"[a-z]{2}", country):
        parser.error("--country értéke kétbetűs ISO kód legyen.")
    try:
        for message in validate_package(args.package_dir, country, routes_only=args.routes_only):
            print(f"OK: {message}")
    except ValidationError as exc:
        print(f"HIBA: {exc}", file=sys.stderr)
        return 1
    print(f"Országcsomag ellenőrzése kész: {country.upper()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
