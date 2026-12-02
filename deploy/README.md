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
   curl --fail http://127.0.0.1:${TURATERKEP_PORT:-8080}/api/../health
   ```

The API health endpoint is internal to the Compose network. To check it directly, run:

```sh
docker compose exec api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health').read().decode())"
```

## Updating

Back up `data/` first, then:

```sh
docker compose pull
docker compose up -d --build
docker compose ps
```

The application images are built locally from the checked-out source; `pull` is optional and only applies if images are later published.

## Backup and restore

The persistent data directory is `./data`. It contains offline packages and generated route data. Back it up while package generation/cleanup jobs are stopped:

```sh
bash scripts/backup-data.sh
```

The script creates a timestamped compressed archive under `./backups`. Keep backups outside the SD card or disk hosting the application. To restore, stop the stack, extract the archive so its contents recreate the `data/` directory, then start the stack again.

## Operational notes

- The frontend is exposed on the configured host port; the API is only exposed inside the Compose network.
- Use HTTPS through a trusted reverse proxy or tunnel before enabling browser GPS features. Geolocation requires a secure context.
- Do not expose the FastAPI port directly to the internet.
- Generated country packages are intentionally not committed to Git.
- This repository does not yet include user accounts or an authenticated administration interface.
- Raspberry Pi performance and real-device GPS/offline behavior must be validated on the target hardware before production use.
