#!/usr/bin/env bash
set -Eeuo pipefail

# One-line Raspberry Pi bootstrap:
# curl -fsSL https://raw.githubusercontent.com/mykrem/turaterkep/main/scripts/install-raspberry-pi.sh | sudo bash

REPOSITORY="https://github.com/mykrem/turaterkep"
BRANCH="${TURATERKEP_BRANCH:-main}"
INSTALL_DIR="${TURATERKEP_INSTALL_DIR:-/opt/turaterkep}"
START_STACK=true

usage() {
  cat <<'EOF'
Túratérkép egysoros Raspberry Pi telepítő

Futtatás:
  curl -fsSL https://raw.githubusercontent.com/mykrem/turaterkep/main/scripts/install-raspberry-pi.sh | sudo bash

Opcionális környezeti változók:
  TURATERKEP_INSTALL_DIR=/opt/turaterkep
  TURATERKEP_BRANCH=main

A telepítő Debian 12+ ARM64 rendszert vár. Szükség esetén telepíti a Docker Engine-t
és a Compose plugint, letölti az alkalmazást, megőrzi a meglévő .env/data/backups
tartalmat, majd Docker Compose segítségével elindítja a konténereket.
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then usage; exit 0; fi
if [[ $# -ne 0 ]]; then echo "Ez az egysoros telepítő nem fogad parancssori opciókat." >&2; usage >&2; exit 2; fi
if [[ "$(id -u)" -ne 0 ]]; then echo "Root jogosultság szükséges. Használd a curl | sudo bash formát." >&2; exit 1; fi
if [[ ! -r /etc/os-release ]]; then echo "Nem olvasható az /etc/os-release." >&2; exit 1; fi
. /etc/os-release
if [[ "${ID:-}" != "debian" || "${VERSION_ID%%.*}" -lt 12 ]]; then
  echo "Debian 12 vagy újabb szükséges; észlelt rendszer: ${PRETTY_NAME:-ismeretlen}" >&2
  exit 1
fi
ARCH="$(dpkg --print-architecture)"
if [[ "$ARCH" != "arm64" ]]; then
  echo "ARM64 Debian szükséges; észlelt architektúra: $ARCH" >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "[1/5] Docker Engine és Compose telepítése"
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl --fail --location --retry 3 https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  printf 'Types: deb\nURIs: https://download.docker.com/linux/debian\nSuites: %s\nComponents: stable\nArchitectures: arm64\nSigned-By: /etc/apt/keyrings/docker.asc\n' "$VERSION_CODENAME" > /etc/apt/sources.list.d/docker.sources
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi

systemctl enable --now docker
docker info >/dev/null
echo "[2/5] Docker daemon elérhető"

TEMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TEMP_DIR"; }
trap cleanup EXIT
ARCHIVE="$TEMP_DIR/source.tar.gz"
STAGING="$TEMP_DIR/source"
mkdir -p "$STAGING"
echo "[3/5] Alkalmazás letöltése ($BRANCH)"
curl --fail --location --retry 3 "$REPOSITORY/archive/refs/heads/$BRANCH.tar.gz" -o "$ARCHIVE"
tar -xzf "$ARCHIVE" -C "$STAGING" --strip-components=1

mkdir -p "$INSTALL_DIR"
# Preserve user data and configuration; update only application source files.
for item in "$INSTALL_DIR/.env" "$INSTALL_DIR/data" "$INSTALL_DIR/backups"; do
  if [[ -e "$item" ]]; then
    mkdir -p "$TEMP_DIR/preserve"
    cp -a "$item" "$TEMP_DIR/preserve/"
  fi
done
cp -a "$STAGING/." "$INSTALL_DIR/"
if [[ -d "$TEMP_DIR/preserve" ]]; then
  cp -a "$TEMP_DIR/preserve/." "$INSTALL_DIR/"
fi
cd "$INSTALL_DIR"
mkdir -p data/packages backups
if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "FIGYELEM: létrejött az alap .env. A CORS_ORIGINS és TURATERKEP_PORT értékeket ellenőrizd."
fi

echo "[4/5] Compose konfiguráció ellenőrzése és ARM64 image-ek építése"
docker compose config --quiet
docker compose up -d --build --remove-orphans

echo "[5/5] Konténerek állapotának ellenőrzése"
docker compose ps
PORT="$(sed -n 's/^TURATERKEP_PORT=//p' .env | tail -n 1)"
PORT="${PORT:-8080}"
for attempt in $(seq 1 30); do
  if curl --fail --silent --max-time 3 "http://127.0.0.1:$PORT/" >/dev/null; then
    echo "A Túratérkép telepítése sikeres: http://<Raspberry-Pi-IP>:$PORT/"
    echo "Az alkalmazás frontendje és API-ja kizárólag Docker-konténerekben fut."
    exit 0
  fi
  sleep 2
done

echo "A konténerek elindultak, de a frontend HTTP ellenőrzése nem sikerült." >&2
docker compose ps >&2
docker compose logs --tail=80 >&2
exit 1
