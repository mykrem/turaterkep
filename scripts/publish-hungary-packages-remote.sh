#!/usr/bin/env bash
set -Eeuo pipefail
PROJECT_DIR="$1"
STAGE_DIR="$2"
TARGET_DIR="$PROJECT_DIR/data/packages"
mkdir -p "$TARGET_DIR"

# Coordinate with the route builder, backup, and retention job.
exec 9>"$TARGET_DIR/.route-package.lock"
flock -x 9

VERSION_DIR=""
VERSION_PUBLISHED=false
PUBLISH_STARTED=false
COMMITTED=false
BACKUP_DIR="$TARGET_DIR/.hu-rollback-$(basename "$STAGE_DIR")"
FILES=(hu.pmtiles hu.pmtiles.sha256 hu.routes.index.json hu.routes.index.json.sha256)

rollback() {
  result=$?
  if [[ "$COMMITTED" != true ]]; then
    echo "Publikálás nem teljesült; a korábbi aktív csomag visszaállítása." >&2
    set +e
    if [[ "$PUBLISH_STARTED" == true ]]; then
      for file in "${FILES[@]}"; do
        if [[ -e "$BACKUP_DIR/.had-$file" ]]; then
          restore="$TARGET_DIR/.$file.restore.$$"
          cp -a -- "$BACKUP_DIR/$file" "$restore" && mv -f -- "$restore" "$TARGET_DIR/$file"
        else
          rm -f -- "$TARGET_DIR/$file"
        fi
      done
    fi
    if [[ "$VERSION_PUBLISHED" == true && -n "$VERSION_DIR" ]]; then
      rm -rf -- "$TARGET_DIR/$VERSION_DIR"
    fi
    rm -rf -- "$BACKUP_DIR" "$STAGE_DIR"
    exit "$result"
  fi
  rm -rf -- "$BACKUP_DIR" "$STAGE_DIR"
}
trap rollback EXIT

VERSION_DIR="$(cd "$PROJECT_DIR" && docker compose run --rm --no-deps --user 0:0 \
  -v "$STAGE_DIR:/staging:ro" api python -c 'import json; print(json.load(open("/staging/hu.routes.index.json", encoding="utf-8"))["directory"])')"
if [[ ! "$VERSION_DIR" =~ ^hu[.]routes[.][0-9]{8}T[0-9]{6}Z[.]d$ || ! -d "$STAGE_DIR/$VERSION_DIR" ]]; then
  echo "Hibás vagy hiányzó route snapshot." >&2
  exit 1
fi

# An existing immutable version is reusable only when every file matches,
# not merely its index. This prevents silently retaining damaged chunks.
if [[ -e "$TARGET_DIR/$VERSION_DIR" || -L "$TARGET_DIR/$VERSION_DIR" ]]; then
  if [[ -L "$TARGET_DIR/$VERSION_DIR" ]] || ! diff -qr "$STAGE_DIR/$VERSION_DIR" "$TARGET_DIR/$VERSION_DIR" >/dev/null; then
    echo "A céloldali verziókönyvtár létezik, de tartalma eltérő vagy nem biztonságos; megszakítom a publikálást." >&2
    exit 1
  fi
  rm -rf -- "$STAGE_DIR/$VERSION_DIR"
else
  mv -- "$STAGE_DIR/$VERSION_DIR" "$TARGET_DIR/$VERSION_DIR"
  VERSION_PUBLISHED=true
fi

# Back up every mutable public file before changing any of them.
mkdir -m 700 "$BACKUP_DIR"
for file in "${FILES[@]}"; do
  if [[ -e "$TARGET_DIR/$file" || -L "$TARGET_DIR/$file" ]]; then
    cp -a -- "$TARGET_DIR/$file" "$BACKUP_DIR/$file"
    : > "$BACKUP_DIR/.had-$file"
  fi
done

# No active file is touched until the complete rollback set is ready.
PUBLISH_STARTED=true
mv -- "$STAGE_DIR/hu.pmtiles" "$TARGET_DIR/hu.pmtiles"
mv -- "$STAGE_DIR/hu.pmtiles.sha256" "$TARGET_DIR/hu.pmtiles.sha256"
mv -- "$STAGE_DIR/hu.routes.index.json.sha256" "$TARGET_DIR/hu.routes.index.json.sha256"
mv -- "$STAGE_DIR/hu.routes.index.json" "$TARGET_DIR/hu.routes.index.json"
COMMITTED=true
echo "A magyar offline térkép és útvonalindex publikálva."
