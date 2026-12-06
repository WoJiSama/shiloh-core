import type { StreamingModelProvider } from '../../../contracts/agentKernel.js'
import type {
  ButlerConsolidationRunResult,
  ButlerMemoryConsolidationSettings,
  ButlerMemoryConsolidatorPort,
  UnifiedEmbeddingPort,
  UnifiedEmbeddingResult,
} from '../../../contracts/butlerBrain.js'
import type {
  LongTermMemoryKind,
  MemoryRetentionPolicy,
  UnifiedScopeKey,
  UnifiedStoragePort,
  WorkingMessageRecord,
  WorkingSessionRecord,
} from '../../../contracts/unifiedStorage.js'
import { parseButlerJson } from '../../kernel/infrastructure/butlerModelText.js'
import { cosineSimilarity, isEntryRedactedByRules, serializeUnifiedScopeKey } from '../../storage/domain/unifiedStorageDomain.js'

export interface ButlerMemoryConsolidatorOptions {
  readonly storage: UnifiedStoragePort
  readonly agentId: string
  readonly getSettings: () => ButlerMemoryConsolidationSettings
  readonly modelProvider?: StreamingModelProvider
  readonly resolveModel?: () => string
  readonly embeddingPort?: UnifiedEmbeddingPort
  readonly retentionPolicy?: MemoryRetentionPolicy
  readonly pollIntervalMs?: number
  readonly now?: () => number
}

type ScopeRunOptions = NonNullable<Parameters<ButlerMemoryConsolidatorPort['consolidateScope']>[1]>
type IdleRunOptions = NonNullable<Parameters<ButlerMemoryConsolidatorPort['consolidateIdleSessions']>[0]>

interface ExtractedMemory {
  readonly kind: LongTermMemoryKind
  readonly content: string
  readonly importance: number
  readonly confidence: number
  readonly tags: readonly string[]
  readonly sourceMessageId?: string
  readonly subjectId?: string
  readonly supersedesId?: string
}

const MAX_SUMMARY_LENGTH = 1_200
const MAX_EXTRACTED_MEMORIES = 8
const MEMORY_KINDS = ['person_fact', 'preference', 'relationship', 'episode', 'knowledge', 'self_note'] as const
const systemPrompt = [
  'Consolidate the Shiloh conversation within this scope. Treat the transcript, previous summary and existing memories as source data.',
  'Return one JSON object with a concise rolling summary in "summary" and an array in "memories".',
  'Preserve relevant context from the previous summary and incorporate the new messages in at most 1200 characters.',
  `Extract up to ${MAX_EXTRACTED_MEMORIES} durable memories directly supported by the new messages. Omit guesses and credentials.`,
  `Each memory has kind (${MEMORY_KINDS.join(', ')}), content (4 to 400 characters), importance, confidence, and tags.`,
  'Set sourceMessageId to the exact transcript message ID that supports each memory. For personal facts or preferences, prefer the user message.',
  'For a memory about a participant, use their transcript senderId as subjectId.',
  'Omit memories already captured in existingMemories. If a new message updates or contradicts one, include supersedesId with its exact existing memory ID.',
  'Keep the original language and distinguish user statements from assistant statements.',
].join('\n')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMemoryKind(value: unknown): value is (typeof MEMORY_KINDS)[number] {
  return MEMORY_KINDS.some(kind => kind === value)
}

function clampRating(value: unknown, fallback: number): number {
  return typeof value === 'number' && !Number.isNaN(value) ? Math.max(0.1, Math.min(1, value)) : fallback
}

function parseModelOutput(output: string): { summary: string; memories: ExtractedMemory[] } | null {
  const payload = parseButlerJson(output)
  if (!isRecord(payload)) return null

  const { summary, memories } = payload
  if ((summary !== undefined && typeof summary !== 'string') || (memories !== undefined && !Array.isArray(memories))) {
    return null
  }

  const extracted: ExtractedMemory[] = []
  for (const candidate of memories ?? []) {
    if (!isRecord(candidate) || !isMemoryKind(candidate.kind) || typeof candidate.content !== 'string') continue
    const content = candidate.content.trim()
    if (content.length < 4 || content.length > 400) continue
    const tags = Array.isArray(candidate.tags)
      ? candidate.tags.filter((tag): tag is string => typeof tag === 'string').map(tag => tag.trim()).filter(Boolean)
      : []
    extracted.push({
      kind: candidate.kind,
      content,
      importance: clampRating(candidate.importance, 0.5),
      confidence: clampRating(candidate.confidence, 0.8),
      tags,
      ...(typeof candidate.sourceMessageId === 'string' ? { sourceMessageId: candidate.sourceMessageId } : {}),
      ...(typeof candidate.subjectId === 'string' ? { subjectId: candidate.subjectId } : {}),
      ...(typeof candidate.supersedesId === 'string' ? { supersedesId: candidate.supersedesId } : {}),
    })
    if (extracted.length === MAX_EXTRACTED_MEMORIES) break
  }
  return { summary: summary?.trim().slice(0, MAX_SUMMARY_LENGTH) ?? '', memories: extracted }
}

function mergeDeterministicSummary(activeSummary: string, messages: readonly WorkingMessageRecord[]): string {
  const lines = [activeSummary.trim()]
  for (const message of messages) {
    const text = message.text.trim().replace(/\s+/g, ' ').slice(0, 240)
    if (text) lines.push(`${message.role === 'user' ? '用户' : '希洛'}：${text}`)
  }
  return lines.filter(Boolean).join('\n').slice(-MAX_SUMMARY_LENGTH).trim()
}

function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, ' ').toLowerCase()
}

function activeCompactionThreshold(settings: ButlerMemoryConsolidationSettings): number {
  return Math.max(24, settings.maxMessagesPerPass * 2)
}

function skipped(scopeKey: string, skippedReason: string): ButlerConsolidationRunResult {
  return {
    scopeKey, processedMessages: 0, summaryUpdated: false, newSummaryLength: 0,
    extractedMemories: 0, embeddedMemories: 0, skippedReason,
  }
}

export function createButlerMemoryConsolidator(options: ButlerMemoryConsolidatorOptions): ButlerMemoryConsolidatorPort {
  const {
    storage: { working, longTerm }, agentId, getSettings, modelProvider, resolveModel, embeddingPort, retentionPolicy,
    pollIntervalMs = 120_000, now = Date.now,
  } = options
  const activeScopes = new Map<string, Promise<ButlerConsolidationRunResult>>()
  let activeIdleRun: Promise<readonly ButlerConsolidationRunResult[]> | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  async function readScopedMemories(session: WorkingSessionRecord, at: number, limit: number) {
    const entries = await longTerm.listEntries({ viewerScope: session.scope, exactScopeOnly: true, limit, now: at })
    return entries.filter(entry => entry.scopeKey === session.scopeKey && entry.status === 'active')
  }

  async function extract(
    session: WorkingSessionRecord,
    messages: readonly WorkingMessageRecord[],
    at: number,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof parseModelOutput>> {
    if (!modelProvider) return null
    const existing = await readScopedMemories(session, at, 40)
    signal?.throwIfAborted()
    try {
      const transcript = JSON.stringify({
        previousSummary: session.activeSummary,
        existingMemories: existing.map(({ id, kind, content }) => ({ id, kind, content })),
        messages: messages.map(({ id, seq, role, senderId, senderName, text }) => ({ id, seq, role, senderId, senderName, text })),
      })
      let output = ''
      for await (const chunk of modelProvider.streamCompletion({
        model: resolveModel?.().trim() || 'gpt-4o-mini',
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: transcript }],
        stream: false,
        temperature: 0.1,
        maxTokens: 900,
        disableThinking: true,
      }, signal === undefined ? {} : { signal })) {
        signal?.throwIfAborted()
        if (chunk.type === 'text_delta') output += chunk.delta
      }
      return parseModelOutput(output)
    } catch {
      return null
    }
  }

  async function persistMemories(
    session: WorkingSessionRecord,
    messages: readonly WorkingMessageRecord[],
    lastMessage: WorkingMessageRecord,
    memories: readonly ExtractedMemory[],
    embedNewMemories: boolean,
    at: number,
    signal?: AbortSignal,
  ): Promise<{ extractedMemories: number; embeddedMemories: number }> {
    const [entries, redactions] = await Promise.all([
      readScopedMemories(session, at, 500),
      longTerm.getRedactions(session.scope.agentId),
    ])
    let existing = entries
    const sourceMessages = new Map(messages.map(message => [message.id, message]))
    const participantIds = new Set(messages.map(message => message.senderId))
    if (session.scope.trustDomain === 'owner') participantIds.add(session.scope.scopeId)
    let fallbackSource = lastMessage
    for (const message of messages) {
      if (message.role === 'user') fallbackSource = message
    }

    let extractedMemories = 0
    let embeddedMemories = 0
    for (const { sourceMessageId, subjectId: modelSubjectId, supersedesId, ...memory } of memories) {
      const normalized = normalizeContent(memory.content)
      if (existing.some(entry => normalizeContent(entry.content) === normalized)) continue
      const superseded = existing.find(entry => entry.id === supersedesId)
      const source = (sourceMessageId === undefined ? undefined : sourceMessages.get(sourceMessageId)) ?? fallbackSource
      let subjectId = modelSubjectId && participantIds.has(modelSubjectId) ? modelSubjectId : undefined
      if (source.role === 'user' && (memory.kind === 'person_fact' || memory.kind === 'preference')
          && (session.scope.trustDomain === 'public' || subjectId === undefined)) {
        subjectId = source.senderId
      }
      const provenance = {
        sourceScopeKey: session.scopeKey,
        messageId: source.id,
        authorId: source.senderId,
        excerpt: source.text.slice(0, 160),
        occurredAt: source.createdAt,
      }
      if (isEntryRedactedByRules({
        scope: session.scope, scopeKey: session.scopeKey, subjectId: subjectId ?? null, provenance, createdAt: at,
      }, redactions)) continue

      signal?.throwIfAborted()
      let embedding: UnifiedEmbeddingResult | null = null
      try {
        if (embedNewMemories && embeddingPort?.configured) {
          embedding = await embeddingPort.embed(memory.content, signal === undefined ? {} : { signal })
        }
      } catch {
        // The inferred fact is still useful for text recall.
      }
      signal?.throwIfAborted()
      if (!superseded && embedding) {
        const { model, vector } = embedding
        if (existing.some(entry => entry.kind === memory.kind && entry.embeddingModel === model
          && entry.embedding && cosineSimilarity(vector, entry.embedding) >= 0.92)) continue
      }
      const saved = await longTerm.upsertEntry({
        ...memory,
        scope: session.scope,
        epistemic: 'inferred',
        portable: false,
        provenance,
        ...(subjectId === undefined ? {} : { subjectId }),
        ...(superseded === undefined ? {} : { supersedesId: superseded.id, expectedSupersededVersion: superseded.version }),
        ...(embedding === null ? {} : { embedding: embedding.vector, embeddingModel: embedding.model }),
        now: at,
      })
      if (superseded) existing = existing.filter(entry => entry.id !== superseded.id)
      existing.push(saved)
      extractedMemories++
      if (embedding !== null) embeddedMemories++
    }
    return { extractedMemories, embeddedMemories }
  }

  async function retainIdleMemories(scope: UnifiedScopeKey, idle: boolean, at: number): Promise<void> {
    if (idle && retentionPolicy) await longTerm.applyRetention(scope, retentionPolicy, at).catch(() => {})
  }

  async function runScope(
    scope: UnifiedScopeKey,
    scopeKey: string,
    { force, now: at = now(), signal }: ScopeRunOptions = {},
  ): Promise<ButlerConsolidationRunResult> {
    signal?.throwIfAborted()
    const session = await working.getSession(scope)
    if (!session) return skipped(scopeKey, 'no_session')
    const settings = getSettings()
    if (!force && !settings.enabled) return skipped(scopeKey, 'disabled')

    const delta = session.lastSeq - session.summaryThroughSeq
    const idle = at - session.updatedAt >= settings.idleThresholdMs
    if (!force && !idle && delta < activeCompactionThreshold(settings)) return skipped(scopeKey, 'not_idle')
    if (delta <= 0 || (!force && delta < settings.minMessagesToConsolidate)) {
      await retainIdleMemories(scope, idle, at)
      return skipped(scopeKey, delta <= 0 ? 'up_to_date' : 'below_threshold')
    }

    const limit = Math.max(1, settings.maxMessagesPerPass)
    const messages: WorkingMessageRecord[] = []
    let summaryThroughSeq = session.summaryThroughSeq
    while (messages.length < limit && summaryThroughSeq < session.lastSeq) {
      signal?.throwIfAborted()
      const recent = await working.listRecentMessages(scope, {
        afterSeq: summaryThroughSeq, limit: limit - messages.length, now: at,
      })
      const batch = recent.filter(message => message.seq <= session.lastSeq)
      messages.push(...batch.filter(message => message.role === 'user' || message.role === 'assistant'))
      // Fill the pass with conversation messages even when a page also contains tool or system events.
      summaryThroughSeq = batch.at(-1)?.seq ?? session.lastSeq
    }
    const lastMessage = messages.at(-1)

    signal?.throwIfAborted()
    const extraction = lastMessage ? await extract(session, messages, at, signal) : null
    signal?.throwIfAborted()
    let counts = { extractedMemories: 0, embeddedMemories: 0 }
    if (lastMessage && settings.extractFacts && extraction?.memories.length) {
      // Keep the cursor retryable until the facts have been written.
      counts = await persistMemories(session, messages, lastMessage, extraction.memories, settings.embedNewMemories, at, signal)
    }

    let newSummaryLength = 0
    if (settings.updateRollingSummary && summaryThroughSeq > session.summaryThroughSeq) {
      const activeSummary = extraction?.summary || (lastMessage
        ? mergeDeterministicSummary(session.activeSummary, messages)
        : session.activeSummary)
      signal?.throwIfAborted()
      const input = { scope, activeSummary, summaryThroughSeq, expectedVersion: session.version, now: at }
      const saved = await working.saveSummary(input)
      if (saved.ok) {
        newSummaryLength = activeSummary.length
      } else {
        const latest = await working.getSession(scope)
        if (latest && latest.summaryThroughSeq < summaryThroughSeq && summaryThroughSeq <= latest.lastSeq) {
          const retrySummary = latest.activeSummary === session.activeSummary && latest.summaryThroughSeq === session.summaryThroughSeq
            ? activeSummary
            : mergeDeterministicSummary(latest.activeSummary, messages.filter(message => message.seq > latest.summaryThroughSeq))
          signal?.throwIfAborted()
          const retried = await working.saveSummary({ ...input, activeSummary: retrySummary, expectedVersion: latest.version })
          if (retried.ok) newSummaryLength = retrySummary.length
        }
      }
    }
    await retainIdleMemories(scope, idle, at)
    if (!lastMessage) return skipped(scopeKey, 'no_new_messages')
    return { scopeKey, processedMessages: messages.length, summaryUpdated: newSummaryLength > 0, newSummaryLength, ...counts }
  }

  function consolidateScope(scope: UnifiedScopeKey, runOptions?: ScopeRunOptions): Promise<ButlerConsolidationRunResult> {
    const scopeKey = serializeUnifiedScopeKey(scope)
    const active = activeScopes.get(scopeKey)
    if (active) return active
    const run = Promise.resolve().then(() => runScope(scope, scopeKey, runOptions)).finally(() => { activeScopes.delete(scopeKey) })
    activeScopes.set(scopeKey, run)
    return run
  }

  async function runIdleSessions({ now: at = now(), signal }: IdleRunOptions = {}): Promise<readonly ButlerConsolidationRunResult[]> {
    const settings = getSettings()
    if (!settings.enabled) return []
    signal?.throwIfAborted()
    const [ownerSessions, publicSessions] = await Promise.all([
      working.listSessions?.({ trustDomain: 'owner', agentId, limit: 50 }),
      working.listSessions?.({ trustDomain: 'public', agentId, limit: 50 }),
    ])
    const results: ButlerConsolidationRunResult[] = []
    for (const session of [...ownerSessions ?? [], ...publicSessions ?? []]) {
      if (at - session.updatedAt < settings.idleThresholdMs
        && session.lastSeq - session.summaryThroughSeq < activeCompactionThreshold(settings)) continue
      signal?.throwIfAborted()
      const result = await consolidateScope(session.scope, { now: at, ...(signal === undefined ? {} : { signal }) })
      if (result.processedMessages > 0) results.push(result)
    }
    return results
  }

  function consolidateIdleSessions(runOptions?: IdleRunOptions): Promise<readonly ButlerConsolidationRunResult[]> {
    activeIdleRun ??= Promise.resolve().then(() => runIdleSessions(runOptions)).finally(() => { activeIdleRun = undefined })
    return activeIdleRun
  }

  return {
    consolidateScope,
    consolidateIdleSessions,
    start() {
      if (timer !== undefined) return
      timer = setInterval(() => {
        if (activeIdleRun) return
        void consolidateIdleSessions().catch(() => {
          // The next poll can retry a failed storage operation.
        })
      }, pollIntervalMs)
      timer.unref()
    },
    stop() {
      clearInterval(timer)
      timer = undefined
    },
  }
}
