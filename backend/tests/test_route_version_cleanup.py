import importlib.util
import json
import os
import time
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "cleanup-route-versions.py"
SPEC = importlib.util.spec_from_file_location("cleanup_route_versions", SCRIPT)
cleanup_module = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(cleanup_module)


def make_version(package_dir: Path, name: str, *, age_hours: int = 400) -> Path:
    path = package_dir / name
    path.mkdir()
    (path / "index.json").write_text("{}", encoding="utf-8")
    old_time = time.time() - age_hours * 3600
    os.utime(path, (old_time, old_time))
    return path


def test_cleanup_dry_run_preserves_active_and_newest_versions(tmp_path, capsys):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    old = make_version(package_dir, "hu.routes.20260101T000000Z.d")
    previous = make_version(package_dir, "hu.routes.20260102T000000Z.d")
    active = make_version(package_dir, "hu.routes.20260103T000000Z.d")
    (package_dir / "hu.routes.index.json").write_text(json.dumps({
        "format": "tura-route-grid-v1",
        "directory": active.name,
        "chunks": [],
    }), encoding="utf-8")

    cleanup_module.cleanup(package_dir, keep=2, min_age_hours=168, apply=False)

    assert old.is_dir()
    assert previous.is_dir()
    assert active.is_dir()
    output = capsys.readouterr().out
    assert f"WOULD DELETE {old.name}" in output
    assert f"KEEP {active.name}" in output


def test_cleanup_apply_deletes_only_expired_unprotected_versions(tmp_path):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    old = make_version(package_dir, "hu.routes.20260101T000000Z.d")
    previous = make_version(package_dir, "hu.routes.20260102T000000Z.d")
    active = make_version(package_dir, "hu.routes.20260103T000000Z.d")
    (package_dir / "hu.routes.index.json").write_text(json.dumps({
        "format": "tura-route-grid-v1",
        "directory": active.name,
        "chunks": [],
    }), encoding="utf-8")

    removed = cleanup_module.cleanup(package_dir, keep=2, min_age_hours=168, apply=True)

    assert removed > 0
    assert not old.exists()
    assert previous.is_dir()
    assert active.is_dir()


def test_cleanup_refuses_invalid_active_index(tmp_path):
    package_dir = tmp_path / "packages"
    package_dir.mkdir()
    old = make_version(package_dir, "hu.routes.20260101T000000Z.d")
    (package_dir / "hu.routes.index.json").write_text("{invalid", encoding="utf-8")

    try:
        cleanup_module.cleanup(package_dir, keep=1, min_age_hours=0, apply=True)
    except ValueError as exc:
        assert "aktív index nem olvasható" in str(exc)
    else:
        raise AssertionError("Invalid active index must stop cleanup")
    assert old.is_dir()
