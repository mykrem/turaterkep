#!/usr/bin/env python3
"""Safely prune obsolete immutable route package versions (dry-run by default)."""
from __future__ import annotations

import argparse
import fcntl
import json
import re
import shutil
import sys
import time
from pathlib import Path

VERSION_DIR_RE = re.compile(r"^(?P<country>[a-z]{2})\.routes\.(?P<build>\d{8}T\d{6}Z)\.d$")


def directory_size(path: Path) -> int:
    total = 0
    for item in path.rglob("*"):
        if item.is_symlink():
            continue
        if item.is_file():
            try:
                total += item.stat().st_size
            except OSError:
                pass
    return total


def active_directory(package_dir: Path, country: str) -> str | None:
    index_path = package_dir / f"{country}.routes.index.json"
    if not index_path.is_file():
        return None
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
        directory = index.get("directory") if isinstance(index, dict) else None
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Az aktív index nem olvasható: {index_path}") from exc
    if not isinstance(directory, str) or Path(directory).name != directory:
        raise ValueError(f"Az aktív index könyvtárneve érvénytelen: {index_path}")
    if not VERSION_DIR_RE.fullmatch(directory) or not directory.startswith(f"{country}.routes."):
        raise ValueError(f"Az aktív index nem verziózott útvonal-könyvtárra mutat: {directory}")
    target = package_dir / directory
    if target.is_symlink() or not target.is_dir() or target.resolve().parent != package_dir.resolve():
        raise ValueError(f"Az aktív útvonal-könyvtár hiányzik vagy nem biztonságos: {target}")
    return directory


def cleanup(
    package_dir: Path, *, keep: int, max_versions: int, max_country_bytes: int,
    min_age_hours: float, apply: bool, country_filter: str | None = None,
) -> dict[str, int]:
    package_dir = package_dir.resolve()
    if not package_dir.is_dir():
        raise ValueError(f"A csomagkönyvtár nem található: {package_dir}")
    if keep < 1 or max_versions < keep or max_country_bytes < 0 or min_age_hours < 0:
        raise ValueError("Érvénytelen retention beállítás")
    lock_path = package_dir / ".route-package.lock"
    totals = {"removed_bytes": 0, "removed_versions": 0, "remaining_bytes": 0, "remaining_versions": 0}

    # The builder takes the same exclusive lock before creating or publishing a build.
    with lock_path.open("a+") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        now = time.time()
        countries = {country_filter} if country_filter else {
            match.group("country")
            for path in package_dir.iterdir()
            if (match := VERSION_DIR_RE.fullmatch(path.name))
        }
        for country in sorted(countries):
            if not isinstance(country, str) or not re.fullmatch(r"[a-z]{2}", country):
                raise ValueError(f"Érvénytelen országkód: {country}")
            active = active_directory(package_dir, country)
            versions = []
            for path in package_dir.iterdir():
                match = VERSION_DIR_RE.fullmatch(path.name)
                if not match or match.group("country") != country:
                    continue
                if path.is_symlink() or not path.is_dir() or path.resolve().parent != package_dir:
                    print(f"SKIP nem biztonságos könyvtár: {path.name}")
                    continue
                stat = path.stat()
                versions.append((match.group("build"), path, stat.st_mtime, directory_size(path)))
            versions.sort(key=lambda item: item[0], reverse=True)
            protected = {item[1].name for item in versions[:keep]}
            if active:
                protected.add(active)
            for _, path, modified, _ in versions:
                if max(0.0, (now - modified) / 3600) < min_age_hours:
                    protected.add(path.name)
            newest = {item[1].name for item in versions[:keep]}
            for _, path, modified, size in versions:
                if path.name in protected:
                    age_hours = max(0.0, (now - modified) / 3600)
                    reason = "aktív" if path.name == active else "megtartási keret" if path.name in newest else "türelmi idő"
                    print(f"KEEP {path.name} ({size} byte, {age_hours:.1f} óra; {reason})")

            remaining_count = len(versions)
            remaining_bytes = sum(item[3] for item in versions)
            candidates = [item for item in reversed(versions) if item[1].name not in protected]
            for _, path, modified, size in candidates:
                if remaining_count <= max_versions and (
                    max_country_bytes == 0 or remaining_bytes <= max_country_bytes
                ):
                    break
                age_hours = max(0.0, (now - modified) / 3600)
                action = "DELETE" if apply else "WOULD DELETE"
                print(f"{action} {path.name} ({size} byte, {age_hours:.1f} óra; keret túllépve)")
                if apply:
                    shutil.rmtree(path)
                    totals["removed_bytes"] += size
                    totals["removed_versions"] += 1
                remaining_count -= 1
                remaining_bytes -= size

            totals["remaining_bytes"] += remaining_bytes
            totals["remaining_versions"] += remaining_count
            if remaining_count > max_versions:
                print(f"FIGYELEM {country}: {remaining_count} verzió marad; a védett verziók miatt a darabszámkeret nem tartható.")
            if max_country_bytes and remaining_bytes > max_country_bytes:
                print(f"FIGYELEM {country}: {remaining_bytes} byte marad; a védett verziók miatt a tárhelykeret nem tartható.")

        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)

    if apply:
        print(f"Törölt verziók: {totals['removed_versions']}; felszabadított tárhely: {totals['removed_bytes']} byte")
    else:
        print("Próbaüzem: nem történt törlés. A tényleges végrehajtáshoz használd az --apply kapcsolót.")
    print(f"Megmaradó verziók összesen: {totals['remaining_versions']}; méretük: {totals['remaining_bytes']} byte")
    return totals


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package-dir", type=Path, default=Path(__file__).resolve().parents[1] / "data" / "packages")
    parser.add_argument("--country", help="Csak egy ország kétbetűs ISO-kódja (pl. hu)")
    parser.add_argument("--keep", type=int, default=2, help="Legalább ennyi legújabb verzió maradjon meg országonként")
    parser.add_argument("--max-versions", type=int, default=4, help="Maximális verziószám országonként (alapérték: 4)")
    parser.add_argument("--max-country-bytes", type=int, default=8 * 1024**3, help="Országonkénti tárhelykeret byte-ban; 0 = korlátlan (alapérték: 8 GiB)")
    parser.add_argument("--min-age-hours", type=float, default=168, help="Ennél fiatalabb verzió nem törölhető (alapérték: 168 óra)")
    parser.add_argument("--apply", action="store_true", help="Tényleges törlés; alapértelmezésben csak próbaüzem")
    args = parser.parse_args()
    if args.keep < 1 or args.max_versions < args.keep or args.max_country_bytes < 0 or args.min_age_hours < 0:
        parser.error("--keep >= 1, --max-versions >= --keep, a méretkeret és az életkor nem lehet negatív")
    try:
        cleanup(
            args.package_dir, keep=args.keep, max_versions=args.max_versions,
            max_country_bytes=args.max_country_bytes, min_age_hours=args.min_age_hours,
            apply=args.apply, country_filter=args.country.lower() if args.country else None,
        )
    except (OSError, ValueError) as exc:
        print(f"Hiba: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
