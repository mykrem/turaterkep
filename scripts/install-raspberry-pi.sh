#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

INSTALL_DOCKER=false
START_STACK=false
PULL_IMAGES=false
ALLOW_NON_ARM64=false

usage() {
  cat <<'EOF'
Túratérkép Raspberry Pi telepítő

Használat:
  sudo bash scripts/install-raspberry-pi.sh [opciók]

Opciók:
  --install-docker     Docker Engine + Compose plugin telepítése a hivatalos Debian tárolóból
  --start              Alkalmazás indítása/építése a helyi forrásból
  --pull-images        Előre kiadott GHCR image-ek letöltése és indítása (a --start helyett)
  --allow-non-arm64    Architektúra-ellenőrzés kihagyása fejlesztői teszthez
  -h, --help           Súgó

Alapértelmezésben csak ellenőrzéseket és előkészítést végez; nem indít konténert.
A --pull-images opció csak már publikált release taggel használható.
EOF
}

while (($#)); do
  case "$1" in
    --install-docker) INSTALL_DOCKER=true ;;
    --start) START_STACK=true ;;
    --pull-images) PULL_IMAGES=true ;;
    --allow-non-arm64) ALLOW_NON_ARM64=true ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Ismeretlen opció: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ "$START_STACK" == true && "$PULL_IMAGES" == true ]]; then
  echo "A --start és --pull-images opció együtt nem használható." >&2
  exit 2
fi

if [[ "$ALLOW_NON_ARM64" != true ]]; then
  ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
  if [[ "$ARCH" != "arm64" && "$ARCH" != "aarch64" ]]; then
    echo "Ez a telepítő ARM64 rendszert vár; észlelt architektúra: $ARCH" >&2
    echo "Fejlesztői ellenőrzéshez használd a --allow-non-arm64 opciót." >&2
    exit 1
  fi
fi

if [[ -r /etc/os-release ]]; then
  . /etc/os-release
else
  echo "Nem olvasható az /etc/os-release." >&2
  exit 1
fi
if [[ "${ID:-}" != "debian" && "${ID_LIKE:-}" != *debian* ]]; then
  echo "Debian-alapú rendszer szükséges; észlelt rendszer: ${PRETTY_NAME:-ismeretlen}" >&2
  exit 1
fi
if [[ "${VERSION_CODENAME:-}" == "" ]]; then
  echo "Nem sikerült meghatározni a Debian kiadás kódnevét." >&2
  exit 1
fi

if [[ "$INSTALL_DOCKER" == true ]]; then
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "A Docker telepítéséhez root jogosultság kell. Futtasd sudo-val." >&2
    exit 1
  fi
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl --fail --location --retry 3 https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  ARCH="$(dpkg --print-architecture)"
  printf 'Types: deb\nURIs: https://download.docker.com/linux/debian\nSuites: %s\nComponents: stable\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/docker.asc\n' "$VERSION_CODENAME" "$ARCH" > /etc/apt/sources.list.d/docker.sources
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
    usermod -aG docker "$SUDO_USER"
    echo "A(z) $SUDO_USER felhasználó bekerült a docker csoportba; új bejelentkezés szükséges."
  fi
  systemctl enable --now docker
fi

command -v docker >/dev/null 2>&1 || {
  echo "Docker nem található. Telepítsd külön, vagy futtasd: sudo bash scripts/install-raspberry-pi.sh --install-docker" >&2
  exit 1
}
docker compose version >/dev/null

if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "Létrehoztam a .env fájlt az .env.example alapján. Ellenőrizd a beállításokat."
fi

mkdir -p data/packages backups
chmod +x scripts/*.sh
echo "[1/3] Docker és Compose: rendben"
echo "[2/3] Tartós könyvtárak: data/packages, backups"
echo "[3/3] Compose konfiguráció ellenőrzése"
docker compose config --quiet
bash scripts/verify-deployment.sh

if [[ "$PULL_IMAGES" == true ]]; then
  docker compose pull
  docker compose up -d
elif [[ "$START_STACK" == true ]]; then
  docker compose up -d --build
else
  echo "Előkészítés kész. Indításhoz: sudo -u <felhasználó> docker compose up -d --build"
fi

if [[ "$START_STACK" == true || "$PULL_IMAGES" == true ]]; then
  bash scripts/health-check.sh
fi
