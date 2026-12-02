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

mkdir -p "$BACKUP_DIR"
ARCHIVE="$BACKUP_DIR/turaterkep-data-$TIMESTAMP.tar.gz"
CHECKSUM="$ARCHIVE.sha256"
TEMP_ARCHIVE="$(mktemp "$BACKUP_DIR/.turaterkep-data-$TIMESTAMP.XXXXXX")"
TEMP_CHECKSUM="$(mktemp "$BACKUP_DIR/.turaterkep-checksum-$TIMESTAMP.XXXXXX")"
cleanup() {
  rm -f "$TEMP_ARCHIVE" "$TEMP_CHECKSUM"
}
trap cleanup EXIT

echo "Creating consistent archive from: $DATA_DIR"
tar -C "$DATA_DIR" -czf "$TEMP_ARCHIVE" .
gzip -t "$TEMP_ARCHIVE"
mv "$TEMP_ARCHIVE" "$ARCHIVE"
sha256sum "$ARCHIVE" > "$TEMP_CHECKSUM"
mv "$TEMP_CHECKSUM" "$CHECKSUM"

echo "Backup created: $ARCHIVE"
echo "Checksum: $CHECKSUM"
echo "Archive integrity: gzip test passed; SHA-256 sidecar created."
