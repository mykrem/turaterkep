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
ENV_VERSION="$(sed -n 's/^TURATERKEP_VERSION=//p' .env.example | tail -n 1)"
[[ "$ENV_VERSION" == "$TAG" ]] || fail ".env.example verziója ($ENV_VERSION) nem egyezik a release taggel ($TAG)."
grep -Fq 'image: ghcr.io/mykrem/turaterkep/frontend:${TURATERKEP_VERSION:-v'"$VERSION_VALUE"} docker-compose.yml || fail "Frontend GHCR image verziózása hibás."
grep -Fq 'image: ghcr.io/mykrem/turaterkep/backend:${TURATERKEP_VERSION:-v'"$VERSION_VALUE"} docker-compose.yml || fail "Backend GHCR image verziózása hibás."
pass "Compose és .env image-verziók egyeznek"
grep -Fq 'APP_VERSION="$(tr -d '\''[:space:]'\'' < VERSION)"' scripts/install-raspberry-pi.sh || fail "A telepítő nem olvassa a VERSION fájlt."
grep -Fq 'TURATERKEP_VERSION=$APP_VERSION' scripts/install-raspberry-pi.sh || fail "A telepítő nem frissíti a kezelt image-verziót."
pass "Telepítő verziószinkronizálása"

[[ -s CHANGELOG.md ]] || fail "CHANGELOG.md hiányzik vagy üres."
grep -Fq "## $VERSION_VALUE" CHANGELOG.md || fail "A CHANGELOG nem tartalmazza a jelenlegi verzió fejlécét."
pass "Changelog verziófejléc"

for required in Dockerfile backend/Dockerfile docker-compose.yml .env.example deploy/nginx.conf; do
  [[ -s "$required" ]] || fail "Hiányzó release fájl: $required"
done
pass "Docker és konfigurációs fájlok"

grep -Fq 'read_only: true' docker-compose.yml || fail "Az API konténer fájlrendszere nem read-only."
grep -Fq 'no-new-privileges:true' docker-compose.yml || fail "Hiányzik a no-new-privileges konténerbeállítás."
grep -A1 'cap_drop:' docker-compose.yml | grep -Fq 'ALL' || fail "Az API konténer nem dobja el az összes Linux capability-t."
grep -Fq 'docker logout ghcr.io' .github/workflows/release.yml || fail "A release nem ellenőrzi a névtelen GHCR hozzáférést."
grep -Fq 'docker pull "ghcr.io/${GITHUB_REPOSITORY,,}/frontend:${IMAGE_TAG}"' .github/workflows/release.yml || fail "Hiányzik a frontend névtelen image pull ellenőrzése."
grep -Fq 'docker pull "ghcr.io/${GITHUB_REPOSITORY,,}/backend:${IMAGE_TAG}"' .github/workflows/release.yml || fail "Hiányzik a backend névtelen image pull ellenőrzése."
pass "Konténerbiztonság és nyilvános image-ellenőrzés"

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

bash scripts/test-build-country-package.sh
pass "PMTiles build és rollback teszt"

bash scripts/test-deploy-hungary-packages.sh
pass "Távoli offline csomagpublikálás és rollback teszt"

if [[ -d data/packages ]] && find data/packages -type f -print -quit | grep -q .; then
  echo "INFO: helyi offline csomagfájlok vannak jelen; ezek nem részei a release image-nek."
fi

echo "Release előellenőrzés kész: $TAG"
