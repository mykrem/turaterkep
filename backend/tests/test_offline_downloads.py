from fastapi.testclient import TestClient

from app.main import app
import app.main as main


def test_country_package_supports_byte_range_download(tmp_path, monkeypatch):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    (package_dir / "hu.pmtiles").write_bytes(b"0123456789abcdef")
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/download",
        headers={"Range": "bytes=3-8"},
    )

    assert response.status_code == 206
    assert response.content == b"345678"
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["content-range"] == "bytes 3-8/16"
    assert response.headers["content-length"] == "6"


def test_country_package_rejects_unsatisfiable_range(tmp_path, monkeypatch):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    (package_dir / "hu.pmtiles").write_bytes(b"012345")
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/download",
        headers={"Range": "bytes=99-120"},
    )

    assert response.status_code == 416
    assert response.headers["content-range"] == "bytes */6"


def test_country_manifest_includes_sha256_checksum(tmp_path, monkeypatch):
    import hashlib

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    package = package_dir / "hu.pmtiles"
    package.write_bytes(b"test-pmtiles-data")
    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    (package_dir / "hu.pmtiles.sha256").write_text(
        f"{digest}  hu.pmtiles\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get("/api/offline/countries")

    assert response.status_code == 200
    assert response.json()["packages"][0]["sha256"] == digest


def test_country_manifest_marks_missing_checksum_as_unverified(tmp_path, monkeypatch):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    (package_dir / "hu.pmtiles").write_bytes(b"test-pmtiles-data")
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get("/api/offline/countries")

    assert response.status_code == 200
    assert response.json()["packages"][0]["sha256"] is None



def test_country_manifest_includes_verified_route_package(tmp_path, monkeypatch):
    import hashlib

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    (package_dir / "hu.pmtiles").write_bytes(b"map")
    (package_dir / "hu.pmtiles.sha256").write_text(
        f"{hashlib.sha256(b'map').hexdigest()}  hu.pmtiles\\n",
        encoding="utf-8",
    )
    route_data = b'{"type":"FeatureCollection","features":[]}'
    (package_dir / "hu.routes.geojson").write_bytes(route_data)
    route_digest = hashlib.sha256(route_data).hexdigest()
    (package_dir / "hu.routes.geojson.sha256").write_text(
        f"{route_digest}  hu.routes.geojson\\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get("/api/offline/countries")

    assert response.status_code == 200
    package = response.json()["packages"][0]
    assert package["routes_sha256"] == route_digest
    assert package["routes_size_bytes"] == len(route_data)
    assert package["routes_download_url"] == "/api/offline/countries/hu/routes"


def test_country_route_package_download(tmp_path, monkeypatch):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    route_data = b'{"type":"FeatureCollection","features":[]}'
    (package_dir / "hu.routes.geojson").write_bytes(route_data)
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get("/api/offline/countries/hu/routes")

    assert response.status_code == 200
    assert response.content == route_data
    assert response.headers["content-type"].startswith("application/geo+json")



def test_country_route_endpoint_clips_lines_to_requested_viewport(tmp_path, monkeypatch):
    import json

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    route_data = {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature",
            "id": "42",
            "properties": {"name": "Viewport trail", "official": False},
            "geometry": {"type": "MultiLineString", "coordinates": [
                [[0, 0], [10, 10]],
                [[20, 20], [21, 21]],
            ]},
        }],
    }
    (package_dir / "hu.routes.geojson").write_text(json.dumps(route_data), encoding="utf-8")
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/routes",
        params={"west": 2, "south": 2, "east": 4, "north": 4},
    )

    assert response.status_code == 200
    features = response.json()["features"]
    assert len(features) == 1
    assert features[0]["id"] == "42"
    assert features[0]["geometry"]["type"] == "MultiLineString"
    assert features[0]["geometry"]["coordinates"] == [[[2.0, 2.0], [4.0, 4.0]]]


def test_country_route_endpoint_requires_all_viewport_bounds(tmp_path, monkeypatch):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    (package_dir / "hu.routes.geojson").write_text(
        '{"type":"FeatureCollection","features":[]}', encoding="utf-8"
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/routes",
        params={"west": 1, "south": 1},
    )

    assert response.status_code == 422


def test_country_route_endpoint_uses_only_intersecting_spatial_chunks(tmp_path, monkeypatch):
    import hashlib
    import json

    package_dir = tmp_path / "packages"
    chunk_dir = package_dir / "hu.routes.d"
    chunk_dir.mkdir(parents=True)
    (package_dir / "hu.routes.geojson").write_text(
        '{"type":"FeatureCollection","features":[]}', encoding="utf-8"
    )
    nearby = {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature", "id": "near",
            "properties": {"name": "Nearby", "official": False},
            "geometry": {"type": "MultiLineString", "coordinates": [[[18.1, 47.1], [18.2, 47.2]]]},
        }],
    }
    distant = {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature", "id": "far",
            "properties": {"name": "Far away", "official": False},
            "geometry": {"type": "MultiLineString", "coordinates": [[[25.1, 47.1], [25.2, 47.2]]]},
        }],
    }
    chunk_records = []
    for filename, bounds, payload in [
        ("g18_47.geojson", (18, 47, 19, 48), nearby),
        ("g25_47.geojson", (25, 47, 26, 48), distant),
    ]:
        raw = json.dumps(payload).encode("utf-8")
        (chunk_dir / filename).write_bytes(raw)
        west, south, east, north = bounds
        chunk_records.append({
            "id": filename[1:-8].replace("_", ":"),
            "file": filename, "west": west, "south": south, "east": east, "north": north,
            "size_bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
        })
    index_raw = json.dumps({
        "format": "tura-route-grid-v1", "chunks": chunk_records,
    }).encode("utf-8")
    index_file = package_dir / "hu.routes.index.json"
    index_file.write_bytes(index_raw)
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{hashlib.sha256(index_raw).hexdigest()}  hu.routes.index.json\\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/routes",
        params={"west": 18, "south": 47, "east": 19, "north": 48},
    )

    assert response.status_code == 200
    assert [feature["id"] for feature in response.json()["features"]] == ["near"]


def test_country_route_endpoint_falls_back_to_legacy_geojson_without_index(tmp_path, monkeypatch):
    import json

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    data = {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature", "id": "legacy",
            "properties": {"official": False},
            "geometry": {"type": "MultiLineString", "coordinates": [[[1, 1], [2, 2]]]},
        }],
    }
    (package_dir / "hu.routes.geojson").write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/routes",
        params={"west": 0, "south": 0, "east": 3, "north": 3},
    )

    assert response.status_code == 200
    assert response.json()["features"][0]["id"] == "legacy"


def test_country_route_index_and_chunk_endpoints_verify_and_serve_data(tmp_path, monkeypatch):
    import hashlib
    import json

    package_dir = tmp_path / "packages"
    chunk_dir = package_dir / "hu.routes.test.d"
    chunk_dir.mkdir(parents=True)
    chunk_data = {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature", "id": "42",
            "properties": {"name": "Indexed trail", "official": False},
            "geometry": {"type": "MultiLineString", "coordinates": [[[18, 47], [18.1, 47.1]]]},
        }],
    }
    raw_chunk = json.dumps(chunk_data, separators=(",", ":")).encode()
    (chunk_dir / "g18_47.geojson").write_bytes(raw_chunk)
    index_data = {
        "format": "tura-route-grid-v1",
        "directory": "hu.routes.test.d",
        "chunks": [{
            "id": "18:47", "file": "g18_47.geojson",
            "west": 18, "south": 47, "east": 19, "north": 48,
            "size_bytes": len(raw_chunk), "sha256": hashlib.sha256(raw_chunk).hexdigest(),
        }],
    }
    raw_index = json.dumps(index_data, separators=(",", ":")).encode()
    index_file = package_dir / "hu.routes.index.json"
    index_file.write_bytes(raw_index)
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{hashlib.sha256(raw_index).hexdigest()}  hu.routes.index.json\\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    client = TestClient(app)
    index_response = client.get("/api/offline/countries/hu/route-index")
    chunk_response = client.get("/api/offline/countries/hu/route-chunks/18:47")

    assert index_response.status_code == 200
    assert index_response.content == raw_index
    assert index_response.headers["x-content-sha256"] == hashlib.sha256(raw_index).hexdigest()
    assert chunk_response.status_code == 200
    assert chunk_response.content == raw_chunk
    assert chunk_response.headers["x-content-sha256"] == hashlib.sha256(raw_chunk).hexdigest()
    assert chunk_response.headers["content-type"].startswith("application/geo+json")


def test_country_route_index_endpoint_rejects_invalid_checksum(tmp_path, monkeypatch):
    import json

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    index_file = package_dir / "hu.routes.index.json"
    index_file.write_text(json.dumps({"format": "tura-route-grid-v1", "chunks": []}), encoding="utf-8")
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{'0' * 64}  hu.routes.index.json\\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get("/api/offline/countries/hu/route-index")

    assert response.status_code == 500
    assert response.json()["detail"] == "Offline hiking route index is invalid"


def test_country_catalogue_marks_checksum_verified_indexed_routes(tmp_path, monkeypatch):
    import hashlib
    import json

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    map_data = b"pmtiles"
    (package_dir / "hu.pmtiles").write_bytes(map_data)
    (package_dir / "hu.pmtiles.sha256").write_text(
        f"{hashlib.sha256(map_data).hexdigest()}  hu.pmtiles\\n",
        encoding="utf-8",
    )
    index_data = json.dumps({
        "format": "tura-route-grid-v1",
        "directory": "hu.routes.build.d",
        "chunks": [],
    }, separators=(",", ":")).encode()
    (package_dir / "hu.routes.index.json").write_bytes(index_data)
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{hashlib.sha256(index_data).hexdigest()}  hu.routes.index.json\\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get("/api/offline/countries")

    assert response.status_code == 200
    package = response.json()["packages"][0]
    assert package["routes_indexed"] is True
    assert package["routes_sha256"] == hashlib.sha256(index_data).hexdigest()
    assert package["routes_version"] == hashlib.sha256(index_data).hexdigest()
    assert package["routes_size_bytes"] == len(index_data)


def test_country_route_chunk_can_finish_against_previous_index_version(tmp_path, monkeypatch):
    import hashlib
    import json

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    versions = [
        ("hu.routes.old.d", "old", "Old version trail"),
        ("hu.routes.new.d", "new", "New version trail"),
    ]
    index_hashes = {}
    for directory, filename, name in versions:
        version_dir = package_dir / directory
        version_dir.mkdir()
        chunk = {
            "type": "FeatureCollection",
            "features": [{
                "type": "Feature", "id": name,
                "properties": {"name": name, "official": False},
                "geometry": {"type": "MultiLineString", "coordinates": [[[18, 47], [18.1, 47.1]]]},
            }],
        }
        raw_chunk = json.dumps(chunk, separators=(",", ":")).encode()
        (version_dir / f"{filename}.geojson").write_bytes(raw_chunk)
        index = {
            "format": "tura-route-grid-v1",
            "directory": directory,
            "chunks": [{
                "id": "18:47", "file": f"{filename}.geojson",
                "west": 18, "south": 47, "east": 19, "north": 48,
                "size_bytes": len(raw_chunk), "sha256": hashlib.sha256(raw_chunk).hexdigest(),
            }],
        }
        raw_index = json.dumps(index, separators=(",", ":")).encode()
        (version_dir / "index.json").write_bytes(raw_index)
        index_hashes[directory] = hashlib.sha256(raw_index).hexdigest()

    active_index = (package_dir / "hu.routes.new.d" / "index.json").read_bytes()
    (package_dir / "hu.routes.index.json").write_bytes(active_index)
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{index_hashes['hu.routes.new.d']}  hu.routes.index.json\\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/route-chunks/18:47",
        params={"index_sha256": index_hashes["hu.routes.old.d"]},
    )

    assert response.status_code == 200
    assert response.json()["features"][0]["id"] == "Old version trail"


def test_country_route_chunk_returns_conflict_when_requested_snapshot_was_pruned(tmp_path, monkeypatch):
    import hashlib
    import json

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    active_dir = package_dir / "hu.routes.active.d"
    active_dir.mkdir()
    active_index = {
        "format": "tura-route-grid-v1",
        "directory": active_dir.name,
        "chunks": [],
    }
    raw_index = json.dumps(active_index, separators=(",", ":")).encode()
    (active_dir / "index.json").write_bytes(raw_index)
    (package_dir / "hu.routes.index.json").write_bytes(raw_index)
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{hashlib.sha256(raw_index).hexdigest()}  hu.routes.index.json\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    response = TestClient(app).get(
        "/api/offline/countries/hu/route-chunks/18:47",
        params={"index_sha256": "a" * 64},
    )

    assert response.status_code == 409
    assert response.json()["detail"] == "Requested route package version is no longer available"


def test_country_manifest_returns_empty_when_package_directory_is_missing(tmp_path, monkeypatch):
    missing_package_dir = tmp_path / "not-created"
    monkeypatch.setattr(main, "PACKAGE_DIR", missing_package_dir)

    response = TestClient(app).get("/api/offline/countries")

    assert response.status_code == 200
    assert response.json() == {"packages": [], "count": 0}
    assert not missing_package_dir.exists()


def test_route_index_endpoint_waits_for_exclusive_package_publication_lock(tmp_path, monkeypatch):
    import fcntl
    import hashlib
    import json
    import os
    import threading
    import time
    from contextlib import contextmanager

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    index = json.dumps({"format": "tura-route-grid-v1", "chunks": []}).encode()
    (package_dir / "hu.routes.index.json").write_bytes(index)
    (package_dir / "hu.routes.index.json.sha256").write_text(
        f"{hashlib.sha256(index).hexdigest()}  hu.routes.index.json\n", encoding="utf-8"
    )
    lock_path = package_dir / ".route-package.lock"
    lock_path.touch()
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    lock_fd = os.open(lock_path, os.O_RDONLY)
    fcntl.flock(lock_fd, fcntl.LOCK_EX)
    attempting = threading.Event()
    finished = threading.Event()
    result = {}
    original_lock = main._package_read_lock

    @contextmanager
    def observed_lock():
        attempting.set()
        with original_lock():
            yield

    monkeypatch.setattr(main, "_package_read_lock", observed_lock)

    def request_index():
        result["response"] = TestClient(app).get("/api/offline/countries/hu/route-index")
        finished.set()

    worker = threading.Thread(target=request_index)
    worker.start()
    try:
        assert attempting.wait(timeout=3), "The API request did not reach the package read lock"
        time.sleep(0.15)
        assert not finished.is_set(), "The API reader must wait while a publisher holds the exclusive lock"
    finally:
        fcntl.flock(lock_fd, fcntl.LOCK_UN)
        os.close(lock_fd)
    worker.join(timeout=3)

    assert finished.is_set()
    assert result["response"].status_code == 200
    assert result["response"].content == index


def test_pmtiles_download_keeps_open_snapshot_when_publisher_replaces_path(tmp_path, monkeypatch):
    from contextlib import contextmanager
    import os

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    package = package_dir / "hu.pmtiles"
    package.write_bytes(b"previous-complete-package")
    replacement = package_dir / "hu.pmtiles.next"
    replacement.write_bytes(b"new-complete-package")
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    @contextmanager
    def replace_after_reader_opens():
        yield
        os.replace(replacement, package)

    monkeypatch.setattr(main, "_package_read_lock", replace_after_reader_opens)

    response = TestClient(app).get("/api/offline/countries/hu/download")

    assert response.status_code == 200
    assert response.content == b"previous-complete-package"
    assert package.read_bytes() == b"new-complete-package"


def test_legacy_route_download_keeps_open_snapshot_when_publisher_replaces_path(tmp_path, monkeypatch):
    from contextlib import contextmanager
    import os

    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    package = package_dir / "hu.routes.geojson"
    package.write_bytes(b'{"type":"FeatureCollection","features":[{"id":"old"}]}')
    replacement = package_dir / "hu.routes.geojson.next"
    replacement.write_bytes(b'{"type":"FeatureCollection","features":[{"id":"new"}]}')
    monkeypatch.setattr(main, "PACKAGE_DIR", package_dir)

    @contextmanager
    def replace_after_reader_opens():
        yield
        os.replace(replacement, package)

    monkeypatch.setattr(main, "_package_read_lock", replace_after_reader_opens)

    response = TestClient(app).get("/api/offline/countries/hu/routes")

    assert response.status_code == 200
    assert b'"old"' in response.content
    assert b'"new"' not in response.content
    assert package.read_bytes() == b'{"type":"FeatureCollection","features":[{"id":"new"}]}'
