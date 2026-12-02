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


## Retention and cleanup of old route versions

The builder publishes immutable `{iso2}.routes.{build-id}.d` directories. They are intentionally retained across updates so requests pinned to a previous index can complete. Use the cleanup utility from the repository root:

```sh
python3 scripts/cleanup-route-versions.py
```

It performs a dry run unless `--apply` is supplied. By default it keeps the two newest versions per country, always protects the directory referenced by the active index, and applies a seven-day minimum age before deletion. It validates active index paths and only considers directories matching the strict country/build timestamp naming pattern. Optional `--country hu`, `--keep N`, and `--min-age-hours N` arguments narrow or tune the policy.

Review the dry-run output before applying cleanup. The utility is not automatically scheduled.
