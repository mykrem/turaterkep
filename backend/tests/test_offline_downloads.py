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
