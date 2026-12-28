# Install or roll back a signed Hub release

[简体中文](install.md) · [Home](../../README.en.md)

Use Node.js 24 or later and the installer checked out from a trusted version of this project. On Unix and Git Bash use `bash install.sh`. On Windows PowerShell 5.1 or PowerShell 7 use `powershell -File .\install.ps1` or `pwsh -File ./install.ps1`. Both invoke the same installer and accept the same options.

## Offline package

Start with a publisher-provided archive and its sidecars. Get the publisher's Ed25519 public key through a separate trusted source.

```sh
bash install.sh --prefix ./shiloh-install --offline-package ./shiloh-release.tar.gz \
  --public-key ./shiloh-release.pub --npm-cache ./offline-npm-cache --dry-run
```

Remove `--dry-run` after checking the plan. The npm cache must contain every locked runtime dependency needed on the host. For artifact verification without installing dependencies, use `--artifact-only` in place of `--npm-cache`. An artifact-only installation needs dependencies before starting the Hub.

## HTTPS mirror

```sh
bash install.sh --prefix ./shiloh-install --mirror https://releases.example.org/shiloh \
  --version v2.0.0 --public-key ./shiloh-release.pub --dry-run
```

Remove `--dry-run` to download. The installer fetches `VERSION/shiloh-release.tar.gz` and its sidecars from the mirror, without following redirects. Use `--npm-registry HTTPS_URL` to select a different npm registry, or `--npm-cache PATH` for an offline dependency install after downloading the release.

## Package format

- USTAR archive compressed with gzip. Its root contains the verified release layout, including `release-manifest.json`. Use an extracted release directory from `npm run release:pack`. Package the directory contents so the manifest appears at the archive root.
- `shiloh-release.tar.gz.sha256` contains the lowercase SHA-256 digest, optionally followed by the filename.
- `shiloh-release.tar.gz.sha256.sig` contains a base64 Ed25519 signature over the exact checksum file bytes. `--checksum FILE` and `--signature FILE` override the default sidecar locations.

The installer verifies the signature, archive SHA-256, and release manifests before activation. Dry run parses options and prints the planned source and destination. It does not read keys or packages, download files, or create directories.

## Start and roll back

Keep a stable private configuration and data location outside of the versioned release directory. Stop the Hub before upgrading or rolling back.

```sh
release="$(bash install.sh --prefix ./shiloh-install --current)"
node "$release/scripts/start-agent.mjs" --config /absolute/path/to/hub/agent-config.sqlite --check
node "$release/scripts/start-agent.mjs" --config /absolute/path/to/hub/agent-config.sqlite
```

On a new installation, use `--init-standard` before checking and starting. Open the loopback console to create the first administrator.

An upgrade stages the release beside the active one and changes the selection after verification and dependency installation. A failed upgrade leaves the prior selection available. To choose the previous successful runtime release, run:

```sh
bash install.sh --prefix ./shiloh-install --rollback
```

Runtime rollback leaves SQLite data unchanged. Back up the configuration database and state before upgrading. Follow the project's recovery procedure when restoring data for an older schema. [Recovery and deployment documentation](../delivery/STANDARD.md)
