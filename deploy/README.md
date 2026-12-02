# Deployment operations

## One-line Raspberry Pi installation

On a clean Raspberry Pi running Debian 12 or newer, 64-bit ARM, run this single command as an administrator:

```sh
sudo apt-get update && sudo apt-get install -y curl && curl -fsSL https://raw.githubusercontent.com/mykrem/turaterkep/main/scripts/install-raspberry-pi.sh | sudo bash
```

The installer installs Docker Engine and the Docker Compose plugin from Docker's signed Debian repository when missing, downloads the current `main` source archive, preserves an existing `.env`, `data/`, and `backups/` without copying or duplicating large offline packages, then builds and starts the application with Docker Compose. The default install directory is `/opt/turaterkep`; override it with `TURATERKEP_INSTALL_DIR` if needed.

The first installation builds the ARM64 images on the Pi and can take several minutes. Ensure sufficient free disk space. Later updates use the same one-line command; existing configuration and offline map data are preserved.

## Runtime boundary

All persistent Túratérkép application components run in Docker Compose containers:

- `turaterkep`: Nginx frontend.
- `turaterkep-api`: FastAPI backend.

No host-installed Python, Node.js, Nginx, database, application daemon, cron job, or application systemd service is required. The only persistent host service required by the deployment is the Docker Engine daemon (with containerd as its runtime dependency). Do not enable the optional route-cleanup systemd timer on the host. Run maintenance with `bash scripts/cleanup-route-versions-container.sh`; it executes inside the API image. No host Python, cron, or application systemd service is needed.

Docker publishes only the configured frontend port; the API remains on the internal Compose network. Use HTTPS through a trusted reverse proxy or tunnel before enabling browser GPS features. Do not expose the FastAPI port directly to the internet.

## Updating

Run the same one-line installer command again. It refreshes application source and rebuilds/recreates the Compose containers while preserving `.env`, `data/`, and `backups/`.

## Backup and restore

The persistent data directory is `./data`. It contains offline packages and generated route data. Back it up before upgrades or package maintenance:

```sh
cd /opt/turaterkep
bash scripts/backup-data.sh
```

The script creates a timestamped compressed archive under `./backups`. Keep backups outside the SD card or disk hosting the application. To restore, stop the stack, recreate the `data/` directory, extract the archive into it with `tar -C data -xzf /path/to/backup.tar.gz`, then start the stack again.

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

Use `--routes-only` to skip Planetiler. Transfer the resulting package to the Pi using the documented SSH/rsync helper. Package generation is not part of the Pi installation because it is resource-intensive.

## Published container images

The Compose file supports GHCR images, but the first-install bootstrap currently builds from source on the Pi. A future release workflow can switch the default installer to pulling prebuilt multi-architecture images once a tagged release has actually been published.

## Operational limitations

This repository does not yet include user accounts or an authenticated administration interface. Raspberry Pi performance and real-device GPS/offline behavior must be validated on the target hardware before production use.
