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

Country hiking routes are packaged separately as GeoJSON. The builder queries the Overpass country area for `route=hiking` relations and writes `{iso2}.routes.geojson` plus a SHA-256 sidecar into the same package directory as the PMTiles map.

```sh
bash scripts/build-country-routes.sh hu HU
bash scripts/build-country-routes.sh at AT
bash scripts/build-country-routes.sh sk SK
```

The first argument is the lowercase ISO-2 filename code; the second is the uppercase ISO 3166-1 alpha-2 tag used by Overpass. Set `OVERPASS_URL` to use another compatible instance. Large countries may return large responses or hit public-instance limits; run the job on a workstation/server and respect the selected instance's usage policy.

The API advertises route data only when its checksum sidecar is valid. The country GeoJSON remains a server-side source package; the browser requests only route geometry intersecting the current viewport. The API clips the returned geometry to the requested bounds, and the browser stores each successful view in the bounded IndexedDB viewport cache. This avoids transferring and parsing the entire country's route collection in the browser. Previously viewed areas can be reopened offline when the cached bounds cover the current map view.

The generator deliberately sets `official=false` for every relation. An OSM hiking relation is not proof of official status; official routes remain controlled by the separately curated registry and are not automatically certified by this package generator.


The route exporter creates one GeoJSON feature per OSM relation and combines its valid member-way geometries into a `MultiLineString`. Relation properties are stored once per route rather than duplicated on every way segment.


The country GeoJSON remains a single source package on the server. The API serves viewport-clipped route geometry on demand, so the browser does not need to download the entire country's route dataset to open an offline basemap. Viewed route areas are stored in the bounded IndexedDB viewport cache and can be reopened offline.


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
