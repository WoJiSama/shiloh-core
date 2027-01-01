# Develop and contribute to Hespera

[简体中文](CONTRIBUTING.md) · [Home](README.en.md)

Use Node.js 24 or later for the installer and source-level offline regression tests. The source package also lists the minimum Node version supported by its runtime. Install locked dependencies in the root and Console workspace.

```sh
npm ci
npm ci --prefix packages/console --workspaces=false
npm run backend:typecheck
npm run backend:build
npm run console:build
```

On Windows, inspect the desktop UI's dependency path before installing in that directory. A shared `node_modules` junction must remain intact. The root and Console installs above are sufficient for Web Hub development.

## Work at the normal entry points

- Use `apps/server/bootstrap` for host assembly and operations, `packages/core` for shared authority and storage, and `packages/console` for the web UI. Keep shared UI in `packages/console/src/shared-ui` independent from Node, HTTP, and Tauri.
- Add or modify channels through `packages/plugin-sdk` and a plugin workspace. The Hub owns authorization, approval tickets, and execution records. See the [channel adapter guide](docs/channels/README.en.md).
- Update both `zh-CN` and `en-US` catalogs for new Console text and public message codes. Use generated protocol types for TS and Rust device messages.
- Preserve support for existing records and both host configurations. When adding a SQLite migration, update offline recovery and exercise a clean restore. [Architecture and API map](docs/architecture/phase2.en.md) · [Security baseline](docs/SECURITY_BASELINE.md)

## Verify changes

```sh
npm run test:boundaries
npm run i18n:check
npm run jargon:check
npm run backend:typecheck
npm run test:portable
node --test tests/phase2Domain.test.js tests/phase2Install.test.js
```

Run `npm run protocol:generate` after changing the device schema and `npm run protocol:check` to verify generated files. Use `node scripts/backend-test.mjs --list` for test inventory and `--file` for a focused compiled regression. Windows installer coverage requires Git Bash and Windows PowerShell. [Backend test guide](docs/testing.md)

## External verification

Offline tests cover source contracts, local fixtures, and signed installer behavior. Native Tauri tasks require Rust, per-platform build tools, and a generated locked Cargo dependency graph. Run the desktop release workflow and exercise enrollment, live sessions, interruption, and local confirmation on Windows, macOS, and Linux. Run Docker build and Compose startup on a Docker host. Use explicitly approved accounts and physical devices to verify provider-backed CLI behavior and direct connections. Record the platform, command, and observed result for each external check. [Docker setup](docs/deployment/container.en.md)
