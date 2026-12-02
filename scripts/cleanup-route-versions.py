#!/usr/bin/env python3
"""Safely prune obsolete immutable country route package versions.

Dry-run is the default. Use --apply to delete directories. The active index
directory is always protected, as are the newest --keep versions and every
version younger than --min-age-hours.
"""
from __future__ import annotations

import argparse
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
        if item.is_file() and not item.is_symlink():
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
    except (OSError, json.JSONDecodeError):
        raise ValueError(f"Az aktív index nem olvasható: {index_path}")
    if not isinstance(directory, str) or Path(directory).name != directory:
        raise ValueError(f"Az aktív index könyvtárneve érvénytelen: {index_path}")
    if not VERSION_DIR_RE.fullmatch(directory) or not directory.startswith(f"{country}.routes."):
        raise ValueError(f"Az aktív index nem verziózott útvonal-könyvtárra mutat: {directory}")
    target = package_dir / directory
    if target.is_symlink() or not target.is_dir() or target.resolve().parent != package_dir.resolve():
        raise ValueError(f"Az aktív útvonal-könyvtár hiányzik vagy nem biztonságos: {target}")
    return directory


def cleanup(package_dir: Path, *, keep: int, min_age_hours: float, apply: bool, country_filter: str | None = None) -> int:
    package_dir = package_dir.resolve()
    if not package_dir.is_dir():
        raise ValueError(f"A csomagkönyvtár nem található: {package_dir}")
    now = time.time()
    countries = {country_filter} if country_filter else {
        match.group("country")
        for path in package_dir.iterdir()
        if (match := VERSION_DIR_RE.fullmatch(path.name))
    }
    total_removed = 0
    for country in sorted(countries):
        if not re.fullmatch(r"[a-z]{2}", country):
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
        for build, path, modified, size in versions:
            age_hours = max(0.0, (now - modified) / 3600)
            if path.name in protected or age_hours < min_age_hours:
                reason = "aktív" if path.name == active else "megtartási keret" if path.name in protected else "türelmi idő"
                print(f"KEEP {path.name} ({size} byte, {age_hours:.1f} óra; {reason})")
                continue
            action = "DELETE" if apply else "WOULD DELETE"
            print(f"{action} {path.name} ({size} byte, {age_hours:.1f} óra)")
            if apply:
                shutil.rmtree(path)
                total_removed += size
    print(f"Felszabadítható/törölt tárhely: {total_removed} byte" if apply else "Ellenőrzés kész; törlés nem történt. Használd az --apply kapcsolót a törléshez.")
    return total_removed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package-dir", type=Path, default=Path(__file__).resolve().parents[1] / "data" / "packages")
    parser.add_argument("--country", help="Csak egy ország kétbetűs ISO-kódja (pl. hu)")
    parser.add_argument("--keep", type=int, default=2, help="Ennyi legújabb verzió maradjon meg országonként (alapértelmezés: 2)")
    parser.add_argument("--min-age-hours", type=float, default=168, help="Ennél fiatalabb verzió nem törölhető (alapértelmezés: 168 óra)")
    parser.add_argument("--apply", action="store_true", help="A törlés tényleges végrehajtása; enélkül csak próbaüzem")
    args = parser.parse_args()
    if args.keep < 1 or args.min_age_hours < 0:
        parser.error("--keep legalább 1, --min-age-hours legalább 0 legyen")
    try:
        cleanup(args.package_dir, keep=args.keep, min_age_hours=args.min_age_hours, apply=args.apply,
                country_filter=args.country.lower() if args.country else None)
    except (OSError, ValueError) as exc:
        print(f"Hiba: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
