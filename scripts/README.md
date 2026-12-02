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


## Build offline hiking routes

Country hiking routes are packaged separately as GeoJSON. The builder queries the Overpass country area for `route=hiking` relations and writes a spatial index plus individual GeoJSON chunks into a versioned directory beside the PMTiles map. Older `{iso2}.routes.geojson` packages remain supported as a legacy fallback.

```sh
bash scripts/build-country-routes.sh hu HU
bash scripts/build-country-routes.sh at AT
bash scripts/build-country-routes.sh sk SK
```

The first argument is the lowercase ISO-2 filename code; the second is the uppercase ISO 3166-1 alpha-2 tag used by Overpass. Set `OVERPASS_URL` to use another compatible instance. Large countries may return large responses or hit public-instance limits; run the job on a workstation/server and respect the selected instance's usage policy.

The API advertises indexed route data only when the index checksum sidecar is valid. The browser retrieves the index and only the spatial chunks intersecting the current viewport. The index and chunks are cached separately in IndexedDB; each chunk is SHA-256 verified before storage and rechecked when read. The chunk cache is bounded to 120 entries and 80 MiB using least-recently-used eviction (a single chunk above 12 MiB is not persisted). Previously downloaded chunks can be reused without network access, and removing the corresponding offline map removes its route index and chunk cache. The existing bounded viewport cache remains available for legacy single-file route packages.

The generator deliberately sets `official=false` for every relation. An OSM hiking relation is not proof of official status; official routes remain controlled by the separately curated registry and are not automatically certified by this package generator.


The route exporter creates one GeoJSON feature per OSM relation and combines its valid member-way geometries into a `MultiLineString`. Relation properties are stored once per route rather than duplicated on every way segment.


For legacy deployments without a spatial index, the API can still serve viewport-clipped route geometry from the single country GeoJSON file. These responses are stored in the bounded IndexedDB viewport cache.


## Spatial indexing of route packages

The route builder creates a grid index alongside the route data. By default, each cell spans 1 degree; override with `GRID_DEGREES=0.5` or another value between 0 and 10. Generated files are:

- `{iso2}.routes.index.json`: cell bounds, filenames, byte sizes, SHA-256 checksums and feature counts.
- `{iso2}.routes.<build-id>.d/g{x}_{y}.geojson`: relation features assigned to each intersected cell. The manifest contains the active versioned directory name.

A relation crossing multiple cells is deliberately present in each relevant chunk with the same stable OSM relation ID. The API deduplicates those features and clips their geometry to the requested viewport. Only intersecting chunks are opened for a viewport request. The original `{iso2}.routes.geojson` is retained for compatibility with existing deployments; an indexed package takes precedence when its index is present.

Regenerate packages after deploying this version:

```sh
bash scripts/build-country-routes.sh hu HU
```

Each build writes to a new immutable versioned chunk directory and atomically publishes the index last. In-flight requests can continue reading the previous version. Old version directories are retained; remove obsolete ones only after ensuring no requests still use them. Build on a workstation for large countries; chunk generation still requires the complete Overpass response in memory during the build.


### Atomic package updates and version pinning

The active index SHA-256 is the route package version. Each generated versioned chunk directory contains an `index.json` snapshot byte-for-byte identical to the active index published for that build. The builder moves the completed directory into place before replacing the active index and checksum sidecar. The API accepts `index_sha256` on chunk requests and resolves the matching immutable snapshot, allowing requests already in progress to finish against the version they loaded. Do not remove old version directories while clients may still request them; retain them during normal updates and clean them only as a separate maintenance operation.


## Retention, storage budgets, and cleanup

The builder publishes immutable `{iso2}.routes.{build-id}.d` directories. They remain available so requests pinned to a previous index can complete. The builder and cleanup utility take an exclusive lock on `data/packages/.route-package.lock`; run both as the same operating-system account.

Inspect cleanup candidates (dry run):

```sh
bash scripts/cleanup-route-versions-container.sh
```

Default policy per country:

- Protect the active index directory.
- Keep the two newest versions.
- Protect every version younger than 168 hours.
- Enforce at most four versions and 8 GiB of version directories, deleting the oldest eligible versions first.
- If active/recent/minimum-retention versions prevent a limit from being met, print a warning and preserve them.

Apply only after reviewing the report:

```sh
bash scripts/cleanup-route-versions-container.sh --apply
```

Options: `--country hu`, `--keep N`, `--max-versions N`, `--max-country-bytes N` (bytes; zero disables the size limit), and `--min-age-hours N`. The maximum version count must be at least the `--keep` value.

Cleanup is run as a one-off Docker container with `scripts/cleanup-route-versions-container.sh`. No host Python installation, cron job, or systemd timer is needed.

## Raspberry Pi installer and checks

On Debian 12+ ARM64, install and start the complete application with one command:

```sh
sudo apt-get update && sudo apt-get install -y curl && curl -fsSL https://raw.githubusercontent.com/mykrem/turaterkep/main/scripts/install-raspberry-pi.sh | sudo bash
```

The installer prepares Docker if needed, downloads the current source, preserves `.env`, `data/`, and `backups/`, then builds and starts the frontend and API containers. The application itself, including route maintenance, runs only in Docker. Docker Engine/containerd are the only persistent host-side runtime services.

After deployment, run:

```sh
bash scripts/health-check.sh
```

The check validates frontend HTTP, backend health, and the offline country catalogue. It reports when the Hungary package is not yet installed.

## Hungary package convenience command

On a workstation/server with sufficient RAM and disk:

```sh
bash scripts/build-hungary-packages.sh
```

This creates the Hungary PMTiles basemap and spatially indexed hiking route package. To build only route data, use `--routes-only`. Planetiler's default heap is 3 GiB; override with `PLANETILER_HEAP`. Copy the completed `data/packages/hu*` artifacts to the Pi's `data/packages/` directory. The helper validates the generated artifacts before reporting success. The helper does not run automatically during installation.


## Release preflight

Run before creating a release tag:

```sh
bash scripts/pre-release-check.sh
```

The script verifies the VERSION and CHANGELOG entries, required deployment files, Docker Compose configuration, shell script syntax and the Python maintenance utility. The GitHub release workflow runs this preflight before running tests and publishing images.


## Validate a generated country package

After building or copying the Hungary artifacts, run:

```sh
python3 scripts/verify-country-package.py data/packages --country hu
```

The validator checks the PMTiles v3 header and SHA-256 sidecar, then validates the indexed route manifest, immutable index snapshot, every referenced chunk's size/checksum and GeoJSON FeatureCollection structure. Legacy single-file route GeoJSON is also supported. It hashes files incrementally and does not load the complete PMTiles archive into memory.

Run its built-in fixture test with:

```sh
python3 scripts/verify-country-package.py --self-test
```

When only route data has been generated, validate it without requiring a PMTiles basemap:

```sh
python3 scripts/verify-country-package.py data/packages --country hu --routes-only
```

The Hungary convenience builder runs the appropriate validation mode automatically after generation.

The deployment health-check runs this validator automatically when `data/packages/hu.pmtiles` is present. If the Hungary package is absent, the health-check reports that fact without treating an otherwise healthy application as failed.


## Transfer the validated Hungary package to a Raspberry Pi

After generating and validating the Hungary package on a workstation, update the repository checkout on the Raspberry Pi so it contains the same validator and deployment script. Then transfer the package over SSH:

```sh
bash scripts/deploy-hungary-packages.sh pi@raspberrypi /opt/turaterkep
```

The destination directory must be an absolute path. The script validates the local package, stages only the active PMTiles archive and current immutable route snapshot, transfers them with rsync, validates the staged copy on the Pi, then publishes the chunk directory before atomically replacing the active route index. It takes the same route-package lock as the builder and retention utility. Older immutable route versions are preserved so in-flight clients can finish.

Requirements on the workstation: SSH key-based access, `rsync`, Python 3, and the generated/validated Hungary package. Requirements on the Pi: the normal Docker Compose deployment and `flock`; package verification and index parsing run in temporary Docker containers, not in a host Python installation. The script does not install Docker, start persistent application services, or create a release. After transfer, run `bash scripts/health-check.sh` from the Pi checkout.
