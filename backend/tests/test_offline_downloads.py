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
