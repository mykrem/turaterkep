# TuraTerkep

European OpenStreetMap-based hiking map, designed as an installable Progressive Web App and self-hosted with Docker on Raspberry Pi.

## Product decisions

- **Coverage:** Europe.
- **Offline maps:** downloadable country packages. A package must include the map data and all style assets required to render it without a network connection.
- **Routes:** show all OSM hiking route relations, with verified/curated official routes highlighted separately.
- **Map engine:** MapLibre GL JS.
- **Frontend:** React + TypeScript + Vite.
- **Deployment target:** Docker Compose on Raspberry Pi (ARM64).

## Important data and licensing notes

The public OpenStreetMap standard tile service is not a bulk-download or offline-map distribution service. Do not use it to download whole countries. Production country packages must be generated from an appropriate OSM extract and served by this installation or another provider whose licence and terms explicitly permit offline distribution. Keep visible OpenStreetMap attribution and comply with ODbL.

An OSM `route=hiking` relation is evidence that a route is mapped, not proof that it is currently official, maintained, or passable. The official-route layer will therefore be backed by an explicit, traceable curated registry (including source and verification date); unverified hiking relations remain in the general layer.

## Repository status

This repository now includes a first FastAPI backend. The map client requests hiking relation GeoJSON through the backend, which applies bounding-box limits and short-lived in-memory caching. The official-route registry is intentionally empty until verified records and authoritative sources are supplied. The backend lists PMTiles files placed in its persistent package directory and supports HTTP byte-range downloads. The frontend now downloads packages in resumable 4 MB chunks into IndexedDB and verifies the complete archive with an incremental SHA-256 calculation before marking it installed. The API reads the expected checksum from the generated `.pmtiles.sha256` sidecar and the UI blocks downloads when that checksum is missing. Its service worker serves completed local archives with HTTP Range responses, and MapLibre reads them through the PMTiles protocol. The offline renderer expects an OpenMapTiles-compatible vector tile schema. A Planetiler-based country package build script is available under `scripts/`; country archives are generated on demand and are not committed to Git.

## Development

Requirements: Node.js 22+ and npm.

```sh
cd frontend
npm install
npm run dev
```

## Country package generation

See [`scripts/README.md`](scripts/README.md). Examples: `bash scripts/build-country-package.sh hu hungary 3g` and `bash scripts/build-country-routes.sh hu HU`. Large country extracts should be processed on a machine with sufficient RAM and disk space, then copied to the API package volume on the Raspberry Pi.

## Raspberry Pi deployment

On Debian 12+ ARM64, install and start the complete application with one command:

```sh
sudo apt-get update && sudo apt-get install -y curl && curl -fsSL https://raw.githubusercontent.com/mykrem/turaterkep/main/scripts/install-raspberry-pi.sh | sudo bash
```

The installer installs Docker if needed, downloads the application into `/opt/turaterkep`, preserves existing configuration and offline data, then builds and starts the frontend and API as Docker Compose containers. The app is served on port 8080 by default. Set `TURATERKEP_PORT` in `/opt/turaterkep/.env` to change the host port.

Only Docker Engine/containerd run as persistent host services; all Túratérkép application components run inside Docker containers. No host Python, Node.js, Nginx, database, app daemon, cron job, or application systemd service is required.

## Planned milestones

1. Responsive MapLibre PWA shell and ARM64 Docker deployment.
2. Improve OSM relation processing, line merging, pagination/limits and persistent caching.
3. Populate the curated official-route registry with verified source provenance.
4. Expand and validate the Planetiler country package build/publish pipeline.
5. Add browser storage quota handling, package-version management and signed manifests.
6. Add secure authenticated administration and a one-action GitHub deployment/update workflow.

## Licence

The application code is intended to be released under the MIT licence. Map data and third-party assets retain their own licences and attribution requirements.


## Offline package format

Country archives are expected at `/data/packages/{iso2}.pmtiles` and must contain OpenMapTiles-compatible vector tiles with the common `water`, `landcover`, `landuse`, `park`, `waterway`, `transportation`, `building`, and `boundary` source layers. The current map style deliberately avoids remote glyph and sprite dependencies. The browser stores downloaded archives in IndexedDB in 4 MiB chunks; the service worker exposes completed archives through local HTTP Range responses at `/offline-packages/{iso2}.pmtiles`. Successfully loaded hiking-route views are also cached in IndexedDB (up to 40 map views and 32 MiB). Separate country-wide hiking-route GeoJSON source packages can be generated with the Overpass-based script and stored on the server. The browser requests only the currently visible route geometry from the country endpoint; the API clips it to the viewport, and the browser caches the resulting view in IndexedDB. Previously visited areas can be reopened without a network connection when a cached bounding box fully contains the current map view.

The download endpoint supports single byte ranges, allowing downloads to resume without retransmitting completed chunks. Browser storage limits still apply and vary by device/browser. SHA-256 checks detect accidental corruption or mismatched package data; they do not authenticate the publisher, so signed manifests are a future hardening step.


## Hiking route geometry efficiency

Hiking relation exports use one GeoJSON feature per OSM relation. Each feature stores its member ways as a `MultiLineString`, keeping relation metadata only once instead of repeating it for every way segment. This reduces feature count and duplicated properties while preserving disconnected route geometry parts. Both online API responses and generated country route packages use the same representation.


## Viewport-based country route loading

Country route packages remain a single checksum-verified source dataset on the server, but the browser no longer downloads and stores the entire country GeoJSON when opening an offline map. Instead it requests the current map viewport from the country route endpoint. The API clips route line segments to the requested bounds and returns only visible geometry; successful viewport responses use the existing bounded IndexedDB route-view cache. Previously visited areas can therefore be reopened without a network connection. The country route endpoint still supports a full response when no viewport parameters are supplied for compatibility and maintenance.


## Spatially indexed country route packages

The route package builder also creates a 1-degree spatial grid in an immutable versioned directory under `data/packages/{iso2}.routes.<build-id>.d/` and a `{iso2}.routes.index.json` manifest. The API selects only grid cells intersecting the requested viewport, reads those chunk files, deduplicates relation IDs, and clips the geometries to the viewport. The browser continues to use its bounded IndexedDB viewport cache. Set `GRID_DEGREES` when building if a different cell size is required (greater than 0 and at most 10 degrees). Legacy single-file GeoJSON packages remain supported as a fallback; regenerate a country with the updated script to enable indexed reads.


## Browser-side spatial route cache

For indexed country packages, the browser downloads the route index once and then requests only the grid chunks intersecting the visible map. The index checksum comes from the package catalogue; each chunk is verified against its SHA-256 entry before it is stored. The IndexedDB cache keeps the index and individual chunk blobs, rechecks chunk hashes on reads, and evicts least-recently-used chunks when it exceeds 120 entries or 80 MiB. A single chunk larger than 12 MiB is used for the current view but is not persisted. Removing an offline map package also removes that country's cached route index and chunks.

When the network is unavailable, the browser uses its previously verified local index and chunks. A viewport may be incomplete when some of its required chunks have never been downloaded or have been evicted; the status bar reports missing chunks. Legacy single-file route packages continue to use viewport requests and the older bounded viewport cache.


Indexed viewport responses are cached as reusable viewport snapshots only when every required spatial chunk was loaded. Partial offline views are displayed with a missing-chunk count but are not stored as complete snapshots.

The service worker and application use the same IndexedDB schema version for offline map archives, route-view snapshots, route indexes, and route chunks. Offline PMTiles responses include a stable ETag derived from the verified package SHA-256, so MapLibre/PMTiles can safely validate repeated range requests. Existing downloaded PMTiles packages are preserved during the schema upgrade.


## Safe route package updates

The SHA-256 digest of the active route index is also its immutable package version. The country catalogue exposes it as `routes_version`; the index endpoint returns it in both `X-Content-SHA256` and `ETag`. Every chunk request is pinned to the exact index digest used by the browser. The route builder stores an identical `index.json` snapshot inside each immutable versioned chunk directory before publishing the new active index. If a package is updated while a viewport is loading, the API can still serve chunks from the previously requested version instead of mixing files from two releases. The browser verifies the new index before replacing its cached index; old chunks remain separately keyed by their own checksums and are gradually evicted by the existing LRU limit.


## Route package version retention

Immutable route chunk directories are retained so browsers with an older index can finish in-flight requests after a package update. The maintenance utility coordinates with the route builder through the shared `.route-package.lock`; neither operation can delete or publish version directories while the other is running.

Run a dry-run report through the API Docker image (no host Python installation is needed):

```sh
bash scripts/cleanup-route-versions-container.sh
```

Default retention policy, evaluated independently for each country:

- Always protect the active index directory.
- Keep at least the two newest version directories.
- Never delete a version younger than seven days.
- Enforce a maximum of four retained versions and an 8 GiB per-country version-directory budget where eligible old versions exist.
- If protected versions alone exceed a limit, report the overage instead of violating the safety rules.

The command never deletes by default. Review the report, then explicitly apply it:

```sh
bash scripts/cleanup-route-versions-container.sh --apply
```

Tune the policy with `--keep`, `--max-versions`, `--max-country-bytes` (bytes; zero disables the size limit), and `--min-age-hours`. For example:

```sh
bash scripts/cleanup-route-versions-container.sh --country hu --keep 2 --max-versions 4 --max-country-bytes 8589934592 --min-age-hours 168
```

Route retention cleanup is deliberately not scheduled by a host systemd timer. Run it manually through `scripts/cleanup-route-versions-container.sh`; the utility executes inside the API image and accesses only the persistent package directory. This keeps all Túratérkép maintenance code inside Docker.

The 8 GiB budget applies to immutable route-version directories only; it does not include the country's PMTiles basemap archive or legacy single-file GeoJSON. The cleanup process serializes with the route builder using the same lock file.


### Stale offline route index recovery

When a client has cached an older immutable route index and a requested chunk returns HTTP 409 (the old snapshot has already been pruned) or 404 (a chunk from that snapshot is no longer available), the frontend discards its in-memory catalogue, fetches the current catalogue/index, and retries the visible viewport once. It then reports any remaining missing chunks instead of retrying indefinitely. Chunks already verified in IndexedDB remain reusable by their SHA-256 identity.


## Browser-based offline integration tests

The frontend includes a dedicated Vite test page at `/offline-test.html` and Playwright coverage. The browser test uses real Chromium IndexedDB and a registered service worker; PMTiles fixture responses are provided locally by the test, so no external map or tile service is needed.

Run locally from `frontend/`:

```sh
npm install
npx playwright install chromium
npm run test:e2e
```

The tests verify that route indexes and GeoJSON chunks survive a page reload, that a PMTiles download interrupted after its first 4 MiB range resumes from the next missing range, and that the service worker serves a byte range spanning two stored chunks while the browser is offline. A separate end-to-end scenario opens an installed country map in the actual application, simulates a pruned immutable route-index snapshot, then interrupts the replacement chunk request with a network-disconnect error. The test verifies that the viewport is reported as partial and that a manual retry after connectivity is restored downloads the missing chunk and completes the view. Test fixtures are served locally by Vite and Playwright; no external map or tile service is required.

CI installs Chromium, builds the frontend, and runs the browser integration suite.


## GPS track recording

The map can record a hike using the device's browser geolocation API. Recording works without a network connection when the app is installed or served over HTTPS and location permission is granted. GPS fixes with accuracy worse than 50 metres are ignored; points are saved incrementally in IndexedDB so a reload or temporary loss of connectivity does not discard the recorded track. An unfinished recording is restored as paused on the next app launch and can be resumed. Completed tracks can be exported as GPX 1.1 files. Track data remains on the device; the app does not upload it to the server. Browser geolocation requires a secure context and suitable device GPS/location services.


## GPS route navigation

Select a loaded hiking route by clicking its line on the map, then open the navigation panel and start GPS guidance. The app snaps each sufficiently accurate GPS fix to the nearest segment of the selected LineString or MultiLineString, estimates progress and remaining distance along the stored geometry, and displays the lateral distance from the route. An off-route warning is raised only after three consecutive fixes more than 50 metres away; it clears after two consecutive fixes within 35 metres, using separate entry and recovery thresholds to reduce GPS-jitter alerts. While navigation is active, the map follows the GPS position by default; this camera-follow mode can be toggled in the navigation panel. The selected route geometry and the matching logic are local, so guidance can continue offline after the route has been loaded or cached. Proximity to the last coordinate of the currently loaded route geometry is detected after three consecutive accurate GPS fixes within 30 metres of that coordinate and 35 metres of the route line. Since route geometry is viewport-clipped, this is explicitly reported as the end of the loaded section, not as completion of the full OSM route; GPS guidance remains active. This is route-following guidance, not turn-by-turn navigation: OSM hiking relation member order is not guaranteed to represent a reliable sequence of walking instructions, so the app does not invent upcoming turns.
Navigation now attempts to reconstruct continuous route chains from OSM way-member geometries by joining matching endpoints (up to 20 m). Reversed members are oriented automatically. Disconnected components remain separate, and ambiguous junctions are not guessed; progress is measured only on the nearest connected component. This improves geometry ordering but does not replace a routable graph or turn-by-turn instruction engine.


The selected route can be fetched as a complete OSM relation independently of the current map viewport. For indexed offline country packages, the builder stores each complete relation in every spatial grid cell touched by its bounding box, allowing the client to reuse the full geometry from an already downloaded chunk. Online navigation requests the complete relation from the backend. OSM relation member ordering is not guaranteed to represent a continuous walking sequence, so distance progress remains a geometric estimate and the app does not claim turn-by-turn directions or authoritative destination detection.


When relation geometry contains disconnected components after endpoint reconstruction, GPS progress and remaining distance are explicitly local to the nearest component. The navigation panel labels these values accordingly and suppresses endpoint-arrival detection, preventing a disconnected fragment from being mistaken for the route finish.


### Navigációs irány kiválasztása

A navigációs panelen a felhasználó válthat a betöltött útvonalgeometria A→B és B→A iránya között. A fordítás a LineString koordinátasorrendjét, illetve MultiLineString esetén a vonalszakaszok sorrendjét és irányát is megfordítja. Az A/B jelölés kizárólag a betöltött geometria két végére utal, nem hivatalos túrakezdő- és célpontra. Navigáció közben az irány nem módosítható; leállítás után választható újra.


## Deployment configuration and operations

Copy `.env.example` to `.env` before deployment. The Compose stack keeps the API private to the internal Docker network and exposes only the Nginx frontend. See [deployment operations](deploy/README.md) for installation, update, backup and restore guidance.

Run the static deployment configuration check with:

```sh
bash scripts/verify-deployment.sh
```

Back up persistent offline package data with:

```sh
bash scripts/backup-data.sh
```

The backup script writes a timestamped archive and SHA-256 sidecar under `backups/`. Backups are excluded from container build contexts and should be copied to separate storage.


## Versioning and releases

The current development version is recorded in `VERSION`; release notes are maintained in `CHANGELOG.md`. Releases use tags matching the exact version with a `v` prefix (for example, `v0.1.0-alpha.1`). Pushing such a tag runs the release validation workflow: frontend production build, backend tests and Chromium browser tests. A GitHub Release is published only when all validation steps pass. The current alpha version is not a stable production release; target-device installation and offline/GPS field testing remain outstanding.


## Release preflight

Before creating a version tag, run the release preflight on a machine with Docker Compose and Python 3 installed:

```sh
bash scripts/pre-release-check.sh
```

The check validates the version/changelog match, required container/deployment files, Compose configuration, shell scripts and Python maintenance script. The GitHub release workflow runs the same check before tests and image publication. A successful CI run builds the multi-architecture images, but the first published release still requires creating the matching `v` tag (or dispatching the release workflow with that tag).


## Place search

The search box queries hiking routes already loaded on the map and, when the form is submitted, places through `GET /api/search`. The backend forwards explicit searches to a Nominatim-compatible geocoder (`GEOCODER_URL`), at most one request per 1.1 seconds, and caches results. There is deliberately no autocomplete, as the public Nominatim usage policy forbids it. Place search needs a network connection.


## Offline country packages on the Raspberry Pi

```sh
cd /opt/turaterkep && sudo bash scripts/install-offline-country.sh hu
```

This cuts the country out of the Protomaps daily build (about 480 MB for Hungary) and builds its hiking routes from the Geofabrik OSM extract, falling back to Overpass. No Planetiler run is needed. The installer does the same when `TURATERKEP_COUNTRIES="hu"` is set. Downloading a country in the app stores its map and all hiking routes.

Installing the app (PWA), GPS and offline start require opening it over HTTPS; browsers disable these on plain `http://` addresses.
