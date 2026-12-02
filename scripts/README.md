# Country PMTiles package generation

The frontend and API now support installing and displaying complete PMTiles archives. This script creates a country archive using the built-in OpenMapTiles profile in Planetiler.

## Requirements

- Docker with access to `ghcr.io/onthegomap/planetiler:latest`.
- Several GB of free RAM and temporary disk space. Requirements grow with the size of the country extract.
- Enough persistent disk space for the final archive in the API's package directory.

For large countries, build on a workstation or server with adequate memory and disk rather than on a Raspberry Pi. Copy the completed `.pmtiles` and matching `.sha256` file to the Pi afterwards.

## Build one country

Run from the repository root:

```bash
bash scripts/build-country-package.sh hu hungary 3g
bash scripts/build-country-package.sh at austria 3g
bash scripts/build-country-package.sh sk slovakia 3g
```

Arguments:

1. Two-letter ISO country code; determines the package filename.
2. Geofabrik area slug understood by Planetiler.
3. Optional Java heap limit, e.g. `3g`. Can also be set with `PLANETILER_HEAP`.

The script writes to `data/packages/{iso2}.pmtiles` by default. Override the directory with `PACKAGE_DIR=/absolute/path`.

The archive is first written to a temporary filename. The existing published package is replaced only after Planetiler exits successfully and a non-empty output exists. A SHA-256 sidecar file is generated. The API exposes this checksum in its package catalogue, and the browser verifies the full archive incrementally before marking it installed. Packages without a valid sidecar checksum are not downloadable from the UI.

## Publish to the running API

The Compose deployment bind-mounts the host `./data` directory at `/data` in the API container. The script's default output directory is `./data/packages`, so a completed archive is immediately visible to the API. Refresh the Offline maps panel after the build. Do not copy country archives into the Git repository.

## Compatibility and attribution

Planetiler's built-in OpenMapTiles profile is intended to match the layer names currently used by the offline MapLibre style. Validate each generated archive in a test deployment before distributing it. Keep OpenStreetMap attribution visible and comply with the ODbL and the data provider's terms.

The script does not cryptographically sign the checksum: SHA-256 detects corruption and mismatched files, but it does not prove who published the archive.
