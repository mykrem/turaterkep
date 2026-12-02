#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEMP_ROOT"' EXIT
mkdir -p "$TEMP_ROOT/bin" "$TEMP_ROOT/packages"

cat > "$TEMP_ROOT/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -Eeuo pipefail
output=""
mount=""
while (($#)); do
  case "$1" in
    -v)
      mount="${2%:/build}"
      shift 2
      ;;
    --output=*)
      output="${1#--output=}"
      shift
      ;;
    *)
      shift
      ;;
  esac
done
[[ -n "$output" && -n "$mount" ]] || { echo "missing --output or /build mount" >&2; exit 90; }
output="$mount/${output#/build/}"
case "${FAKE_DOCKER_MODE:-success}" in
  fail) exit 42 ;;
  invalid) printf 'not a pmtiles archive' > "$output" ;;
  success)
    printf 'PMTiles\003' > "$output"
    dd if=/dev/zero bs=1 count=119 status=none >> "$output"
    ;;
  *) exit 91 ;;
esac
DOCKER
chmod +x "$TEMP_ROOT/bin/docker"

REAL_MV="$(command -v mv)"
export REAL_MV
cat > "$TEMP_ROOT/bin/mv" <<'MV'
#!/usr/bin/env bash
set -Eeuo pipefail
destination="${@: -1}"
source="${@: -2:1}"
if [[ "${FAKE_MV_FAIL_CHECKSUM:-0}" == "1" && "$destination" == "$PACKAGE_DIR/hu.pmtiles.sha256" && "$source" == *".build."* && ! -e "$FAKE_MV_MARKER" ]]; then
  : > "$FAKE_MV_MARKER"
  exit 88
fi
exec "$REAL_MV" "$@"
MV
chmod +x "$TEMP_ROOT/bin/mv"

export PATH="$TEMP_ROOT/bin:$PATH"
export PACKAGE_DIR="$TEMP_ROOT/packages"

bash "$ROOT_DIR/scripts/build-country-package.sh" hu hungary 512m
[[ -s "$PACKAGE_DIR/hu.pmtiles" && -s "$PACKAGE_DIR/hu.pmtiles.sha256" ]]
(cd "$PACKAGE_DIR" && sha256sum --check hu.pmtiles.sha256)
cp "$PACKAGE_DIR/hu.pmtiles" "$TEMP_ROOT/good.pmtiles"
cp "$PACKAGE_DIR/hu.pmtiles.sha256" "$TEMP_ROOT/good.sha256"

if FAKE_DOCKER_MODE=fail bash "$ROOT_DIR/scripts/build-country-package.sh" hu hungary 512m; then
  echo "A sikertelen Planetiler futásnak hibával kell leállnia." >&2
  exit 1
fi
cmp "$TEMP_ROOT/good.pmtiles" "$PACKAGE_DIR/hu.pmtiles"
cmp "$TEMP_ROOT/good.sha256" "$PACKAGE_DIR/hu.pmtiles.sha256"

if FAKE_DOCKER_MODE=invalid bash "$ROOT_DIR/scripts/build-country-package.sh" hu hungary 512m; then
  echo "A hibás PMTiles kimenetet el kell utasítani." >&2
  exit 1
fi
cmp "$TEMP_ROOT/good.pmtiles" "$PACKAGE_DIR/hu.pmtiles"
cmp "$TEMP_ROOT/good.sha256" "$PACKAGE_DIR/hu.pmtiles.sha256"

export FAKE_MV_MARKER="$TEMP_ROOT/mv-failed-once"
if FAKE_MV_FAIL_CHECKSUM=1 bash "$ROOT_DIR/scripts/build-country-package.sh" hu hungary 512m; then
  echo "A szándékosan hibás checksum-publikálásnak hibával kell leállnia." >&2
  exit 1
fi
cmp "$TEMP_ROOT/good.pmtiles" "$PACKAGE_DIR/hu.pmtiles"
cmp "$TEMP_ROOT/good.sha256" "$PACKAGE_DIR/hu.pmtiles.sha256"

echo "OK: sikertelen build, hibás kimenet és félbeszakadt publikálás esetén a korábbi offline térkép változatlan marad."
