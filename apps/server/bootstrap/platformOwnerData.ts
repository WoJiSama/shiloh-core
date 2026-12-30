import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { JarvisMemoryDto } from '../../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { AgentConsoleContext } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { JarvisApprovalItem } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type { LongTermMemoryEntry, UnifiedCommitmentStatus } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import type { UnifiedScopeKey } from '../../../packages/plugin-sdk/contracts/unifiedScope.js'
import { parseUnifiedScopeKey } from '../../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { ownerCommitmentConsole } from './ownerCommitmentConsole.js'
import { createOwnerMemoryHandlers } from './ownerMemoryManagement.js'
import { platformMemoryOperations } from './platformMemoryOperations.js'
import { DEFAULT_BUTLER_MEMORY_SETTINGS } from '../modules/storage/infrastructure/jarvisSettingsStore.js'
import type { PlatformHub } from './platformHub.js'

const memoryKinds = ['person_fact', 'preference', 'relationship', 'episode', 'knowledge', 'self_note', 'cognition_node', 'semantic_chunk'] as const
const pending = ['awaiting_approval', 'claimed', 'executing'] as const
const resolved = ['completed', 'failed', 'unknown', 'cancelled'] as const
const invalid = () => new AgentConsoleError('invalid_request')
const queryKeys = (query: Record<string, string>, allowed: readonly string[]) => {
  if (Object.keys(query).some(key => !allowed.includes(key))) throw invalid()
}
function choice<T extends string>(value: string | undefined, values: readonly T[]) {
  if (value === undefined) return undefined
  const result = values.find(candidate => candidate === value)
  if (!result) throw invalid()
  return result
}
function text(value: string | undefined, maximum: number) {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!trimmed || [...trimmed].length > maximum || /[\u0000-\u001f\u007f]/u.test(trimmed)) throw invalid()
  return trimmed
}

export function createPlatformOwnerData(hub: PlatformHub): AgentConsoleService[] {
  const { memory, models, auth } = hub
  const { agentId, scope: { ownerUserId } } = auth
  const scope = (scopeId: string, scopeKind: UnifiedScopeKey['scopeKind'] = 'owner'): UnifiedScopeKey =>
    ({ trustDomain: 'owner', agentId, scopeKind, scopeId, ownerUserId })
  const owner = (value: UnifiedScopeKey) => value.trustDomain === 'owner' && value.ownerUserId === ownerUserId && value.agentId === agentId
  const safe = (value: string) => models.allowsText(value) ? value : '[withheld]'
  const safeJson = (value: string) => models.allowsText(value) ? value : '{}'
  function bodyFields(value: AgentConsoleJson, fields: readonly string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) throw invalid()
    return value as Readonly<Record<string, AgentConsoleJson>>
  }
  const id = (value: string | undefined) => {
    if (!value || !value.trim() || [...value].length > 128 || /[\u0000-\u001f\u007f]/u.test(value) || !models.allowsText(value)) throw invalid()
    return value
  }
  const fence = (value: AgentConsoleJson | undefined, minimum: number) => {
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw invalid()
    return value
  }
  const queryFence = (value: string | undefined, minimum: number) => {
    if (value === undefined) return undefined
    if (!/^\d+$/u.test(value)) throw invalid()
    return fence(Number(value), minimum)
  }
  async function mutate(context: AgentConsoleContext, input: Parameters<typeof memory.mutateOwnerData>[0]) {
    const actor = await auth.authenticatedOwner('console', context.principal.id, context.signal)
    const authorize = async (tx: SqlExecutor) => {
      context.ensureCurrent()
      try { await auth.assertCurrent(tx, actor) } catch { throw new AgentConsoleError('forbidden') }
      context.ensureCurrent()
    }
    const result = await memory.mutateOwnerData(input, authorize)
    if (result.outcome === 'conflict' || result.outcome === 'not_found') throw new AgentConsoleError(result.outcome)
    return result
  }
  const checked = (value: unknown): AgentConsoleJson => {
    const serialized = JSON.stringify(value)
    if (!models.allowsText(serialized)) throw new AgentConsoleError('forbidden')
    return JSON.parse(serialized) as AgentConsoleJson
  }
  const entryDto = (entry: LongTermMemoryEntry): JarvisMemoryDto => {
    const { id, scopeKey, scope, kind, subjectId, content, epistemic, portable, status, confidence, importance, tags,
      embedding, embeddingModel, createdAt, updatedAt, lastAccessedAt, expiresAt, version } = entry
    let sourceScopeKey: string | undefined
    try { if (owner(parseUnifiedScopeKey(entry.provenance.sourceScopeKey))) sourceScopeKey = entry.provenance.sourceScopeKey } catch {}
    return { id, scopeKey, trustDomain: scope.trustDomain, scopeKind: scope.scopeKind, scopeId: scope.scopeId,
      ...(sourceScopeKey ? { sourceScopeKey } : {}), kind, subjectId, content: safe(content), epistemic, portable, status,
      confidence, importance, tags: tags.map(safe), hasEmbedding: !!embedding?.length, embeddingModel, createdAt, updatedAt,
      lastAccessedAt, expiresAt, version }
  }
  async function ownerAccess(context: AgentConsoleContext) {
    if (context.principal.via !== 'session') throw new AgentConsoleError('forbidden')
    context.ensureCurrent()
    const actor = await auth.authenticatedOwner('console', context.principal.id, context.signal)
    const ensureCurrent = () => {
      context.signal.throwIfAborted()
      context.ensureCurrent()
    }
    const storage = memory.forAuthorizedWrites(async tx => {
      ensureCurrent()
      try { await auth.assertCurrent(tx, actor) } catch { throw new AgentConsoleError('forbidden') }
      ensureCurrent()
    })
    return { actor, storage, ensureCurrent }
  }
  const commitments = ownerCommitmentConsole({
    allowsText: models.allowsText,
    async resolve(context) {
      const { actor, storage, ensureCurrent } = await ownerAccess(context)
      return { agentId, ownerUserId: actor.ownerUserId, commitments: storage.commitments, ensureCurrent, requirePlatformDispatch: true }
    },
  })
  const sharedMemory = ['read', 'consolidate', 'backfill', 'status'].map(name => 'jarvis.memories.' + name)
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.memories.write'({ params, body, query }, context) {
      queryKeys(query, [])
      const input = bodyFields(body, ['content', 'tags', 'kind', 'importance', 'expectedVersion', 'expectedDeletionGeneration'])
      const content = typeof input.content === 'string' ? input.content.trim() : ''
      if (!content || content.length > 2000 || !models.allowsText(content)) throw invalid()
      const { tags, importance } = input
      if (tags !== undefined && (!Array.isArray(tags) || tags.length > 16 || tags.some(tag =>
        typeof tag !== 'string' || tag.length > 48 || !models.allowsText(tag)))) throw invalid()
      if (importance !== undefined && (typeof importance !== 'number' || !Number.isFinite(importance) || importance < 0 || importance > 1)) throw invalid()
      if (input.kind !== undefined && typeof input.kind !== 'string') throw invalid()
      const kind = choice(typeof input.kind === 'string' ? input.kind : undefined, memoryKinds)
      const expectedVersion = fence(input.expectedVersion, 1)
      const expectedDeletionGeneration = fence(input.expectedDeletionGeneration, 0)
      const result = await mutate(context, { action: 'edit', id: id(params.id), agentId, now: Date.now(), content,
        ...(tags === undefined ? {} : { tags: tags as readonly string[] }), ...(importance === undefined ? {} : { importance }),
        ...(kind === undefined ? {} : { kind }), ...(expectedVersion === undefined ? {} : { expectedVersion }),
        ...(expectedDeletionGeneration === undefined ? {} : { expectedDeletionGeneration }) })
      if (result.outcome !== 'edited') throw new AgentConsoleError('request_failed')
      return { kind: 'json', value: checked({ ok: true, memory: entryDto(result.entry) }) }
    },
    async 'jarvis.memories.delete'({ params, query }, context) {
      queryKeys(query, ['expectedVersion', 'expectedDeletionGeneration'])
      const expectedVersion = queryFence(query.expectedVersion, 1)
      const expectedDeletionGeneration = queryFence(query.expectedDeletionGeneration, 0)
      const result = await mutate(context, { action: 'delete', id: id(params.id), agentId, now: Date.now(),
        ...(expectedVersion === undefined ? {} : { expectedVersion }), ...(expectedDeletionGeneration === undefined ? {} : { expectedDeletionGeneration }) })
      if (result.outcome !== 'deleted') throw new AgentConsoleError('request_failed')
      const { id: entryId, scopeKey, portable, scope: { trustDomain, scopeKind, scopeId } } = result.entry
      return { kind: 'json', value: checked({ ok: true, id: entryId, scope: { scopeKey, portable, trustDomain, scopeKind, scopeId } }) }
    },
    async 'jarvis.approvals.read'({ query }) {
      queryKeys(query, ['includeResolved', 'sessionId'])
      const include = choice(query.includeResolved, ['true', 'false'] as const) === 'true'
      const sessionId = text(query.sessionId, 128)
      if (sessionId && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(sessionId)) throw invalid()
      const states: readonly UnifiedCommitmentStatus[] = include ? [...pending, ...resolved] : pending
      const records = (await memory.commitments.list({ agentId, statuses: states,
        ...(sessionId ? { target: scope('web:' + sessionId) } : {}) })).filter(row => owner(row.target))
      const active = records.filter(row => (pending as readonly string[]).includes(row.status)).slice(0, 200)
      const past = include ? records.filter(row => (resolved as readonly string[]).includes(row.status))
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50) : []
      const approvals: JarvisApprovalItem[] = [...active, ...past].map(row => ({ id: row.id, title: safe(row.title),
        kind: row.kind, riskTier: row.riskTier, status: row.status, payloadJson: safeJson(row.payloadJson), createdBy: row.createdBy,
        scheduleAt: row.scheduleAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
        failureReason: row.failureReason === null ? null : safe(row.failureReason), resultJson: row.resultJson === null ? null : safeJson(row.resultJson),
        allowedActions: [] }))
      return { kind: 'json', value: checked({ approvals }) }
    },
  }
  for (const operation of sharedMemory) {
    handlers[operation] = async (request, context) => {
      if (operation !== 'jarvis.memories.read') queryKeys(request.query, [])
      const access = await ownerAccess(context)
      const memorySettings = operation === 'jarvis.memories.consolidate'
        ? (await hub.jarvisSettings()).memoryConsolidation : DEFAULT_BUTLER_MEMORY_SETTINGS
      const { embeddingPort, consolidator, authorize } = platformMemoryOperations({
        ...access, auth, models, settings: () => memorySettings,
      })
      const handlers = createOwnerMemoryHandlers({
        agentId, ownerUserId, ownerOnly: true, scopedOwner: true, storage: access.storage, allowsText: models.allowsText,
        embeddingPort, consolidator, authorizeMutation: authorize,
        authorizeEmbedding: scope => owner(scope) && models.ownerEmbeddingConfigured === true,
        async resolveSessionScope(sessionId) {
          const resolved = await hub.conversation.memoryScope(sessionId).catch(() => undefined)
          access.ensureCurrent()
          return resolved && owner(resolved) ? resolved : undefined
        },
      })
      const result = await handlers[operation]!(request, context)
      return result.kind === 'json' ? { ...result, value: checked(result.value) } : result
    }
  }
  return commitments.concat(AGENT_CONSOLE_SERVICES.flatMap<AgentConsoleService>(definition => {
    const handler = handlers[definition.operation]
    if (!handler) return []
    return [{ ...definition, maxBodyBytes: 16_384, async handle(request, context) {
      if (context.principal.via !== 'session') throw new AgentConsoleError('forbidden')
      context.ensureCurrent()
      const result = await handler(request, context)
      context.ensureCurrent()
      return result
    } }]
  }))
}
