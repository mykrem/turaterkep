#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

fail() {
  echo "RELEASE CHECK FAILED: $*" >&2
  exit 1
}
pass() {
  echo "OK: $*"
}

[[ -s VERSION ]] || fail "VERSION fájl hiányzik vagy üres."
VERSION_VALUE="$(tr -d '[:space:]' < VERSION)"
[[ "$VERSION_VALUE" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || fail "Érvénytelen verzió: $VERSION_VALUE"
TAG="v$VERSION_VALUE"
if [[ -n "${RELEASE_REF:-}" && "$RELEASE_REF" != "$TAG" ]]; then
  fail "A release ref ($RELEASE_REF) nem egyezik a VERSION fájllal ($TAG)."
fi
pass "Verzió: $TAG"

[[ -s CHANGELOG.md ]] || fail "CHANGELOG.md hiányzik vagy üres."
grep -Fq "## $VERSION_VALUE" CHANGELOG.md || fail "A CHANGELOG nem tartalmazza a jelenlegi verzió fejlécét."
pass "Changelog verziófejléc"

for required in Dockerfile backend/Dockerfile docker-compose.yml .env.example deploy/nginx.conf; do
  [[ -s "$required" ]] || fail "Hiányzó release fájl: $required"
done
pass "Docker és konfigurációs fájlok"

command -v docker >/dev/null 2>&1 || fail "Docker nem található."
docker compose config --quiet || fail "A Docker Compose konfiguráció érvénytelen."
pass "Docker Compose konfiguráció"

for file in scripts/*.sh; do
  bash -n "$file" || fail "Shell szintaxis hiba: $file"
done
pass "Shell scriptek szintaxisa"

python3 -m py_compile scripts/cleanup-route-versions.py scripts/verify-country-package.py
python3 scripts/verify-country-package.py --self-test
pass "Python karbantartó és offline csomagvalidátor"

if [[ -d data/packages ]] && find data/packages -type f -print -quit | grep -q .; then
  echo "INFO: helyi offline csomagfájlok vannak jelen; ezek nem részei a release image-nek."
fi

echo "Release előellenőrzés kész: $TAG"
