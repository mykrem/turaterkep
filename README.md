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

This is the initial application scaffold. The first milestone provides the responsive map shell, PWA installability, Docker deployment, and clear extension points. Country-package generation/download and route ingestion are subsequent milestones; they must not be presented as working until implemented and tested.

## Development

Requirements: Node.js 22+ and npm.

```sh
cd frontend
npm install
npm run dev
```

## Raspberry Pi deployment

```sh
docker compose up -d --build
```

The app is served on port 8080 by default. Set `TURATERKEP_PORT` to change the host port.

## Planned milestones

1. Responsive MapLibre PWA shell and ARM64 Docker deployment.
2. OSM hiking relation ingestion, deduplication and route metadata.
3. Curated official-route registry with source provenance.
4. Country extract and vector-tile package pipeline, including storage estimates and resumable downloads.
5. Offline country package manager with integrity checks, progress, pause/resume and deletion.
6. Secure authenticated administration and a one-action GitHub deployment/update workflow.

## Licence

The application code is intended to be released under the MIT licence. Map data and third-party assets retain their own licences and attribution requirements.
