<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hespera/hespera-wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hespera/hespera-wordmark-light.svg" />
    <img alt="Hespera" src="./docs/assets/hespera/hespera-wordmark-dark.svg" width="380" />
  </picture>
</p>

# Hespera

[简体中文](README.md)

**Hespera** is a self-hosted AI assistant and QQ chat companion. The same agent kernel handles conversations, memory, reminders, and tool work across the Web Hub, QQ direct and group chats, and paired devices.

## Install a signed release

Use Node.js 24 or later. Obtain the signed release archive, the publisher's independently trusted Ed25519 public key, and a populated npm cache for an offline installation.

```sh
bash install.sh --prefix "./shiloh-install" --offline-package ./shiloh-release.tar.gz \
  --public-key ./shiloh-release.pub --npm-cache ./offline-npm-cache --dry-run
```

Review the plan and remove `--dry-run` to proceed. On Windows, run the installer with PowerShell 5.1 or PowerShell 7.

```powershell
powershell -File .\install.ps1 --prefix "$env:LOCALAPPDATA\Hespera" --offline-package .\shiloh-release.tar.gz --public-key .\shiloh-release.pub --npm-cache .\offline-npm-cache
```

The installer supports HTTPS mirrors, atomic release selection, and rollback. Run `--current` to find the active release, then start it with `node scripts/start-agent.mjs --config <path-to-config-database>`. For a new Hub, run the same command with `--init-standard` first. Keep configuration and data outside the release directories. [Installer options, signatures, and rollback](docs/deployment/install.en.md)

Docker Compose runs a single Hub with SQLite WAL and a persistent volume. The host port binds to loopback by default. Initial setup uses a short-lived, single-use ticket. [Docker deployment](docs/deployment/container.en.md)

## Start from source

Install the repository and console dependencies, then build and initialize the standard Hub.

```sh
npm ci
npm ci --prefix packages/console --workspaces=false
npm run backend:build
npm run console:build
node scripts/start-agent.mjs --init-standard
node scripts/start-agent.mjs --check
npm run agent:start
```

Open the [local console](http://127.0.0.1:8787) to create the administrator account. Standard mode makes device management and setup available without a model, channel, or Redis. Existing v1 configuration with legacy channels runs in compatibility mode and retains its configured Redis leases, queues, and credentials. [Standard mode and recovery](docs/delivery/STANDARD.md) · [Console guide](console/README.md)

The standard host resets model call budgets at 00:00 UTC. The shared pool and each user's personal allowance default to 1,000 calls per day. Set `SHILOH_MODEL_CALL_BUDGET` and `SHILOH_PERSONAL_MODEL_CALL_BUDGET` to adjust them. Shared models use both allowances. Private models use only the personal allowance. The model integration page shows usage, holds, remaining calls, and the next reset.

## What you can use

- **Web Hub.** Chat from the workspace, keep conversations scoped to their role, and assign one focus device to a session. Use the task center for work, approvals, and automation rules.
- **Workflows.** The standard host offers workflows and business tasks. Review and reconfirm an approved automation after editing its workflow. For an unconfirmed step, check the device record first. Confirming that it never ran refunds the hold. If the device reported success after reconnecting, stop the run or wait for its deadline before confirming execution and settling the charge. Both decisions release write locks without restarting a stopped or expired run.
- **Paired devices.** Use approved tools on ServerOps nodes, Windows PCs, desktop companions, and Home Assistant bridges. Hosts with native session support can also show authorized CLI sessions and offer remote turns on eligible devices.
- **Model integration.** Manage subscription accounts and API routes separately. Local CLI credentials stay on the device. Configure defaults for reasoning, coding, vision, and compression. Idle automation requires fresh quota evidence and explicit approval.
- **Memory and notifications.** Approve reference notes before they enter the experience library. Proactive alerts and morning summaries are opt-in.
- **QQ.** Connect through NapCat or OneBot v11. Owner direct messages can use approved tools. Other chats stay in the public trust domain. Group response behavior and optional features are managed per group.

[Architecture and API examples](docs/architecture/phase2.en.md) · [Channel adapter development](docs/channels/README.en.md) · [Security baseline](docs/SECURITY_BASELINE.md)

Native Tauri release builds and real-device verification on Windows, macOS, and Linux remain external validation work. Docker startup and provider-backed CLI verification also require their target environments. [Contribution and verification guide](CONTRIBUTING.en.md)

## Compatibility, acknowledgments, and license

For TRSS-Yunzai compatibility, see the [legacy migration guide](docs/architecture/legacy-core-migration.md), [plugin commands](docs/commands.md), and [bindings](docs/architecture/agent-bindings.md).

Hespera originated in Cat-bl's shiloh-plugin. Thanks to the upstream project for the Yunzai plugin structure and initial features. Hespera is available under the [MIT license](LICENSE).
