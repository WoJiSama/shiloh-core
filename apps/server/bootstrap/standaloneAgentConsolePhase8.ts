import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleContext, AgentConsoleJson, AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type {
  ButlerBriefingKind,
  ButlerBriefingServicePort,
  ButlerMemoryConsolidatorPort,
  JarvisMemoryConsolidationResponse,
  JarvisMemoryDto,
  JarvisMemoryScopeDto,
  McpKernelBridgePort,
  UnifiedEmbeddingPort,
} from '../../../packages/plugin-sdk/contracts/butlerBrain.js'
import { WEB_SESSION_ID_PATTERN } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type { LongTermMemoryEntry, LongTermMemoryKind, UnifiedScopeKey, UnifiedStoragePort } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { protectKernelText } from '../../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { assertValidUnifiedScopeKey } from '../../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

export interface StandalonePhase8ConsolePorts {
  readonly agentId: string
  readonly ownerUserId: string
  readonly scopedOwner?: boolean
  readonly storage: UnifiedStoragePort
  readonly embeddingPort?: UnifiedEmbeddingPort
  readonly consolidator?: ButlerMemoryConsolidatorPort
  readonly briefingService?: ButlerBriefingServicePort
  readonly mcpBridge?: McpKernelBridgePort
  readonly allowsText?: (text: string) => boolean
  readonly sanitizeText?: (text: string) => string
  readonly now?: () => number
}

const memoryKinds = [
  'person_fact', 'preference', 'relationship', 'episode', 'knowledge', 'self_note', 'cognition_node', 'semantic_chunk',
] as const satisfies readonly LongTermMemoryKind[]
const briefingKinds = ['morning', 'evening', 'manual'] as const satisfies readonly ButlerBriefingKind[]
const serverNamePattern = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/u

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
  if (!value?.trim()) return invalidRequest()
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

export function createStandalonePhase8ConsoleServices(ports: StandalonePhase8ConsolePorts): readonly AgentConsoleService[] {
  const { agentId, storage, embeddingPort, consolidator, briefingService, mcpBridge, allowsText } = ports
  const now = ports.now ?? Date.now
  const screenText = (value: string): string => protectKernelText(value, allowsText)
  const owner = ports.scopedOwner ? { ownerUserId: ports.ownerUserId } : {}
  const ownerScope = (scopeId: string): UnifiedScopeKey => ({ trustDomain: 'owner', agentId, ...owner, scopeKind: 'owner', scopeId })
  let pendingMemoryMutation = Promise.resolve()

  async function editableMemory(id: string) {
    const existing = await storage.longTerm.getEntry(id)
    if (!existing || existing.scope.agentId !== agentId ||
        (existing.scope.trustDomain === 'owner' && existing.scope.ownerUserId !== owner.ownerUserId) ||
        existing.status === 'redacted') throw new AgentConsoleError('not_found')
    return existing
  }

  function embed(text: string, context: AgentConsoleContext) {
    if (!embeddingPort?.configured) return Promise.resolve(null)
    context.ensureCurrent()
    return embeddingPort.embed(text, { signal: context.signal }).catch(() => null)
  }

  function mutateMemory<T>(mutation: () => Promise<T>): Promise<T> {
    const result = pendingMemoryMutation.then(mutation)
    pendingMemoryMutation = result.then(() => undefined, () => undefined)
    return result
  }

  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.memories.read'({ query }, context) {
      const q = query.q?.trim()
      const trustDomain = choice(query.trustDomain ?? 'owner', ['owner', 'public'])
      const scopeId = query.scopeId?.trim()
      const selectedScope: UnifiedScopeKey = trustDomain === 'public' && scopeId
        ? { trustDomain, agentId, scopeKind: 'group', scopeId }
        : ownerScope(scopeId || 'web:default')
      let viewerScope: UnifiedScopeKey
      try { viewerScope = assertValidUnifiedScopeKey(selectedScope) } catch { return invalidRequest() }
      const kind = query.kind === undefined ? undefined : choice(query.kind, memoryKinds)
      const limit = pageLimit(query.limit)
      const filter = { viewerScope, now: now(), limit,
        ...(kind === undefined ? {} : { kinds: [kind] }),
        ...(scopeId ? { exactScopeOnly: true } : {}),
        ...(query.trustDomain === undefined ? {} : { entryTrustDomain: trustDomain }),
        ...(trustDomain === 'public' ? { entryScopeKind: 'group' as const } : {}),
      }
      let entries: LongTermMemoryEntry[]
      if (q) {
        const embedded = await embed(q, context)
        context.ensureCurrent()
        const hits = await storage.longTerm.hybridSearch({ ...filter, queryText: q,
          ...(embedded ? { queryEmbedding: embedded.vector, embeddingModel: embedded.model } : {}) })
        entries = hits.map(({ entry }) => entry)
      } else {
        entries = await storage.longTerm.listEntries(filter)
      }
      const memories = entries.map(entry => toMemoryDto(entry, screenText))
      return { kind: 'json', value: { memories, total: memories.length, embeddingConfigured: Boolean(embeddingPort?.configured),
        embeddingModel: embeddingPort?.model ?? null } }
    },

    async 'jarvis.memories.write'({ params, body }, context) {
      const id = memoryId(params.id)
      const generation = await storage.longTerm.getDeletionGeneration?.(agentId)
      const original = await editableMemory(id)
      const { content, tags, importance, kind } = readMemoryEdit(body)
      if (allowsText?.(content) === false || tags?.some(tag => allowsText?.(tag) === false)) return invalidRequest()
      const embedded = await embed(content, context)
      const saved = await mutateMemory(async () => {
        const existing = await editableMemory(id)
        if (original.version !== existing.version || original.scopeKey !== existing.scopeKey) throw new AgentConsoleError('conflict')
        const embedding = embedded?.vector ?? (content === existing.content ? existing.embedding : null)
        const embeddingModel = embedded?.model ?? (content === existing.content ? existing.embeddingModel : null)
        context.ensureCurrent()
        return storage.longTerm.upsertEntry({ id, scope: existing.scope, content, kind: kind ?? existing.kind,
          ...(generation === undefined ? {} : { expectedDeletionGeneration: generation }),
          epistemic: 'confirmed', portable: existing.portable, confidence: existing.confidence, provenance: existing.provenance,
          importance: importance ?? existing.importance, tags: tags ?? existing.tags, now: now(),
          ...(existing.subjectId === null ? {} : { subjectId: existing.subjectId }),
          ...(existing.expiresAt === null ? {} : { expiresAt: existing.expiresAt }),
          ...(embedding === null ? {} : { embedding }),
          ...(embeddingModel === null ? {} : { embeddingModel }),
        })
      })
      return { kind: 'json', value: { ok: true, memory: toMemoryDto(saved, screenText) } }
    },

    async 'jarvis.memories.delete'({ params }, context) {
      const id = memoryId(params.id)
      const scope = await mutateMemory(async () => {
        const existing = await editableMemory(id)
        context.ensureCurrent()
        const redacted = await storage.longTerm.redactEntry?.(id, { agentId, now: now() })
        if (!redacted) throw new AgentConsoleError('not_found')
        return memoryScope(existing)
      })
      return { kind: 'json', value: { ok: true, id, scope } }
    },

    async 'jarvis.memories.consolidate'({ body }, context) {
      if (!consolidator) throw new AgentConsoleError('unavailable')
      const { sessionId, force: forceValue } = jsonObject(body ?? {}, ['sessionId', 'force'])
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !WEB_SESSION_ID_PATTERN.test(sessionId))) return invalidRequest()
      const force = optionalBoolean(forceValue, true)
      const runOptions = { now: now(), signal: context.signal }
      context.ensureCurrent()
      const results = sessionId === undefined
        ? await consolidator.consolidateIdleSessions(runOptions)
        : [await consolidator.consolidateScope(ownerScope(`web:${sessionId}`), { ...runOptions, force })]
      const response = { ok: true, results: results.map(result => ({ ...result })) } satisfies JarvisMemoryConsolidationResponse
      return { kind: 'json', value: response as unknown as AgentConsoleJson }
    },

    async 'jarvis.mcp.read'() {
      return { kind: 'json', value: { available: Boolean(mcpBridge), servers: mcpBridge?.listServers().map(server => ({ ...server })) ?? [] } }
    },

    async 'jarvis.mcp.probe'({ params }, context) {
      if (!mcpBridge) throw new AgentConsoleError('unavailable')
      const { name } = params
      if (name === undefined || !serverNamePattern.test(name)) return invalidRequest()
      context.ensureCurrent()
      const server = await mcpBridge.probeServer(name, { signal: context.signal })
      if (!server) throw new AgentConsoleError('not_found')
      return { kind: 'json', value: { ok: true, server: { ...server } } }
    },

    async 'jarvis.briefing.run'({ body }, context) {
      if (!briefingService) throw new AgentConsoleError('unavailable')
      const request = jsonObject(body ?? {}, ['kind', 'deliver', 'force'])
      const kind = request.kind === undefined ? 'manual' : choice(request.kind, briefingKinds)
      const deliver = optionalBoolean(request.deliver, false)
      const force = optionalBoolean(request.force, true)
      context.ensureCurrent()
      const report = await briefingService.generateBriefing(kind, { deliver, force, now: now(), signal: context.signal })
      return { kind: 'json', value: { ok: true, report: { ...report, stats: { ...report.stats } } } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle }] : []
  })
}
