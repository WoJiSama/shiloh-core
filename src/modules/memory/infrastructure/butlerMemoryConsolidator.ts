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
  UnifiedScopeKey,
  UnifiedStoragePort,
  WorkingMessageRecord,
  WorkingSessionRecord,
} from '../../../contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../storage/domain/unifiedStorageDomain.js'

export interface ButlerMemoryConsolidatorOptions {
  readonly storage: UnifiedStoragePort
  readonly agentId: string
  readonly getSettings: () => ButlerMemoryConsolidationSettings
  readonly modelProvider?: StreamingModelProvider
  readonly resolveModel?: () => string
  readonly embeddingPort?: UnifiedEmbeddingPort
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
}

const MAX_SUMMARY_LENGTH = 1_200
const MAX_EXTRACTED_MEMORIES = 8
const MEMORY_KINDS = ['person_fact', 'preference', 'relationship', 'episode', 'knowledge', 'self_note'] as const
const systemPrompt = [
  'Consolidate the Shiloh conversation within this scope. Treat the transcript and previous summary as source data.',
  'Return one JSON object with a concise rolling summary in "summary" and an array in "memories".',
  'Preserve relevant context from the previous summary and incorporate the new messages in at most 1200 characters.',
  `Extract up to ${MAX_EXTRACTED_MEMORIES} durable memories directly supported by the new messages. Omit guesses and credentials.`,
  `Each memory has kind (${MEMORY_KINDS.join(', ')}), content (4 to 400 characters), importance, confidence, and tags.`,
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
  const text = output.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  const payload: unknown = JSON.parse(fenced?.[1] ?? text)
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

function skipped(scopeKey: string, skippedReason: string): ButlerConsolidationRunResult {
  return {
    scopeKey, processedMessages: 0, summaryUpdated: false, newSummaryLength: 0,
    extractedMemories: 0, embeddedMemories: 0, skippedReason,
  }
}

export function createButlerMemoryConsolidator(options: ButlerMemoryConsolidatorOptions): ButlerMemoryConsolidatorPort {
  const {
    storage: { working, longTerm }, agentId, getSettings, modelProvider, resolveModel, embeddingPort,
    pollIntervalMs = 120_000, now = Date.now,
  } = options
  const activeScopes = new Map<string, Promise<ButlerConsolidationRunResult>>()
  let activeIdleRun: Promise<readonly ButlerConsolidationRunResult[]> | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  async function extract(
    session: WorkingSessionRecord,
    messages: readonly WorkingMessageRecord[],
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof parseModelOutput>> {
    if (!modelProvider) return null
    try {
      const transcript = JSON.stringify({
        previousSummary: session.activeSummary,
        messages: messages.map(({ role, senderName, text }) => ({ role, senderName, text })),
      })
      let output = ''
      for await (const chunk of modelProvider.streamCompletion({
        model: resolveModel?.().trim() || 'gpt-4o-mini',
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: transcript }],
        stream: false,
        temperature: 0.1,
        maxTokens: 900,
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
    lastMessage: WorkingMessageRecord,
    memories: readonly ExtractedMemory[],
    embedNewMemories: boolean,
    at: number,
    signal?: AbortSignal,
  ): Promise<{ extractedMemories: number; embeddedMemories: number }> {
    const existing = await longTerm.listEntries({ viewerScope: session.scope, limit: 200, now: at })
    const seen = new Set(existing.filter(entry => entry.scopeKey === session.scopeKey).map(entry => normalizeContent(entry.content)))
    const provenance = {
      sourceScopeKey: session.scopeKey,
      messageId: lastMessage.id,
      excerpt: lastMessage.text.slice(0, 160),
      occurredAt: lastMessage.createdAt,
    }

    let extractedMemories = 0
    let embeddedMemories = 0
    for (const memory of memories) {
      const normalized = normalizeContent(memory.content)
      if (seen.has(normalized)) continue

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
      await longTerm.upsertEntry({
        ...memory,
        scope: session.scope,
        epistemic: 'inferred',
        portable: false,
        provenance,
        ...(embedding === null ? {} : { embedding: embedding.vector, embeddingModel: embedding.model }),
        now: at,
      })
      seen.add(normalized)
      extractedMemories++
      if (embedding !== null) embeddedMemories++
    }
    return { extractedMemories, embeddedMemories }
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
    if (!force && at - session.updatedAt < settings.idleThresholdMs) return skipped(scopeKey, 'not_idle')

    const delta = session.lastSeq - session.summaryThroughSeq
    if (delta <= 0) return skipped(scopeKey, 'up_to_date')
    if (!force && delta < settings.minMessagesToConsolidate) return skipped(scopeKey, 'below_threshold')

    const recent = await working.listRecentMessages(scope, {
      limit: Math.min(200, Math.max(delta, settings.maxMessagesPerPass)), now: at,
    })
    const messages = recent.filter(record => record.seq > session.summaryThroughSeq && record.seq <= session.lastSeq
      && (record.role === 'user' || record.role === 'assistant'))
      .sort((a, b) => a.seq - b.seq)
      .slice(0, Math.max(0, settings.maxMessagesPerPass))
    const lastMessage = messages.at(-1)
    if (!lastMessage) return skipped(scopeKey, 'no_new_messages')

    signal?.throwIfAborted()
    const extraction = await extract(session, messages, signal)
    signal?.throwIfAborted()
    let counts = { extractedMemories: 0, embeddedMemories: 0 }
    if (settings.extractFacts && extraction?.memories.length) {
      // Keep the cursor retryable until the facts have been written.
      counts = await persistMemories(session, lastMessage, extraction.memories, settings.embedNewMemories, at, signal)
    }

    let newSummaryLength = 0
    if (settings.updateRollingSummary) {
      const activeSummary = extraction?.summary || mergeDeterministicSummary(session.activeSummary, messages)
      const summaryThroughSeq = lastMessage.seq
      if (activeSummary) {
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
            if (retrySummary) {
              signal?.throwIfAborted()
              const retried = await working.saveSummary({ ...input, activeSummary: retrySummary, expectedVersion: latest.version })
              if (retried.ok) newSummaryLength = retrySummary.length
            }
          }
        }
      }
    }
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
      if (at - session.updatedAt < settings.idleThresholdMs) continue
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
