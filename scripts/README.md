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

The archive is first written to a temporary filename. The existing published package is replaced only after Planetiler exits successfully and a non-empty output exists. A SHA-256 sidecar file is generated.

## Publish to the running API

The API container uses the named Docker volume `turaterkep-data`, mounted at `/data`. Copy the archive into `/data/packages/{iso2}.pmtiles` inside that volume, then refresh the Offline maps panel. The endpoint automatically lists files that exist.

If you build directly on the same host, use a bind mount for `/data` instead of the named volume, or copy the generated file into the named volume. Do not copy country archives into the Git repository.

## Compatibility and attribution

Planetiler's built-in OpenMapTiles profile is intended to match the layer names currently used by the offline MapLibre style. Validate each generated archive in a test deployment before distributing it. Keep OpenStreetMap attribution visible and comply with the ODbL and the data provider's terms.

This script does not automatically publish the package to the running Docker volume, and it does not yet update a central package catalogue or verify the checksum in the browser.
