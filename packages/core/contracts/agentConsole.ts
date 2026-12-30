import type { AgentBindingSnapshot, ConversationAddress } from '../../plugin-sdk/contracts/agentBinding.js'
import type { AgentProfileForgetCutoff } from './agentManagement.js'

export type AgentConsoleJson = null | boolean | number | string | readonly AgentConsoleJson[] | { readonly [key: string]: AgentConsoleJson }
export type AgentConsoleMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type AgentConsoleAuthAction = 'setup' | 'register' | 'login' | 'logout' | 'password'

/** Console identities are issued by the authentication service, never from request bodies. */
export interface AgentConsolePrincipal {
  readonly id: string
  readonly username: string | null
  readonly via: 'session' | 'token'
}

/** Only the authentication service receives browser cookies or the console token. */
export interface AgentConsoleCredentials {
  readonly setupTicket?:string
  readonly token: string
  readonly cookie: string
}

export interface AgentConsoleGuard {
  readonly signal: AbortSignal
  isCurrent(): boolean
  /** Services must call this again immediately before committing or dispatching a mutation. */
  ensureCurrent(): void
}

export interface AgentConsoleContext extends AgentConsoleGuard {
  readonly reauthorize?: () => Promise<void>
  readonly principal: AgentConsolePrincipal
  /** A current, complete host binding, including account, connection, agent, persona and revision.
   * Conversation services derive storage/native targets from this field, never a legacy bare group/body alias. */
  readonly binding?: AgentBindingSnapshot
  /** Host-only receipt metadata. Console routes must never accept it in request bodies. */
  readonly profileForget?: AgentProfileForgetCutoff
}

export interface ConsoleIdentity {
  readonly tenantId: string
  readonly userId: string
  readonly role: 'owner' | 'member'
  readonly capabilities: readonly string[]
  readonly policyRevision: number
  readonly grantGeneration: number
}
export interface AgentConsoleAuthState {
  readonly identity?: ConsoleIdentity & { readonly sessionEpoch: string }
  readonly setupTicketRequired?:boolean
  readonly hasUser: boolean
  readonly username: string | null
  readonly tokenWorks: boolean
  readonly via: 'session' | 'token' | null
}

export interface AgentConsoleAuthResult {
  readonly username?: string
  readonly message?: string
  /** An opaque Set-Cookie value. It is never included in a JSON response or service request. */
  readonly cookie?: string
}

export interface AgentConsoleAuthPort {
  identity?(principal: AgentConsolePrincipal): ConsoleIdentity | undefined
  sessionSignal?(principal: AgentConsolePrincipal): AbortSignal | undefined
  state(credentials: AgentConsoleCredentials, guard: AgentConsoleGuard): Promise<AgentConsoleAuthState>
  authenticate(credentials: AgentConsoleCredentials, guard: AgentConsoleGuard): Promise<AgentConsolePrincipal | undefined>
  run(action: AgentConsoleAuthAction, body: Readonly<Record<string, AgentConsoleJson>>, credentials: AgentConsoleCredentials,
    context: AgentConsoleGuard & { readonly principal?: AgentConsolePrincipal }): Promise<AgentConsoleAuthResult>
  authorize(principal: AgentConsolePrincipal, operation: string, binding: AgentBindingSnapshot | undefined,
    guard: AgentConsoleGuard): Promise<'allowed' | 'denied' | 'unavailable'>
  /** Synchronous session/token revocation check; the HTTP layer also rechecks after every await. */
  isCurrent(principal: AgentConsolePrincipal): boolean
}

export interface AgentConsoleRequest {
  readonly method: AgentConsoleMethod
  readonly pathname: string
  readonly params: Readonly<Record<string, string>>
  /** Authentication and binding selectors are removed before dispatch. */
  readonly query: Readonly<Record<string, string>>
  readonly body: AgentConsoleJson
  /** For existing multipart/image handlers. Content is bounded and credentials are not forwarded. */
  readonly bytes?: Uint8Array
  readonly contentType?: string
}

declare const committedResponseBrand: unique symbol
/** Opaque server-local evidence. A JSON flag or a structurally identical object is never evidence. */
export interface AgentConsoleCommittedResponse {
  readonly kind: 'committed-json'
  readonly [committedResponseBrand]: true
  readonly status?: number
}

/** Only the persistence owner holds the separate signing capability. */
export interface AgentConsoleCommitPort {
  open(context: AgentConsoleContext, request: AgentConsoleRequest, operation: string, authority: AgentConsoleGuard,
    checkResponse: (serialized: string) => void): void
  isCommitted(value: unknown): value is AgentConsoleCommittedResponse
  verify(value: AgentConsoleCommittedResponse, context: AgentConsoleContext, consume?: boolean): { readonly body: string; readonly status: number }
  close(context: AgentConsoleContext): void
}

export interface AgentConsoleSseEvent {
  readonly event?: string
  readonly data: AgentConsoleJson
}

export type AgentConsoleResponse = AgentConsoleCommittedResponse | {
  readonly kind: 'json'
  readonly value: AgentConsoleJson
  readonly status?: number
} | {
  readonly kind: 'bytes'
  readonly value: Uint8Array
  readonly contentType: string
  readonly status?: number
} | {
  readonly kind: 'sse'
  readonly stream: AsyncIterable<AgentConsoleSseEvent>
  readonly status?: number
}

/** Each installed operation names its permission and scope explicitly. No plugin proxy or fallback is installed. */
export interface AgentConsoleService {
  readonly operation: string
  readonly method: AgentConsoleMethod
  /** Exact path, with optional whole-segment :parameters; /api/auth and /api/bindings are reserved. */
  readonly path: string
  readonly scope: 'global' | 'conversation'
  readonly body?: 'json' | 'bytes'
  readonly maxBodyBytes?: number
  /** An absent handler is a known capability awaiting host wiring and returns 503. */
  handle?(request: AgentConsoleRequest, context: AgentConsoleContext): Promise<AgentConsoleResponse>
}

/** Existing non-proxy operations. The standalone host supplies real handlers or leaves them explicitly unavailable. */
export const AGENT_CONSOLE_SERVICES: readonly AgentConsoleService[] = Object.freeze([
  ['GET', '/api/workspace-sessions', 'workspace.sessions.read'],
  ['POST', '/api/workspace-sessions', 'workspace.sessions.change'],
  ['GET', '/api/account-pool', 'account-pool.read'],
  ['POST', '/api/account-pool', 'account-pool.update'],
  ['POST', '/api/account-pool/:id/probe', 'account-pool.probe'],
  ['GET', '/api/experience', 'experience.read'],
  ['POST', '/api/experience', 'experience.update'],
  ['GET', '/api/notifications', 'notifications.read'],
  ['POST', '/api/notifications', 'notifications.change'],
  ['POST', '/api/channels/approval/send', 'channels.approval.send'],
  ['GET', '/api/workspace', 'workspace.read'],
  ['GET', '/api/repairs', 'repairs.list'],
  ['POST', '/api/repairs', 'repairs.action'],
  ['GET', '/api/cli-config', 'cli-config.diagnostics'],
  ['GET', '/api/evaluations', 'evaluations.list'],
  ['POST', '/api/evaluations/check', 'evaluations.check'],
  ['GET', '/api/automation', 'automation.list'],
  ['POST', '/api/automation', 'automation.decision'],
  ['GET', '/api/development', 'development.list'],
  ['POST', '/api/development', 'development.action'],
  ['GET', '/api/task-center/watch', 'tasks.watch'],
  ['GET', '/api/task-center', 'tasks.list'],
  ['POST', '/api/task-center/action', 'tasks.action'],
  ['POST', '/api/task-center/read', 'tasks.read'],
  ['GET', '/api/device-nodes', 'nodes.list'],
  ['POST', '/api/device-nodes/action', 'nodes.action'],
  ['GET', '/api/enrollment', 'enrollment.list'],
  ['POST', '/api/enrollment/invite', 'enrollment.invite'],
  ['POST', '/api/enrollment/decision', 'enrollment.decision'],
  ['GET', '/api/plugins', 'plugins.list'],
  ['POST', '/api/plugins/invoke', 'plugins.invoke'],
  ['GET', '/api/project-knowledge', 'project-knowledge.read'],
  ['PUT', '/api/project-knowledge', 'project-knowledge.write'],
  ['POST', '/api/project-knowledge/:repoId/refresh', 'project-knowledge.refresh'],
  ['GET', '/api/overview', 'overview.read'],
  ['GET', '/api/overview/accounts', 'accounts.read'],
  ['GET', '/api/overview/stats', 'stats.read'],
  ['GET', '/api/runtime/invocations', 'invocations.read'],
  ['GET', '/api/sentinel', 'sentinel.read'],
  ['GET', '/api/apps', 'apps.read'],
  ['POST', '/api/accounts/action', 'accounts.action'],
  ['POST', '/api/accounts/add', 'accounts.add'],
  ['GET', '/api/accounts/managed', 'accounts.managed'],
  ['GET', '/api/connections/:connectionId/qq-login/:accountId', 'qq-login.read'],
  ['POST', '/api/connections/:connectionId/qq-login/:accountId', 'qq-login.refresh'],
  ['GET', '/api/connections/:connectionId/dingtalk-reply-policy', 'dingtalk-reply-policy.read'],
  ['PUT', '/api/connections/:connectionId/dingtalk-reply-policy', 'dingtalk-reply-policy.write'],
  ['GET', '/api/bot/stats', 'bot-stats.read'],
  ['GET', '/api/groups', 'groups.read'],
  ['GET', '/api/identities', 'identities.read'],
  ['GET', '/api/observe/summary', 'observe.read'],
  ['GET', '/api/config/:kind', 'config.read'],
  ['PUT', '/api/config/:kind', 'config.write'],
  ['GET', '/api/config-state', 'config-state.read'],
  ['GET', '/api/host/readiness', 'host.readiness'],
  ['POST', '/api/host/restart', 'host.restart'],
  ['GET', '/api/configuration/catalog', 'configuration.read'],
  ['POST', '/api/configuration/preview', 'configuration.preview'],
  ['POST', '/api/configuration/commit', 'configuration.commit'],
  ['GET', '/api/groups/:groupId/admin', 'group-admin.read', 'conversation'],
  ['PUT', '/api/groups/:groupId/admin', 'group-admin.write', 'conversation'],
  ['GET', '/api/groups/:groupId/admin/live', 'group-admin.live-read', 'conversation'],
  ['PUT', '/api/groups/:groupId/admin/live', 'group-admin.live-write', 'conversation'],
  ['GET', '/api/groups/:groupId/admin/samples', 'group-admin.samples-read', 'conversation'],
  ['DELETE', '/api/groups/:groupId/admin/samples/:sample', 'group-admin.samples-delete', 'conversation'],
  ['GET', '/api/groups/:groupId/emoji', 'emoji.live-read', 'conversation'],
  ['POST', '/api/groups/:groupId/emoji', 'emoji.live-write', 'conversation'],
  ['GET', '/api/pipeline/jobs', 'pipeline.read'],
  ['GET', '/api/persona/library', 'persona.read'],
  ['PUT', '/api/persona/library', 'persona.write'],
  ['GET', '/api/persona/accounts', 'persona-accounts.read'],
  ['GET', '/api/persona/assignments', 'persona-assignments.read'],
  ['PUT', '/api/persona/assignments', 'persona-assignments.write'],
  ['GET', '/api/ai/config', 'providers.read'],
  ['PUT', '/api/ai/config', 'providers.write'],
  ['POST', '/api/ai/probe', 'providers.probe'],
  ['POST', '/api/ai/probe-provider', 'providers.probe-provider'],
  ['GET', '/api/image/providers', 'images.providers'],
  ['GET', '/api/image/history', 'images.history'],
  ['POST', '/api/image/cancel', 'images.cancel'],
  ['POST', '/api/image/generate', 'images.generate', 'global', 'bytes'],
  ['POST', '/api/image/edit', 'images.edit', 'global', 'bytes'],
  ['GET', '/img/qrcode/:container', 'accounts.qrcode'],
  ['GET', '/img/:name', 'images.read'],
  ['GET', '/api/tokens/summary', 'tokens.summary'],
  ['GET', '/api/tokens/series', 'tokens.series'],
  ['GET', '/api/tokens/recent', 'tokens.recent'],
  ['GET', '/api/person-profiles', 'profiles.read'],
  ['POST', '/api/person-profiles/delete', 'profiles.delete', 'conversation'],
  ['POST', '/api/person-profiles/delete-field', 'profiles.delete-field', 'conversation'],
  ['GET', '/api/forgetting/:operationId', 'forgetting.read', 'conversation'],
  ['GET', '/api/games/turtle-soup/overview', 'turtle-soup.read', 'conversation'],
  ['GET', '/api/games/turtle-soup/candidates', 'turtle-soup.candidates', 'conversation'],
  ['GET', '/api/games/turtle-soup/rejected', 'turtle-soup.rejected', 'conversation'],
  ['POST', '/api/games/turtle-soup/puzzles/:id/audit', 'turtle-soup.audit', 'conversation'],
  ['PUT', '/api/games/turtle-soup/puzzles/:id/status', 'turtle-soup.status', 'conversation'],
  ['POST', '/api/games/turtle-soup/generate', 'turtle-soup.generate', 'conversation'],
  ['POST', '/api/games/turtle-soup/puzzles/:id/repair', 'turtle-soup.repair', 'conversation'],
  ['POST', '/api/games/turtle-soup/candidates/:id/recover', 'turtle-soup.recover', 'conversation'],
  ['POST', '/api/games/turtle-soup/puzzles/:id/score', 'turtle-soup.score', 'conversation'],
  ['DELETE', '/api/games/turtle-soup/puzzles/:id/score', 'turtle-soup.score-clear', 'conversation'],
  ['DELETE', '/api/games/turtle-soup/puzzles/:id', 'turtle-soup.delete', 'conversation'],
  // These API shapes are retained; the standalone host must supply its own account/policy services.
  ['GET', '/api/qzone/bots', 'qzone.accounts'],
  ['POST', '/api/qzone/publish', 'qzone.publish'],
  // Phase 3 Jarvis Web/PWA streaming chat center, L2 approvals, device nodes & event bus.
  ['GET', '/api/jarvis/sessions', 'jarvis.sessions.read'],
  ['PUT', '/api/jarvis/sessions/:sessionId', 'jarvis.sessions.rename'],
  ['GET', '/api/jarvis/sessions/:sessionId/messages', 'jarvis.messages.read'],
  ['GET', '/api/jarvis/sessions/:sessionId/messages/stream', 'jarvis.messages.stream'],
  ['POST', '/api/jarvis/chat/stream', 'jarvis.chat.stream'],
  ['GET', '/api/jarvis/approvals', 'jarvis.approvals.read'],
  ['POST', '/api/jarvis/approvals/:id/approve', 'jarvis.approvals.approve'],
  ['POST', '/api/jarvis/approvals/:id/reject', 'jarvis.approvals.reject'],
  ['GET', '/api/jarvis/devices', 'jarvis.devices.read'],
  ['POST', '/api/jarvis/devices/pair', 'jarvis.devices.pair'],
  ['POST', '/api/jarvis/devices/:deviceId/revoke', 'jarvis.devices.revoke'],
  ['GET', '/api/jarvis/events', 'jarvis.events.read'],
  ['POST', '/api/jarvis/events/webhook/:source', 'jarvis.events.ingest'],
  // Phase 4 Jarvis Omni-Device Ecosystem: full-duplex voice turns, mobile geofences & push routing.
  ['POST', '/api/jarvis/voice/turn', 'jarvis.voice.turn'],
  ['GET', '/api/jarvis/mobile/zones', 'jarvis.mobile.zones.read'],
  ['POST', '/api/jarvis/mobile/location', 'jarvis.mobile.location.ingest'],
  ['POST', '/api/jarvis/mobile/push/test', 'jarvis.mobile.push.test'],
  // Phase 5 Jarvis Live Operations: real-time SSE event stream & persisted settings.
  ['GET', '/api/jarvis/events/stream', 'jarvis.events.stream'],
  ['GET', '/api/jarvis/settings', 'jarvis.settings.read'],
  ['PUT', '/api/jarvis/settings', 'jarvis.settings.write'],
  // Phase 6B Device Persistence, One-Click Controlled OTA & Cross-Device Orchestration.
  ['GET', '/api/jarvis/devices/releases/latest', 'jarvis.devices.release.read'],
  ['POST', '/api/jarvis/devices/update', 'jarvis.devices.update'],
  ['GET', '/api/jarvis/devices/updates', 'jarvis.devices.updates.read'],
  ['GET', '/api/jarvis/devices/tasks', 'jarvis.devices.tasks.read'],
  ['POST', '/api/jarvis/devices/tasks', 'jarvis.devices.tasks.create'],
  ['POST', '/api/jarvis/devices/:deviceId/notify', 'jarvis.devices.notify'],
  // Phase 7 QQ Channel AgentKernel & Pluggable Capability Extensions.
  ['GET', '/api/jarvis/extensions', 'jarvis.extensions.read'],
  ['GET', '/api/jarvis/personas', 'jarvis.personas.read'],
  // Phase 8 True-Butler Brain: Memory Manager, Consolidation, Briefings & MCP Ecosystem.
  ['GET', '/api/jarvis/memories', 'jarvis.memories.read'],
  ['PUT', '/api/jarvis/memories/:id', 'jarvis.memories.write'],
  ['DELETE', '/api/jarvis/memories/:id', 'jarvis.memories.delete'],
  ['POST', '/api/jarvis/memories/consolidate', 'jarvis.memories.consolidate'],
  ['GET', '/api/jarvis/mcp/servers', 'jarvis.mcp.read'],
  ['POST', '/api/jarvis/mcp/servers/:name/probe', 'jarvis.mcp.probe'],
  ['POST', '/api/jarvis/briefing/run', 'jarvis.briefing.run'],
  ['GET', '/api/jarvis/goals', 'jarvis.goals.read'],
  ['POST', '/api/jarvis/goals', 'jarvis.goals.create'],
  ['POST', '/api/jarvis/goals/:id/run', 'jarvis.goals.run'],
  ['POST', '/api/jarvis/goals/:id/status', 'jarvis.goals.status'],
  ['GET', '/api/jarvis/reflections', 'jarvis.reflections.read'],
  ['POST', '/api/jarvis/reflections/run', 'jarvis.reflections.run'],
  ['POST', '/api/jarvis/reflections/:reportId/suggestions/:suggestionId', 'jarvis.reflections.resolve'],
  ['GET', '/api/jarvis/governance/status', 'jarvis.governance.read'],
  ['GET', '/api/jarvis/inner-life', 'jarvis.inner-life.read'],
  ['POST', '/api/jarvis/inner-life/tick', 'jarvis.inner-life.tick'],
  ['GET', '/api/jarvis/journal', 'jarvis.journal.read'],
  ['POST', '/api/jarvis/journal/generate', 'jarvis.journal.generate'],
  ['GET', '/api/jarvis/vibe-samples', 'jarvis.vibe.read'],
  ['POST', '/api/jarvis/vibe-samples', 'jarvis.vibe.save'],
  ['DELETE', '/api/jarvis/vibe-samples/:id', 'jarvis.vibe.delete'],
  ['GET', '/api/jarvis/open-loops', 'jarvis.open-loops.read'],
  ['POST', '/api/jarvis/open-loops/:id/status', 'jarvis.open-loops.status'],
  ['GET', '/api/jarvis/traces', 'jarvis.traces.read'],
].map(([method, servicePath, operation, scope, body]) => Object.freeze({
  method: method as AgentConsoleMethod, path: servicePath!, operation: operation!, scope: (scope ?? 'global') as 'global' | 'conversation',
  ...(body ? { body: body as 'bytes', maxBodyBytes: 60 * 1024 * 1024 } : {}),
})))

export const MAX_INSTALLED_CONSOLE_SERVICES = Math.max(256, AGENT_CONSOLE_SERVICES.length + 24)

export interface AgentConsolePorts {
  readonly auth: AgentConsoleAuthPort
  readonly services: readonly AgentConsoleService[]
  readonly bindings: {
    list(): readonly AgentBindingSnapshot[]
    resolve(target: ConversationAddress): AgentBindingSnapshot | undefined
  }
  /** The live host/IPC authority, independent of plugin globals and raw Redis keys. */
  readonly authority: { readonly signal: AbortSignal; isCurrent(): boolean }
  /** Execution configuration retirement must not terminate authentication or its own committed response. */
  readonly execution?: { readonly signal: AbortSignal; isCurrent(): boolean }
  /** A managed supervisor starts the next process after an accepted restart response. */
  requestRestart?(): void
  readonly commits?: AgentConsoleCommitPort
  /** Reuse the host's credential filter. Returning false suppresses the entire response. */
  allowsResponse(body: string | Uint8Array, contentType: string): boolean
}

export interface PublicMessage {
  readonly code: AgentConsoleErrorCode | PublicReasonCode
  readonly params: Readonly<Record<string, string | number>>
  readonly retryable: boolean
}

export type PublicReasonCode = 'permission_review' | 'probe_ok' | 'probe_failed' | 'not_configured' | 'session_default' | 'blocked' | 'complete' | 'unconfirmed'

export type AgentConsoleErrorCode = 'unauthorized' | 'forbidden' | 'invalid_request' | 'conflict' | 'unavailable' |
  'not_found' | 'method_not_allowed' | 'body_too_large' | 'request_failed' | 'commit_outcome_unknown' | 'configuration_recovery_required' | 'candidate_stale'

/** Fixed public diagnostics prevent credentials or upstream exception text reaching the browser. */
export class AgentConsoleError extends Error {
  constructor(readonly code: AgentConsoleErrorCode) { super(code) }
}
