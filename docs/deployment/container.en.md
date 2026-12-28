# Deploy a single Hub with Docker

Build and start the standard Hub on your machine.

```sh
docker compose build
docker compose run --rm --no-deps hub create-setup-ticket
docker compose up -d
docker compose exec hub cat /var/lib/shiloh/setup-ticket.json
```

Use the private terminal to read the ticket. Open `http://127.0.0.1:8787`, then enter the ticket in the setup form alongside the new administrator credentials. The ticket expires in 30 minutes and the first successful setup consumes it. Discard the private ticket file after setup. To replace an expired ticket before creating an account, run `docker compose run --rm --no-deps hub create-setup-ticket --replace`, then restart the Hub.

The Compose service runs as UID 1000 with a read-only root filesystem and a writable state volume. SQLite commits to the state volume in WAL mode. The host port binds to loopback. Change the host-side port with `SHILOH_PORT`.

## Build from a verified release

Use an extracted directory from `npm run release:pack`. Get its `release-manifest.json` SHA-256 digest from your authenticated release process. Build with a named context containing that directory.

```sh
docker buildx build --load --tag shiloh-hub:verified \
  --build-arg BUILD_PATH=verified \
  --build-context release=/absolute/path/to/extracted-release \
  --build-arg SHILOH_RELEASE_MANIFEST_SHA256="$RELEASE_MANIFEST_SHA256" .
```

The build checks the pinned manifest, file hashes, and compiled asset manifests before installing the locked runtime dependencies. The source build compiles the backend and console in a dedicated stage. Both paths use the same runtime entry point. The container requires a Docker runtime and BuildKit for build verification.
