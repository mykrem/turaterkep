# Deployment operations

## One-line Raspberry Pi installation

On a clean Raspberry Pi running Debian 12 or newer, 64-bit ARM, run this single command as an administrator:

```sh
sudo apt-get update && sudo apt-get install -y curl && curl -fsSL https://raw.githubusercontent.com/mykrem/turaterkep/main/scripts/install-raspberry-pi.sh | sudo bash
```

The installer installs Docker Engine and the Docker Compose plugin from Docker's signed Debian repository when missing, downloads the current `main` source archive, preserves an existing `.env`, `data/`, and `backups/` without copying or duplicating large offline packages, then prefers pulling the published multi-architecture GHCR images and starts them with Docker Compose. If the configured image tag is not published or the registry is unavailable, it safely falls back to a local ARM64 build. Set `TURATERKEP_PREFER_PREBUILT=false` to force a local build. The default install directory is `/opt/turaterkep`; override it with `TURATERKEP_INSTALL_DIR` if needed.

When matching GHCR images are available, installation only downloads the ARM64 images and does not compile them on the Pi. Before the first published release, or if the configured tag cannot be pulled, the installer falls back to a local build. Later updates use the same one-line command; existing configuration and offline map data are preserved. The installer updates only the managed `TURATERKEP_VERSION` entry to match the downloaded application version; the remaining `.env` settings are retained.

## Runtime boundary

All persistent Túratérkép application components run in Docker Compose containers:

- `turaterkep`: Nginx frontend.
- `turaterkep-api`: FastAPI backend.

No host-installed Python, Node.js, Nginx, database, application daemon, cron job, or application systemd service is required. The only persistent host service required by the deployment is the Docker Engine daemon (with containerd as its runtime dependency). Do not enable the optional route-cleanup systemd timer on the host. Run maintenance with `bash scripts/cleanup-route-versions-container.sh`; it executes inside the API image. No host Python, cron, or application systemd service is needed.

The backend accepts the following `.env` tuning values, which Compose passes into the API container: `ROUTE_CACHE_TTL` (900 seconds), `ROUTE_CACHE_MAX_ENTRIES` (256 entries), `OVERPASS_MAX_CONCURRENT_REQUESTS` (4 per API process), `OVERPASS_MAX_RETRIES` (1 retry, maximum 2), `MAX_BBOX_AREA` (25 square degrees), and `OVERPASS_URL`. The cache and concurrency limit are per process; increasing the number of API workers increases the aggregate upstream request budget.

The API container runs as its unprivileged application user, has a read-only container filesystem, drops Linux capabilities, and enables `no-new-privileges`. The `/data` bind mount is technically writable at the Docker mount level so that separate maintenance containers can update packages, but the normal API process (UID 10001) is a read-only consumer and must not modify package files. Maintenance commands run as one-off root containers and are not persistent services. The frontend also enables `no-new-privileges`. Docker publishes only the configured frontend port; the API remains on the internal Compose network. Use HTTPS through a trusted reverse proxy or tunnel before enabling browser GPS features. Do not expose the FastAPI port directly to the internet.

## Updating

Run the same one-line installer command again. It refreshes application source and rebuilds/recreates the Compose containers while preserving `.env`, `data/`, and `backups/`.

## Backup and restore

The persistent data directory is `./data`. It contains offline packages and generated route data. Back it up before upgrades or package maintenance:

```sh
cd /opt/turaterkep
bash scripts/backup-data.sh
```

The script takes a shared package lock (so route/map publication and retention cannot change the offline package tree during the backup), creates a timestamped compressed archive under `./backups`, validates the gzip stream before publishing it, and writes the archive and checksum with private file permissions. If checksum publication fails, it removes the incomplete archive. It backs up `data/` only; it does not include `.env` or application source. Store a separate protected copy of `.env` because it may contain deployment secrets. Keep both backups outside the SD card or disk hosting the application. To restore data, stop the stack, recreate the `data/` directory, extract the archive into it with `tar -C data -xzf /path/to/backup.tar.gz`, then start the stack again.

## Operational checks

```sh
cd /opt/turaterkep
docker compose ps
docker compose logs --tail=100
bash scripts/health-check.sh
```

The API health endpoint is internal to the Compose network. To check it directly:

```sh
docker compose exec api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health').read().decode())"
```

## Hungary offline data

Generate the Hungary map and route packages on a workstation with adequate memory and storage:

```sh
bash scripts/build-hungary-packages.sh
```

Use `--routes-only` to skip Planetiler. Transfer the resulting package to the Pi using the documented SSH/rsync helper. The remote publisher (`scripts/publish-hungary-packages-remote.sh`) validates the staged package inside the API container, takes the shared package lock, compares complete immutable snapshot contents before reuse, and rolls the active PMTiles/index files back if publication fails. The release preflight runs a local fault-injection test that interrupts the second active-file replacement and verifies full rollback, then verifies a successful publication. The API acquires a shared read lock while serving the route index, route chunks, and viewport route data, so it cannot observe the publisher's multi-file replacement in progress. Package generation is not part of the Pi installation because it is resource-intensive.

## Published container images

The Compose file uses versioned GHCR images. The installer prefers those prebuilt multi-architecture images; until a matching tag is published it falls back to building from source on the Pi. The release workflow publishes `linux/amd64` and `linux/arm64` images only after validation succeeds, then logs out and verifies that both images can be pulled anonymously.

For the one-line installer to work without a registry login, both GitHub Container Registry packages (`frontend` and `backend`) must have **Public** visibility. On the first publication, if the anonymous-pull verification fails, open the repository owner's GitHub profile → Packages → select each Túratérkép package → Package settings → Change visibility → Public, then rerun the release workflow. The release itself is withheld until anonymous pulls succeed.

## Operational limitations

This repository does not yet include user accounts or an authenticated administration interface. Raspberry Pi performance and real-device GPS/offline behavior must be validated on the target hardware before production use.

## HTTPS on your own domain

PWA installation, GPS and offline start need HTTPS. In the Cloudflare dashboard create a tunnel, add a public hostname with service `http://turaterkep:80`, then run `sudo bash scripts/setup-https-tunnel.sh <domain>` on the Pi and paste the tunnel token. No router port needs to be opened. The site becomes publicly reachable; it has no login. The token is stored only in `.env`, and updates keep the tunnel enabled.
