# Deployment operations

## First installation

1. Install Docker Engine and the Docker Compose plugin.
2. Clone the repository and enter its root directory.
3. Copy `.env.example` to `.env` and adjust `TURATERKEP_PORT` if needed.
4. Start the stack:

   ```sh
   docker compose up -d --build
   ```

5. Check service health:

   ```sh
   docker compose ps
   curl --fail http://127.0.0.1:${TURATERKEP_PORT:-8080}/
   ```

The API health endpoint is internal to the Compose network. To check it directly, run:

```sh
docker compose exec api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health').read().decode())"
```

## Updating

Back up `data/` first, then:

```sh
docker compose pull
docker compose up -d
docker compose ps
```

Published multi-architecture images are pulled from GitHub Container Registry. To build from the checked-out source instead, run `docker compose up -d --build`.

## Backup and restore

The persistent data directory is `./data`. It contains offline packages and generated route data. Back it up while package generation/cleanup jobs are stopped:

```sh
bash scripts/backup-data.sh
```

The script creates a timestamped compressed archive under `./backups`. Keep backups outside the SD card or disk hosting the application. To restore, stop the stack, recreate the `data/` directory, extract the archive into it with `tar -C data -xzf /path/to/backup.tar.gz`, then start the stack again.

## Operational notes

- The frontend is exposed on the configured host port; the API is only exposed inside the Compose network.
- Use HTTPS through a trusted reverse proxy or tunnel before enabling browser GPS features. Geolocation requires a secure context.
- Do not expose the FastAPI port directly to the internet.
- Generated country packages are intentionally not committed to Git.
- This repository does not yet include user accounts or an authenticated administration interface.
- Raspberry Pi performance and real-device GPS/offline behavior must be validated on the target hardware before production use.

## Published container images

A successful tagged release publishes multi-architecture frontend and API images to GitHub Container Registry:

- `ghcr.io/mykrem/turaterkep/frontend:<tag>`
- `ghcr.io/mykrem/turaterkep/backend:<tag>`

Set `TURATERKEP_VERSION` in `.env` to the release tag (for example `v0.1.0-alpha.1`) before using `docker compose pull` and `docker compose up -d`. The Compose file retains build definitions so local builds remain possible with `docker compose up -d --build`.


## Automated Raspberry Pi setup

On Debian 12 ARM64, clone the repository and run:

```sh
sudo bash scripts/install-raspberry-pi.sh --install-docker
```

This installs Docker Engine and the Compose plugin from Docker's signed Debian APT repository, prepares `.env`, `data/packages`, and `backups`, and validates the deployment. Existing `.env` settings are never overwritten. Add `--start` to build and start from source. Use `--pull-images` only after a release image tag has been published and configured in `.env`.

Run post-install checks with `bash scripts/health-check.sh`. This checks frontend HTTP, backend health, and the offline country catalogue. It does not verify GPS reception or actual offline map rendering.

## Hungary offline data

Generate the Hungary map and route packages on a workstation with adequate memory and storage:

```sh
bash scripts/build-hungary-packages.sh
```

Use `--routes-only` to skip Planetiler. Transfer the resulting `data/packages/hu*` files to the Pi. The Raspberry Pi installer does not download or generate country data automatically.


## Transfer generated Hungary data to the Pi

Build and validate the packages on a workstation. Update the Pi's checkout to the same repository revision, then use SSH/rsync to transfer the active package:

```sh
bash scripts/deploy-hungary-packages.sh pi@raspberrypi /opt/turaterkep
```

The transfer script validates both the local package and the staged remote copy before publishing. It retains older immutable route versions and uses the route-package lock to avoid conflicting with route generation or cleanup. It does not restart Docker containers; after transfer, run `bash scripts/health-check.sh` on the Pi.
