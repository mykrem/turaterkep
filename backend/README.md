# Túratérkép API

FastAPI service used by the web client.

## Endpoints

- `GET /health` — health check.
- `GET /api/routes?south=...&west=...&north=...&east=...` — OSM hiking route GeoJSON for a bounding box. Requests use a bounded in-memory LRU/TTL cache; oversized areas are rejected. Cache entries are process-local.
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


## Overpass request and cache limits

Configure these values in the deployment `.env` file:

- `ROUTE_CACHE_TTL` — cache lifetime in seconds (default: `900`).
- `ROUTE_CACHE_MAX_ENTRIES` — maximum cached viewport responses per API process (default: `256`; minimum: `1`).
- `OVERPASS_MAX_CONCURRENT_REQUESTS` — maximum simultaneous upstream Overpass requests per API process (default: `4`; minimum: `1`). Both viewport and full-relation requests share this limit.

The cache and semaphore are in-memory and therefore scoped to one API worker/container process. If multiple API workers or replicas are configured, each has its own cache and concurrency budget; the effective upstream concurrency can therefore exceed the configured per-process value. A shared cache or distributed rate limiter is not currently provided.

- `OVERPASS_MAX_RETRIES` — retries after transient upstream failures (default: `1`; allowed range: `0`–`2`). HTTP 429, 502, 503 and 504 responses and transport-level network errors are retried. Other HTTP errors and invalid JSON are not retried. Numeric and HTTP-date `Retry-After` values are honored, with a 10-second maximum wait; fallback backoff is bounded. The shared concurrency slot remains held for the complete retry sequence.
