# Changelog

All notable changes to Túratérkép are documented here.

## 0.1.0-alpha.1 — alpha

First installable-alpha preparation milestone.

- React, TypeScript, Vite and MapLibre frontend.
- FastAPI backend for hiking route data and offline package delivery.
- Country-based PMTiles download with resumable chunks and SHA-256 verification.
- IndexedDB offline route cache and spatial route chunks.
- GPS track recording, GPX export and basic route-following guidance.
- Docker Compose deployment, environment template, Raspberry Pi setup helper and data backup helper.
- Offline country-package validator for PMTiles v3, SHA-256 manifests, immutable route indexes and spatial chunks.
- Validated SSH/rsync transfer of the active Hungary package to a Raspberry Pi.
- Place search (Nominatim, through the backend) and search among loaded routes.
- Offline map labels for places, peaks, water and roads, plus a distinct path/track style.
- The last used offline map reopens on start; outdated packages are offered as updates; free storage is checked before download.
- Track recording and navigation survive temporary GPS signal loss and keep the screen awake.
- Service worker: new releases are picked up, and the app starts offline after the first visit.
- Truncated Overpass responses are rejected instead of being cached or published.
- Package builders hold the package lock only while publishing, so the API is not blocked during generation.
- Offline route packages carry the curated official-route flags.
- Installer uses the published image tag format, builds non-main branches locally and checks the API before reporting success.
- Hiking overlay (Waymarked Trails), automatic route loading and waymark-coloured, tappable routes.
- Selectable points of interest, online and on offline maps.
- PNG and maskable icons, install offer and a clear HTTPS notice.
- `install-offline-country.sh` builds country maps on the Pi; downloads include every hiking route.
- Routes come from installed country packages first; Overpass servers have fallbacks.
- Outdoor redesign: hillshaded vector basemap (OpenFreeMap, Mapterhorn), muted route lines below labels, mobile tab bar and bottom sheets.
- Raspberry Pi ARM64 deployment and real-device validation are still required before a stable release.
