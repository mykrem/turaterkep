#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${DATA_DIR:-$ROOT_DIR/data}"
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/backups}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$"

if [[ ! -d "$DATA_DIR" ]]; then
  echo "Data directory does not exist: $DATA_DIR" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR" "$DATA_DIR/packages"
if ! command -v flock >/dev/null 2>&1; then
  echo "A biztonságos adatmentéshez a flock (util-linux) szükséges." >&2
  exit 1
fi
# Match the exclusive lock used by package builders, deploy and retention.
# This keeps the offline map and route index/snapshot from changing mid-backup.
exec 9>"$DATA_DIR/packages/.route-package.lock"
flock -s 9

ARCHIVE="$BACKUP_DIR/turaterkep-data-$TIMESTAMP.tar.gz"
CHECKSUM="$ARCHIVE.sha256"
TEMP_ARCHIVE="$(mktemp "$BACKUP_DIR/.turaterkep-data-$TIMESTAMP.XXXXXX")"
TEMP_CHECKSUM="$(mktemp "$BACKUP_DIR/.turaterkep-checksum-$TIMESTAMP.XXXXXX")"
cleanup() {
  rm -f "$TEMP_ARCHIVE" "$TEMP_CHECKSUM"
}
trap cleanup EXIT

echo "Creating consistent archive from: $DATA_DIR"
# Staging directories of running builders are not published data.
tar -C "$DATA_DIR" --exclude='./packages/.??.build.*' -czf "$TEMP_ARCHIVE" .
gzip -t "$TEMP_ARCHIVE"
CHECKSUM_HASH="$(sha256sum "$TEMP_ARCHIVE" | awk '{print $1}')"
printf '%s  %s\n' "$CHECKSUM_HASH" "$(basename "$ARCHIVE")" > "$TEMP_CHECKSUM"
mv "$TEMP_ARCHIVE" "$ARCHIVE"
if ! mv "$TEMP_CHECKSUM" "$CHECKSUM"; then
  rm -f "$ARCHIVE"
  echo "Nem sikerült a checksum fájl publikálása; az archívumot eltávolítottam." >&2
  exit 1
fi

echo "Backup created: $ARCHIVE"
echo "Checksum: $CHECKSUM"
echo "Archive integrity: gzip test passed; SHA-256 sidecar created."
