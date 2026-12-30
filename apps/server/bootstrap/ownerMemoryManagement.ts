import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleContext, AgentConsoleJson, AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type {
  ButlerMemoryConsolidatorPort,
  JarvisMemoryConsolidationResponse,
  JarvisMemoryDto,
  JarvisMemoryScopeDto,
  UnifiedEmbeddingPort,
} from '../../../packages/plugin-sdk/contracts/butlerBrain.js'
import { WEB_SESSION_ID_PATTERN } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type { LongTermMemoryEntry, LongTermMemoryKind, UnifiedScopeKey, UnifiedStoragePort } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { protectKernelText } from '../../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { assertValidUnifiedScopeKey, isEntryRedactedByRules, parseUnifiedScopeKey, serializeUnifiedScopeKey } from '../../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

export interface OwnerMemoryManagementPorts {
  readonly agentId: string
  readonly ownerUserId: string
  readonly scopedOwner?: boolean
  readonly storage: Pick<UnifiedStoragePort, 'longTerm' | 'working'>
  readonly ownerOnly?: boolean
  readonly authorizeEmbedding?: (scope: UnifiedScopeKey, context: AgentConsoleContext) => boolean | Promise<boolean>
  readonly resolveSessionScope?: (sessionId: string, context: AgentConsoleContext) => Promise<UnifiedScopeKey | undefined>
  readonly authorizeMutation?: (context: AgentConsoleContext) => void | Promise<void>
  readonly embeddingPort?: UnifiedEmbeddingPort
  readonly consolidator?: ButlerMemoryConsolidatorPort
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}

const memoryKinds = [
  'person_fact', 'preference', 'relationship', 'episode', 'knowledge', 'self_note', 'cognition_node', 'semantic_chunk',
] as const satisfies readonly LongTermMemoryKind[]
const memoryStatuses = ['active', 'archived', 'superseded'] as const
const softQuota = 500
const backfillLimit = 20
export const OWNER_MEMORY_READ_QUERY_KEYS = ['q', 'trustDomain', 'scopeId', 'sessionId', 'kind', 'status', 'id', 'offset', 'limit'] as const

function invalidRequest(): never {
  throw new AgentConsoleError('invalid_request')
}

function jsonObject(body: AgentConsoleJson, allowed: readonly string[]): Readonly<Record<string, AgentConsoleJson>> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) {
    return invalidRequest()
  }
  return body as Readonly<Record<string, AgentConsoleJson>>
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find(candidate => candidate === value) ?? invalidRequest()
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback
  return typeof value === 'boolean' ? value : invalidRequest()
}

function memoryId(value: string | undefined): string {
  if (!value?.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) return invalidRequest()
  return value
}

function pageLimit(value: string | undefined): number {
  if (value === undefined) return 50
  if (!/^-?\d+$/u.test(value)) return invalidRequest()
  return Math.max(1, Math.min(200, Number(value)))
}

function readMemoryEdit(value: AgentConsoleJson) {
  const body = jsonObject(value, ['content', 'tags', 'importance', 'kind'])
  const content = typeof body.content === 'string' ? body.content.trim() : ''
  if (!content || content.length > 2000) return invalidRequest()
  const { tags, importance } = body
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > 16 || tags.some(tag => typeof tag !== 'string' || tag.length > 48))) {
    return invalidRequest()
  }
  if (importance !== undefined && (typeof importance !== 'number' || !Number.isFinite(importance) || importance < 0 || importance > 1)) {
    return invalidRequest()
  }
  const kind = body.kind === undefined ? undefined : choice(body.kind, memoryKinds)
  return { content, tags: tags as readonly string[] | undefined, importance, kind }
}

function memoryScope(entry: LongTermMemoryEntry) {
  const { scopeKey, scope: { trustDomain, scopeKind, scopeId }, portable } = entry
  return { scopeKey, trustDomain, scopeKind, scopeId, portable } satisfies JarvisMemoryScopeDto
}

function toMemoryDto(entry: LongTermMemoryEntry, screenText: (text: string) => string) {
  const { id, provenance, kind, subjectId, content, epistemic,
    status, confidence, importance, tags, embedding, embeddingModel, createdAt, updatedAt, lastAccessedAt, expiresAt, version } = entry
  return { id, ...memoryScope(entry), sourceScopeKey: provenance.sourceScopeKey, kind, subjectId,
    content: screenText(content), epistemic, status, confidence,
    importance, tags: tags.map(screenText), hasEmbedding: Boolean(embedding?.length), embeddingModel, createdAt, updatedAt, lastAccessedAt, expiresAt,
    version } satisfies JarvisMemoryDto
}

function handleMemoryConflict(error: unknown): never {
  if (error instanceof Error && ['memory_deletion_generation_conflict', 'Memory deletion generation changed', 'memory_version_conflict'].includes(error.message)) {
    throw new AgentConsoleError('conflict')
  }
  throw error
}

export function createOwnerMemoryHandlers(ports: OwnerMemoryManagementPorts): Record<string, NonNullable<AgentConsoleService['handle']>> {
  const { agentId, storage, embeddingPort, consolidator, allowsText } = ports
  const now = ports.now ?? Date.now
  const screenText = (value: string): string => protectKernelText(value, allowsText)
  const owner = ports.scopedOwner ? { ownerUserId: ports.ownerUserId } : {}
  const ownerScope = (scopeId: string): UnifiedScopeKey => ({ trustDomain: 'owner', agentId, ...owner, scopeKind: 'owner', scopeId })
  const visibleScope = (scope: UnifiedScopeKey) => scope.agentId === agentId &&
    (scope.trustDomain === 'owner' ? (scope.ownerUserId === owner.ownerUserId ||
      (!ports.scopedOwner && scope.ownerUserId === ports.ownerUserId && scope.scopeId.startsWith('work:')))
      : !ports.ownerOnly && !ports.scopedOwner)
  let pendingMemoryMutation = Promise.resolve()

  async function editableMemory(id: string) {
    const existing = await storage.longTerm.getEntry(id)
    if (!existing || !visibleScope(existing.scope) || existing.status === 'redacted' ||
        isEntryRedactedByRules(existing, await storage.longTerm.getRedactions(agentId))) throw new AgentConsoleError('not_found')
    if (existing.status === 'superseded') throw new AgentConsoleError('conflict')
    return existing
  }

  async function checkCurrent(context: AgentConsoleContext) {
    context.signal.throwIfAborted()
    context.ensureCurrent()
    await context.reauthorize?.()
    await ports.authorizeMutation?.(context)
    context.signal.throwIfAborted()
    context.ensureCurrent()
  }

  async function canEmbed(scope: UnifiedScopeKey, context: AgentConsoleContext) {
    const authorized = Boolean(embeddingPort?.configured &&
      (ports.authorizeEmbedding ? await ports.authorizeEmbedding(scope, context) : !ports.ownerOnly))
    context.signal.throwIfAborted()
    context.ensureCurrent()
    return authorized
  }

  async function embed(text: string, scope: UnifiedScopeKey, context: AgentConsoleContext, authorized = false) {
    if (allowsText?.(text) === false || (!authorized && !await canEmbed(scope, context))) return null
    context.signal.throwIfAborted()
    context.ensureCurrent()
    const result = await embeddingPort!.embed(text, { signal: context.signal }).catch(() => null)
    context.signal.throwIfAborted()
    context.ensureCurrent()
    return result
  }

  async function webSession(value: unknown, context: AgentConsoleContext) {
    if (typeof value !== 'string' || !WEB_SESSION_ID_PATTERN.test(value)) return invalidRequest()
    if (ports.resolveSessionScope) {
      const scope = await ports.resolveSessionScope(value, context)
      if (!scope || scope.trustDomain !== 'owner' || !visibleScope(scope)) throw new AgentConsoleError('not_found')
      return scope
    }
    const scope = ownerScope(`web:${value}`)
    if (value !== 'default' && !await storage.working.getSession(scope)) throw new AgentConsoleError('not_found')
    return scope
  }

  function publicDto(entry: LongTermMemoryEntry) {
    const dto = toMemoryDto(entry, screenText)
    const { sourceScopeKey, ...safe } = dto
    if (sourceScopeKey && allowsText?.(sourceScopeKey) !== false) {
      if (!ports.ownerOnly) return dto
      try { if (visibleScope(parseUnifiedScopeKey(sourceScopeKey))) return dto } catch {}
    }
    return safe
  }

  async function listPage(filter: Parameters<UnifiedStoragePort['longTerm']['listEntries']>[0]) {
    if (storage.longTerm.listEntriesPage) return storage.longTerm.listEntriesPage(filter)
    const items = await storage.longTerm.listEntries(filter)
    return { items, total: items.length }
  }

  function mutateMemory<T>(mutation: () => Promise<T>): Promise<T> {
    const result = pendingMemoryMutation.then(mutation)
    pendingMemoryMutation = result.then(() => undefined, () => undefined)
    return result
  }

  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.memories.read'({ query }, context) {
      if (Object.keys(query).some(key => !(OWNER_MEMORY_READ_QUERY_KEYS as readonly string[]).includes(key))) return invalidRequest()
      const q = query.q?.trim()
      if (q && (q.length > 512 || /[\u0000-\u001f\u007f]/u.test(q) || allowsText?.(q) === false)) return invalidRequest()
      const trustDomain = choice(query.trustDomain ?? 'owner', ['owner', 'public'])
      const scopeId = query.scopeId?.trim()
      if (scopeId && (/[\u0000-\u001f\u007f]/u.test(scopeId) || allowsText?.(scopeId) === false)) return invalidRequest()
      if (query.sessionId !== undefined && (scopeId || trustDomain !== 'owner')) return invalidRequest()
      const selected = query.sessionId === undefined ? undefined : await webSession(query.sessionId, context)
      const selectedScope: UnifiedScopeKey = selected ?? (trustDomain === 'public' && scopeId
        ? { trustDomain, agentId, scopeKind: 'group', scopeId }
        : ownerScope(scopeId || 'web:default'))
      let viewerScope: UnifiedScopeKey
      try { viewerScope = assertValidUnifiedScopeKey(selectedScope) } catch { return invalidRequest() }
      const kind = query.kind === undefined ? undefined : choice(query.kind, memoryKinds)
      const limit = pageLimit(query.limit)
      const offset = query.offset === undefined ? 0 : /^\d{1,9}$/u.test(query.offset) ? Number(query.offset) : invalidRequest()
      const entryId = query.id === undefined ? undefined : memoryId(query.id)
      if (entryId && allowsText?.(entryId) === false) return invalidRequest()
      const status = query.status === undefined ? undefined : choice(query.status, memoryStatuses)
      const base = { viewerScope, now: now(), limit, offset,
        ...(selected || scopeId ? { exactScopeOnly: true } : {}),
        ...(ports.scopedOwner && !selected && !scopeId ? { ownerWide: true } : {}),
        ...(query.trustDomain !== undefined || ports.ownerOnly || selected ? { entryTrustDomain: trustDomain } : {}),
        ...(trustDomain === 'public' ? { entryScopeKind: 'group' as const } : {}),
      }
      const filter = { ...base, includeExpiredHistory: true, ...(kind === undefined ? {} : { kinds: [kind] }),
        ...(entryId === undefined ? {} : { entryId }),
        statuses: status === undefined ? entryId ? memoryStatuses : ['active'] as const : [status] }
      context.ensureCurrent()
      const generation = await storage.longTerm.getDeletionGeneration?.(agentId)
      const available = !(trustDomain === 'public' && (ports.ownerOnly || ports.scopedOwner))
      let entries: LongTermMemoryEntry[] = []
      let total = 0
      if (available && entryId) {
        const entry = await storage.longTerm.getEntry(entryId)
        if (entry && visibleScope(entry.scope) && memoryStatuses.some(value => value === entry.status) &&
          (status === undefined || status === entry.status) && (kind === undefined || kind === entry.kind) &&
          (!base.entryTrustDomain || base.entryTrustDomain === entry.scope.trustDomain) &&
          (!base.entryScopeKind || base.entryScopeKind === entry.scope.scopeKind) &&
          (!base.exactScopeOnly || entry.scopeKey === serializeUnifiedScopeKey(viewerScope)) &&
          (entry.scope.trustDomain !== 'public' || entry.provenance.sourceScopeKey === entry.scopeKey) &&
          (entry.status !== 'active' || entry.expiresAt === null || entry.expiresAt > base.now) &&
          !isEntryRedactedByRules(entry, await storage.longTerm.getRedactions(agentId))) {
          total = 1
          if (offset === 0) entries = [entry]
        }
      } else if (available && q) {
        const embedded = await embed(q, viewerScope, context)
        const search = { ...filter, queryText: q, touchAccess: false,
          ...(embedded ? { queryEmbedding: embedded.vector, embeddingModel: embedded.model } : {}) }
        const result = storage.longTerm.hybridSearchPage ? await storage.longTerm.hybridSearchPage(search) : undefined
        const hits = result?.items ?? await storage.longTerm.hybridSearch(search)
        entries = hits.map(({ entry }) => entry)
        total = result?.total ?? hits.length
      } else if (available) {
        const result = await listPage(filter)
        entries = result.items
        total = result.total
      }
      const healthFilter = { ...base, limit: 1, offset: 0, entryTrustDomain: trustDomain, includeEmbeddings: false }
      const health = !available ? { active: 0, missingEmbeddings: 0, peakScopeEntries: 0 }
        : storage.longTerm.getHealth ? await storage.longTerm.getHealth(healthFilter)
          : { active: (await listPage(healthFilter)).total,
              missingEmbeddings: (await listPage({ ...healthFilter, missingEmbedding: true })).total }
      const embeddingConfigured = available && await canEmbed(viewerScope, context)
      const canBackfill = context.principal.via === 'session' && Boolean(ports.authorizeEmbedding) &&
        trustDomain === 'owner' && Boolean(storage.longTerm.addEntryEmbedding) && embeddingConfigured
      if (generation !== await storage.longTerm.getDeletionGeneration?.(agentId)) throw new AgentConsoleError('conflict')
      context.ensureCurrent()
      return { kind: 'json', value: { memories: entries.map(publicDto), total, offset, limit,
        health: { ...health, softQuota, canBackfill },
        embeddingConfigured, embeddingModel: embeddingConfigured ? embeddingPort?.model ?? null : null } }
    },

    async 'jarvis.memories.status'({ params, body }, context) {
      if (!storage.longTerm.setEntryStatus) throw new AgentConsoleError('unavailable')
      const id = memoryId(params.id)
      if (allowsText?.(id) === false) return invalidRequest()
      const input = jsonObject(body, ['status', 'expectedVersion'])
      const status = choice(input.status, ['active', 'archived'])
      const expectedVersion = input.expectedVersion
      if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) return invalidRequest()
      const generation = await storage.longTerm.getDeletionGeneration?.(agentId)
      const entry = await editableMemory(id)
      if (status === 'active' && entry.status !== 'archived' || status === 'archived' && entry.status !== 'active') {
        throw new AgentConsoleError('conflict')
      }
      await checkCurrent(context)
      const saved = await storage.longTerm.setEntryStatus(id, { scope: entry.scope, expectedVersion, status, now: now(),
        ...(generation === undefined ? {} : { expectedDeletionGeneration: generation }),
      }).catch(handleMemoryConflict)
      if (!saved) throw new AgentConsoleError('conflict')
      return { kind: 'json', value: { ok: true, memory: publicDto(saved) } }
    },

    async 'jarvis.memories.backfill'({ body }, context) {
      const { sessionId, confirmed, limit: requested } = jsonObject(body, ['sessionId', 'confirmed', 'limit'])
      if (confirmed !== true || (requested !== undefined &&
        (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested < 1 || requested > backfillLimit))) return invalidRequest()
      if (context.principal.via !== 'session') throw new AgentConsoleError('forbidden')
      const scope = sessionId === undefined ? ownerScope('web:default') : await webSession(sessionId, context)
      const { addEntryEmbedding, getDeletionGeneration } = storage.longTerm
      if (!addEntryEmbedding || !getDeletionGeneration || !embeddingPort?.configured) throw new AgentConsoleError('unavailable')
      await checkCurrent(context)
      if (!ports.authorizeEmbedding || !await canEmbed(scope, context)) throw new AgentConsoleError('forbidden')
      const generation = await getDeletionGeneration.call(storage.longTerm, agentId)
      const entries = await storage.longTerm.listEntries({ viewerScope: scope, exactScopeOnly: sessionId !== undefined,
        ...(sessionId === undefined && ports.scopedOwner ? { ownerWide: true } : {}), entryTrustDomain: 'owner',
        missingEmbedding: true, now: now(), limit: requested ?? backfillLimit })
      async function verifyGeneration() {
        if (await getDeletionGeneration!.call(storage.longTerm, agentId) !== generation) throw new AgentConsoleError('conflict')
      }
      let embedded = 0
      for (const entry of entries) {
        if (!visibleScope(entry.scope) || allowsText?.(entry.content) === false) continue
        await checkCurrent(context)
        const current = await storage.longTerm.getEntry(entry.id)
        const rules = await storage.longTerm.getRedactions(agentId)
        await verifyGeneration()
        if (!current || current.scopeKey !== entry.scopeKey || current.version !== entry.version ||
          current.status !== 'active' || current.embedding?.length || (current.expiresAt !== null && current.expiresAt <= now()) ||
          isEntryRedactedByRules(current, rules)) continue
        if (!await canEmbed(entry.scope, context)) throw new AgentConsoleError('forbidden')
        await verifyGeneration()
        const result = await embed(entry.content, entry.scope, context, true)
        await checkCurrent(context)
        await verifyGeneration()
        if (!result) continue
        if (!await canEmbed(entry.scope, context)) throw new AgentConsoleError('forbidden')
        const saved = await addEntryEmbedding.call(storage.longTerm, entry.id, {
          agentId, expectedVersion: entry.version, expectedDeletionGeneration: generation, now: now(),
          embedding: result.vector, embeddingModel: result.model,
        }).catch(handleMemoryConflict)
        if (saved) embedded++
      }
      return { kind: 'json', value: { ok: true, attempted: entries.length, embedded } }
    },

    async 'jarvis.memories.write'({ params, body }, context) {
      const id = memoryId(params.id)
      if (allowsText?.(id) === false) return invalidRequest()
      const generation = await storage.longTerm.getDeletionGeneration?.(agentId)
      const original = await editableMemory(id)
      const { content, tags, importance, kind } = readMemoryEdit(body)
      if (allowsText?.(content) === false || tags?.some(tag => allowsText?.(tag) === false)) return invalidRequest()
      if (original.status !== 'active') throw new AgentConsoleError('conflict')
      await checkCurrent(context)
      const embedded = await embed(content, original.scope, context)
      const saved = await mutateMemory(async () => {
        const existing = await editableMemory(id)
        if (original.version !== existing.version || original.scopeKey !== existing.scopeKey) throw new AgentConsoleError('conflict')
        const embedding = embedded?.vector ?? (content === existing.content ? existing.embedding : null)
        const embeddingModel = embedded?.model ?? (content === existing.content ? existing.embeddingModel : null)
        if (existing.expiresAt !== null && existing.expiresAt <= now()) throw new AgentConsoleError('conflict')
        await checkCurrent(context)
        return storage.longTerm.upsertEntry({ id, expectedVersion: existing.version, scope: existing.scope, content, kind: kind ?? existing.kind,
          ...(generation === undefined ? {} : { expectedDeletionGeneration: generation }),
          epistemic: 'confirmed', portable: existing.portable, confidence: existing.confidence, provenance: existing.provenance,
          importance: importance ?? existing.importance, tags: tags ?? existing.tags, now: now(),
          ...(existing.subjectId === null ? {} : { subjectId: existing.subjectId }),
          ...(existing.expiresAt === null ? {} : { expiresAt: existing.expiresAt }),
          ...(embedding === null ? {} : { embedding }),
          ...(embeddingModel === null ? {} : { embeddingModel }),
        }).catch(handleMemoryConflict)
      })
      return { kind: 'json', value: { ok: true, memory: publicDto(saved) } }
    },

    async 'jarvis.memories.delete'({ params }, context) {
      const id = memoryId(params.id)
      if (allowsText?.(id) === false) return invalidRequest()
      const scope = await mutateMemory(async () => {
        const existing = await editableMemory(id)
        await checkCurrent(context)
        const redacted = await storage.longTerm.redactEntry?.(id, { agentId, now: now(), expectedVersion: existing.version })
        if (!redacted) throw new AgentConsoleError('not_found')
        return memoryScope(existing)
      })
      return { kind: 'json', value: { ok: true, id, scope } }
    },

    async 'jarvis.memories.consolidate'({ body }, context) {
      if (!consolidator) throw new AgentConsoleError('unavailable')
      const { sessionId, force: forceValue } = jsonObject(body ?? {}, ['sessionId', 'force'])
      const scope = sessionId === undefined ? undefined : await webSession(sessionId, context)
      const force = optionalBoolean(forceValue, true)
      const runOptions = { now: now(), signal: context.signal }
      await checkCurrent(context)
      const results = scope === undefined
        ? await consolidator.consolidateIdleSessions(runOptions)
        : [await consolidator.consolidateScope(scope, { ...runOptions, force })]
      const response = { ok: true, results: results.map(result => ({ ...result })) } satisfies JarvisMemoryConsolidationResponse
      return { kind: 'json', value: response as unknown as AgentConsoleJson }
    },
  }
  return handlers
}
