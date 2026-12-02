#!/usr/bin/env bash
set -Eeuo pipefail
ROOT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"
TEMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEMP_ROOT"' EXIT
PROJECT="$TEMP_ROOT/project"
BIN="$TEMP_ROOT/bin"
VERSION="hu.routes.20261202T120000Z.d"
mkdir -p "$PROJECT/data/packages" "$BIN"
cat > "$BIN/docker" <<'DOCKER'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$FAKE_VERSION_DIR"
DOCKER
REAL_MV="$(command -v mv)"
export REAL_MV
cat > "$BIN/mv" <<'MV'
#!/usr/bin/env bash
set -Eeuo pipefail
source="\${@: -2:1}"
destination="\${@: -1}"
if [[ "\${FAIL_PUBLISH_ONCE:-0}" == 1 && "$destination" == "$FAIL_DESTINATION" && ! -e "$FAIL_MARKER" ]]; then
  : > "$FAIL_MARKER"
  exit 88
fi
exec "$REAL_MV" "$@"
MV
chmod +x "$BIN/docker" "$BIN/mv"
export PATH="$BIN:$PATH" FAKE_VERSION_DIR="$VERSION"
write_old_package() {
  printf 'old map\n' > "$PROJECT/data/packages/hu.pmtiles"
  printf 'old map checksum\n' > "$PROJECT/data/packages/hu.pmtiles.sha256"
  printf 'old route index\n' > "$PROJECT/data/packages/hu.routes.index.json"
  printf 'old route checksum\n' > "$PROJECT/data/packages/hu.routes.index.json.sha256"
}
write_stage() {
  local stage="$1"
  mkdir -p "$stage/$VERSION"
  printf '{"directory":"%s"}\n' "$VERSION" > "$stage/hu.routes.index.json"
  printf 'new map\n' > "$stage/hu.pmtiles"
  printf 'new map checksum\n' > "$stage/hu.pmtiles.sha256"
  printf 'new route checksum\n' > "$stage/hu.routes.index.json.sha256"
  printf 'chunk data\n' > "$stage/$VERSION/chunk.geojson"
}
write_old_package
STAGE="$TEMP_ROOT/stage-failure"
write_stage "$STAGE"
export FAIL_PUBLISH_ONCE=1
export FAIL_DESTINATION="$PROJECT/data/packages/hu.pmtiles.sha256"
export FAIL_MARKER="$TEMP_ROOT/mv-failed"
if bash "$ROOT_DIR/scripts/publish-hungary-packages-remote.sh" "$PROJECT" "$STAGE"; then
  echo "A szándékosan megszakított publikálásnak hibával kell leállnia." >&2
  exit 1
fi
printf 'old map\n' | cmp - "$PROJECT/data/packages/hu.pmtiles"
printf 'old map checksum\n' | cmp - "$PROJECT/data/packages/hu.pmtiles.sha256"
printf 'old route index\n' | cmp - "$PROJECT/data/packages/hu.routes.index.json"
printf 'old route checksum\n' | cmp - "$PROJECT/data/packages/hu.routes.index.json.sha256"
[[ ! -e "$PROJECT/data/packages/$VERSION" ]]
[[ ! -e "$STAGE" ]]
[[ -z "$(find "$PROJECT/data/packages" -maxdepth 1 -name '.hu-rollback-*' -print -quit)" ]]
unset FAIL_PUBLISH_ONCE
STAGE="$TEMP_ROOT/stage-success"
write_stage "$STAGE"
bash "$ROOT_DIR/scripts/publish-hungary-packages-remote.sh" "$PROJECT" "$STAGE"
grep -Fxq 'new map' "$PROJECT/data/packages/hu.pmtiles"
grep -Fxq 'new map checksum' "$PROJECT/data/packages/hu.pmtiles.sha256"
grep -Fq "$VERSION" "$PROJECT/data/packages/hu.routes.index.json"
grep -Fxq 'new route checksum' "$PROJECT/data/packages/hu.routes.index.json.sha256"
grep -Fxq 'chunk data' "$PROJECT/data/packages/$VERSION/chunk.geojson"
[[ ! -e "$STAGE" ]]
[[ -z "$(find "$PROJECT/data/packages" -maxdepth 1 -name '.hu-rollback-*' -print -quit)" ]]
echo "OK: a távoli publikálás megszakításakor a korábbi teljes csomag visszaáll, siker esetén az új verzió publikálódik."