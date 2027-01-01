# Hespera Hub architecture

[简体中文](phase2.md) · [Home](../../README.en.md)

Hespera runs a single Hub for coordination, approvals, persistence, and channel adapters. Paired devices own execution of native subscription CLIs. The web console and desktop share a design system and use the same Hub service contracts.

| Layer | Responsibilities and entry points |
| --- | --- |
| Host | `apps/server/bootstrap` assembles standard and compatibility modes, resolves owner and role identity, and wires authenticated Console operations. |
| Domain | `packages/core` contains authorization decisions, task scheduling, device transport, session isolation, and model routing. |
| Persistence | Unified SQLite stores task, approval, lease, and receipt state, along with scoped quota and experience records. |
| Device | Desktop or headless clients negotiate capabilities over `/ws/devices/v2`. Devices retain credentials and independently check executable, profile, and workspace eligibility. |
| Channel | `packages/plugin-sdk` defines `ChannelAdapterV1`. Adapters declare channels and cards, and the Hub decides which principals can approve actions. [Adapter guide](../channels/adapter-v1.en.md) |

## Feature entry points

Use these paths under the authenticated Hub origin. Mutations use the Console's authorized transport and inherit its session and request protections. The examples are JSON bodies for that transport.

| Route | Behavior |
| --- | --- |
| `GET /api/workspace-sessions` | List workspace roles and sessions. Session focus binds one device. |
| `POST /api/task-center/action` | Create a bounded task proposal or act on an existing approval. Submit accepts a UUID request ID for idempotency. |
| `GET /api/account-pool` | Read subscription and API entries, account windows, route defaults, and shared ring data. |
| `POST /api/account-pool` | Update account entries and scenario defaults. API secrets are configured on the Hub and referenced by their environment variable names. |
| `POST /api/account-pool/:id/probe` | Check configured API connectivity and return status and latency. |
| `GET /api/automation` | Read configured rules, approval state, and delivery history. |
| `POST /api/automation` | Propose an idle rule or approve the exact reported rule version. |
| `GET /api/experience`, `POST /api/experience` | List scoped experiences and drafts, save a draft, and explicitly approve, merge, evaluate, or promote an entry. |

For example, set an existing API account as the default for coding.

```json
{"action":"scene","scene":"coding","id":"ACCOUNT_ENTRY_ID"}
```

For a subscription-based background review, use `action: "propose_idle"` with a rule containing `id`, `workspaceId`, `repositoryId`, `targetRef`, and a source such as:

```json
{
  "kind":"idle_quota_window",
  "provider":"codex",
  "deviceId":"hub",
  "profileId":"main",
  "window":"5h",
  "withinMs":300000,
  "minimumRemainingPercent":30,
  "interactiveReserve":2,
  "units":1,
  "template":"review_pending_work",
  "sessionId":"e22b9a98-cf22-4e19-a38b-2f540652f101"
}
```

Approve it separately with `{"ruleId":"night-review","version":"REPORTED_RULE_VERSION","approve":true}`. The native template needs a verified local Codex session, explicit model consent, and fresh configured quota reports. It runs with the lowest priority under a fixed read-only brief and keeps capacity for interactive requests. Idle launches stay on the approved subscription path.

## Authority and data flow

- Workspace sessions bind the owner's role and optional focus device. A device capability is a prerequisite for an operation. Task and approval authority is checked again before dispatch.
- The live broker holds bounded transient frames in memory. A short-lived, authenticated offer binds a briefing to an execution and lease. Execution state follows the authoritative receipt. Watching and interruption use separate actions.
- Shared account windows identify an account across multiple devices. A local cooldown can be removed without changing upstream throttling. Unreported quotas and unconfigured monthly API budgets display as unknown.
- Experience retrieval applies role and scope filters before ranking. Briefings carry up to three approved references, with a 400-token total. Forgetting removes scoped experience records inside the SQLite write and invalidates previously captured generations.
- Remote approval adapters authenticate the source and bind actions to host-issued tickets. The Hub claims the ticket nonce and records the approval within the same transaction. [Channel approval protocol](../channels/approval-callback.en.md)

[Earlier v2 architecture](shiloh-v2-agent-architecture.md) · [Development guide](../../CONTRIBUTING.en.md)
