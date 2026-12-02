# Túratérkép API

FastAPI service used by the web client.

## Endpoints

- `GET /health` — health check.
- `GET /api/routes?south=...&west=...&north=...&east=...` — OSM hiking route GeoJSON for a bounding box. Requests are cached in memory; oversized areas are rejected.
- `GET /api/official-routes` — curated official-route records.
- `GET /api/offline/countries` — lists country packages that actually exist in `/data/packages`.
- `GET /api/offline/countries/{iso2}/download` — streams an available `.pmtiles` package.

## Official route registry

Edit `app/data/official_routes.json`. Each verified record must contain:

```json
{
  "relation_id": 123456,
  "name": "Example route",
  "source": "URL or named authoritative publisher",
  "verified_at": "2026-12-02"
}
```

Only records with a relation ID are used to set `official: true`. The source and verification date are exposed in route feature properties. The initial registry is deliberately empty.

## Offline package publishing

Place country packages in the persistent Docker volume at `/data/packages/{iso2}.pmtiles`, for example `hu.pmtiles`. The API advertises only files that exist. The package production pipeline, country-boundary clipping, style/sprite/font bundling, package signing/checksums and client-side offline rendering are not implemented yet.

Do not populate this directory by bulk-downloading the public OSM tile server. Generate packages from an OSM extract and a tile-generation workflow that permits this use, and include required OSM attribution.
