import pLimit from 'p-limit'
import { createHash } from 'node:crypto'
import type { StreamingModelProvider } from '../../../../plugin-sdk/contracts/agentKernel.js'
import type {
  ButlerConsolidationRunResult,
  ButlerMemoryConsolidationSettings,
  ButlerMemoryConsolidatorPort,
  UnifiedEmbeddingPort,
  UnifiedEmbeddingResult,
} from '../../../../plugin-sdk/contracts/butlerBrain.js'
import type {
  LongTermMemoryKind,
  MemoryProvenance,
  MemoryRetentionPolicy,
  TrustDomain,
  UnifiedScopeKey,
  UnifiedStoragePort,
  WorkingMessageRecord,
  WorkingSessionRecord,
} from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { parseButlerJson } from '../../../../plugin-sdk/modules/kernel/infrastructure/butlerModelText.js'
import { cosineSimilarity, isEntryRedactedByRules, serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import {
  normalizeLivingMemoryText, repeatedGroupExpressions, statedLifeInterests, statedVibePreferences,
} from '../domain/livingMemoryExtraction.js'

export interface ButlerMemoryConsolidatorOptions {
  readonly storage: UnifiedStoragePort
  readonly agentId: string
  readonly ownerUserId?: string
  readonly scopedOwner?: boolean
  readonly personaLiving?: boolean
  readonly additionalAgentIds?: readonly string[]
  readonly getSettings: () => ButlerMemoryConsolidationSettings
  readonly modelProvider?: StreamingModelProvider
  readonly resolveModel?: () => string
  readonly embeddingPort?: UnifiedEmbeddingPort
  readonly retentionPolicy?: MemoryRetentionPolicy
  readonly allowsText?: (text: string) => boolean
  readonly onVibeSamplesChanged?: () => void | Promise<void>
  readonly pollIntervalMs?: number
  readonly now?: () => number
}

type DeletionFence = { readonly expectedDeletionGeneration?: number }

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

interface ExtractedOpenLoop {
  readonly topic: string
  readonly contextExcerpt?: string
  readonly followUpHours: number
  readonly expiresInDays: number
  readonly sourceMessageId?: string
  readonly subjectId?: string
}

const MAX_SUMMARY_LENGTH = 1_200
const MAX_EXTRACTED_MEMORIES = 8
const MAX_EXTRACTED_OPEN_LOOPS = 3
const DEFAULT_OPEN_LOOP_FOLLOW_UP_HOURS = 18
const DEFAULT_OPEN_LOOP_EXPIRES_DAYS = 7
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const SESSION_PAGE_SIZE = 50
const GROUP_EXPRESSION_HISTORY = 100
const MEMORY_KINDS = ['person_fact', 'preference', 'relationship', 'episode', 'knowledge', 'self_note'] as const
const LIVING_MEMORY_TAGS = new Set(['group_lore', 'group_culture', 'interest', 'life_interest'])
const factInstructions = [
  `In "memories", return an array of up to ${MAX_EXTRACTED_MEMORIES} durable memories directly supported by the new messages. Omit guesses and credentials.`,
  `Each memory has kind (${MEMORY_KINDS.join(', ')}), content (4 to 400 characters), importance, confidence, and tags.`,
  'Keep group_lore, group_culture and life_interest out of "memories".',
  'Set sourceMessageId to the exact transcript message ID that supports each memory. For personal facts or preferences, prefer the user message.',
  'For a memory about a participant, use their transcript senderId as subjectId.',
  'Omit memories already captured in existingMemories for the same person. If a new message updates or contradicts one, include supersedesId with its exact existing memory ID.',
].join('\n')

function systemPrompt(scope: UnifiedScopeKey, updateSummary: boolean, extractFacts: boolean, personaLiving: boolean): string {
  return [
    'Consolidate the Shiloh conversation within this scope. Treat the transcript, previous summary and existing memories as source data.',
    'Return one JSON object.',
    updateSummary && 'In "summary", preserve relevant context from the previous summary and incorporate the new messages in at most 1200 characters.',
    extractFacts && factInstructions,
    extractFacts && personaLiving && `Optionally return "openLoops" (up to ${MAX_EXTRACTED_OPEN_LOOPS} items): upcoming personal events or concerns mentioned by a user that warrant a gentle follow-up later (e.g. exam, dentist, interview, waiting for package, fixing a bug tomorrow). Each item has topic (4-120 chars), optional contextExcerpt (<=160 chars), followUpHours (number 4..168, default ${DEFAULT_OPEN_LOOP_FOLLOW_UP_HOURS}), expiresInDays (number 2..14, default ${DEFAULT_OPEN_LOOP_EXPIRES_DAYS}), sourceMessageId, and subjectId.`,
    extractFacts && personaLiving && scope.trustDomain === 'public' && scope.scopeKind === 'group' &&
      'Optionally return "groupExpressions", up to 5 verbatim strings (4-48 characters each) used by multiple people as shared running jokes or colloquial expressions. Omit greetings, ordinary replies, private facts and identifiers.',
    extractFacts && personaLiving && scope.trustDomain === 'owner' &&
      'Optionally return "lifeInterests" with up to 5 entries {kind, title, sourceMessageId, sourceUrl?, progressLabel?} for concrete interests the owner says they follow or enjoy. Kind must be anime, game, rss, github, steam, book, music or custom. Titles, optional URL and progress must be verbatim from the identified user message. Omit unrelated mentions, assumptions and assistant suggestions.',
    extractFacts && personaLiving && scope.trustDomain === 'owner' &&
      'Optionally return "vibeFeedback" with up to 5 entries {sourceMessageId, evidenceQuote, badExample?, preferredExample} for recurring or future phrasing preferences implied by owner feedback. Quote the feedback verbatim and use short examples. Omit task-specific instructions, private facts and identifiers.',
    'Keep the original language and distinguish user statements from assistant statements.',
  ].filter(Boolean).join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMemoryKind(value: unknown): value is (typeof MEMORY_KINDS)[number] {
  return MEMORY_KINDS.some(kind => kind === value)
}

function clampRating(value: unknown, fallback: number): number {
  return typeof value === 'number' && !Number.isNaN(value) ? Math.max(0.1, Math.min(1, value)) : fallback
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback
}

function parseOpenLoops(raw: unknown): ExtractedOpenLoop[] {
  if (!Array.isArray(raw)) return []
  const loops: ExtractedOpenLoop[] = []
  for (const candidate of raw) {
    if (!isRecord(candidate) || typeof candidate.topic !== 'string') continue
    const topic = candidate.topic.trim()
    if (topic.length < 4 || topic.length > 120) continue
    const rawExcerpt = typeof candidate.contextExcerpt === 'string' ? candidate.contextExcerpt.trim().slice(0, 160) : ''
    const sourceMessageId = typeof candidate.sourceMessageId === 'string' ? candidate.sourceMessageId.trim() : ''
    const subjectId = typeof candidate.subjectId === 'string' ? candidate.subjectId.trim() : ''
    loops.push({
      topic,
      ...(rawExcerpt ? { contextExcerpt: rawExcerpt } : {}),
      followUpHours: clampNumber(candidate.followUpHours, 4, 168, DEFAULT_OPEN_LOOP_FOLLOW_UP_HOURS),
      expiresInDays: clampNumber(candidate.expiresInDays, 2, 14, DEFAULT_OPEN_LOOP_EXPIRES_DAYS),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      ...(subjectId ? { subjectId } : {}),
    })
    if (loops.length === MAX_EXTRACTED_OPEN_LOOPS) break
  }
  return loops
}

function parseModelOutput(output: string, factsOnly: boolean): {
  summary: string
  memories: ExtractedMemory[]
  openLoops: ExtractedOpenLoop[]
  groupExpressions: unknown
  lifeInterests: unknown
  vibeFeedback: unknown
} | null {
  const payload = parseButlerJson(output)
  if (!isRecord(payload)) return null

  const { summary, memories, openLoops } = payload
  if ((summary !== undefined && typeof summary !== 'string') || ((factsOnly || memories !== undefined) && !Array.isArray(memories))) {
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
    if (tags.some(tag => LIVING_MEMORY_TAGS.has(tag.toLowerCase()))) continue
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
  return {
    summary: summary?.trim().slice(0, MAX_SUMMARY_LENGTH) ?? '',
    memories: extracted,
    openLoops: parseOpenLoops(openLoops),
    groupExpressions: payload.groupExpressions,
    lifeInterests: payload.lifeInterests,
    vibeFeedback: payload.vibeFeedback,
  }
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

function memoryId(kind: string, scope: string, key: string): string {
  return `${kind}-${createHash('sha256').update(JSON.stringify([scope, key])).digest('hex')}`
}

function sourceProvenance(source: WorkingMessageRecord): MemoryProvenance {
  return {
    sourceScopeKey: source.scopeKey, messageId: source.id, authorId: source.senderId,
    excerpt: source.text.slice(0, 160), occurredAt: source.createdAt,
  }
}

function activeCompactionThreshold(settings: ButlerMemoryConsolidationSettings): number {
  return Math.max(24, settings.maxMessagesPerPass * 2)
}

function factProgress(session: WorkingSessionRecord) {
  let metadata: Record<string, unknown> = {}
  try {
    const value: unknown = JSON.parse(session.metadataJson)
    if (isRecord(value)) metadata = value
  } catch { /* A legacy session can lack readable metadata. */ }
  const seq = metadata.factsThroughSeq
  const through = typeof seq === 'number' && Number.isSafeInteger(seq) && seq <= session.lastSeq
    ? Math.max(session.summaryThroughSeq, seq)
    : session.summaryThroughSeq
  return { metadata, through }
}

function skipped(scopeKey: string, skippedReason: string): ButlerConsolidationRunResult {
  return {
    scopeKey, processedMessages: 0, summaryUpdated: false, newSummaryLength: 0,
    extractedMemories: 0, embeddedMemories: 0, skippedReason,
  }
}

export function createButlerMemoryConsolidator(options: ButlerMemoryConsolidatorOptions): ButlerMemoryConsolidatorPort {
  const {
    storage: { working, longTerm }, agentId, ownerUserId, getSettings, modelProvider, resolveModel,
    embeddingPort, retentionPolicy, allowsText, onVibeSamplesChanged,
    pollIntervalMs = 120_000, now = Date.now,
  } = options
  const personaEnabled = () => options.personaLiving !== false
  const living = personaEnabled() ? options.storage.living : undefined
  const agentIds = new Set([agentId, ...(options.additionalAgentIds ?? [])])
  const activeScopes = new Map<string, Promise<ButlerConsolidationRunResult>>()
  const scanCursors = new Map<string, Pick<WorkingSessionRecord, 'updatedAt' | 'scopeKey'>>()
  let activeIdleRun: Promise<readonly ButlerConsolidationRunResult[]> | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const permitsText = (text: string) => allowsText?.(text) !== false

  async function readScopedMemories(session: WorkingSessionRecord, at: number, limit: number) {
    const entries = await longTerm.listEntries({ viewerScope: session.scope, exactScopeOnly: true, limit, now: at })
    return entries.filter(entry => entry.scopeKey === session.scopeKey && entry.status === 'active')
  }

  async function extract(
    session: WorkingSessionRecord,
    messages: readonly WorkingMessageRecord[],
    at: number,
    updateSummary: boolean,
    extractFacts: boolean,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof parseModelOutput>> {
    if (!modelProvider) return null
    const existing = extractFacts ? await readScopedMemories(session, at, 40) : []
    signal?.throwIfAborted()
    try {
      const transcript = JSON.stringify({
        previousSummary: permitsText(session.activeSummary) ? session.activeSummary : '',
        existingMemories: existing.filter(entry => permitsText(entry.content)).map(({ id, kind, content }) => ({ id, kind, content })),
        messages: messages.map(({ id, seq, role, senderId, senderName, text }) => ({ id, seq, role, senderId, senderName, text })),
      })
      if (!permitsText(transcript)) return null
      let output = ''
      for await (const chunk of modelProvider.streamCompletion({
        model: resolveModel?.().trim() || 'gpt-4o-mini',
        messages: [{ role: 'system', content: systemPrompt(session.scope, updateSummary, extractFacts, personaEnabled()) }, { role: 'user', content: transcript }],
        stream: false,
        temperature: 0.1,
        maxTokens: 2000,
        responseFormat: 'json_object',
        disableThinking: true,
      }, signal === undefined ? {} : { signal })) {
        signal?.throwIfAborted()
        if (chunk.type === 'text_delta') output += chunk.delta
        if (output.length > 32_000) return null
      }
      const parsed = parseModelOutput(output, !updateSummary)
      if (!parsed) return null
      // An unsafe suggestion must not suppress independent observations from the same batch.
      const screen = <T>(items: T[]) => items.filter(item => permitsText(JSON.stringify(item)))
      const candidates = (items: unknown) => Array.isArray(items) ? screen(items) : []
      const safe = {
        summary: permitsText(parsed.summary) ? parsed.summary : '',
        memories: screen(parsed.memories), openLoops: screen(parsed.openLoops),
        groupExpressions: candidates(parsed.groupExpressions), lifeInterests: candidates(parsed.lifeInterests),
        vibeFeedback: candidates(parsed.vibeFeedback),
      }
      return permitsText(JSON.stringify(safe)) ? safe : null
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
    deletionFence: DeletionFence,
    signal?: AbortSignal,
  ): Promise<{ extractedMemories: number; embeddedMemories: number }> {
    const [entries, redactions] = await Promise.all([
      readScopedMemories(session, at, 500),
      longTerm.getRedactions(session.scope.agentId),
    ])
    let existing = entries
    const sourceMessages = new Map(messages.map(message => [message.id, message]))
    const participantIds = new Set(messages.map(message => message.senderId))
    const isPublic = session.scope.trustDomain === 'public'
    if (!isPublic) participantIds.add(session.scope.scopeId)
    const userMessages = messages.filter(message => message.role === 'user')
    const ambiguous = isPublic && new Set(userMessages.map(message => message.senderId)).size > 1
    const fallbackSource = ambiguous ? undefined : userMessages.at(-1) ?? lastMessage

    let extractedMemories = 0
    let embeddedMemories = 0
    for (const { sourceMessageId, subjectId: modelSubjectId, supersedesId, ...memory } of memories) {
      const source = (sourceMessageId === undefined ? undefined : sourceMessages.get(sourceMessageId)) ?? fallbackSource
      if (!source) continue
      let subjectId = modelSubjectId && participantIds.has(modelSubjectId) ? modelSubjectId : undefined
      if (source.role === 'user' && (memory.kind === 'person_fact' || memory.kind === 'preference')
          && (isPublic || subjectId === undefined)) {
        subjectId = source.senderId
      }
      const comparable = isPublic ? existing.filter(entry => entry.subjectId === (subjectId ?? null)) : existing
      const normalized = normalizeContent(memory.content)
      if (comparable.some(entry => normalizeContent(entry.content) === normalized)) continue
      const superseded = comparable.find(entry => entry.id === supersedesId)
      const provenance = sourceProvenance(source)
      if (!permitsText(JSON.stringify({ memory, provenance }))) continue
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
        if (comparable.some(entry => entry.kind === memory.kind && entry.embeddingModel === model
          && entry.embedding && cosineSimilarity(vector, entry.embedding) >= 0.92)) continue
      }
      const saved = await longTerm.upsertEntry({
        ...memory,
        ...deletionFence,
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

  async function persistOpenLoops(
    session: WorkingSessionRecord,
    messages: readonly WorkingMessageRecord[],
    openLoops: readonly ExtractedOpenLoop[],
    at: number,
    deletionFence: DeletionFence,
  ): Promise<void> {
    if (!living || !openLoops.length) return
    const rules = await longTerm.getRedactions(session.scope.agentId)
    const sourceMessages = new Map(messages.map(message => [message.id, message]))
    for (const loop of openLoops) {
      if (!loop.sourceMessageId) continue
      const source = sourceMessages.get(loop.sourceMessageId)
      if (!source || source.role !== 'user') continue
      // In owner scope, models sometimes emit a display name (e.g. "Owner") instead of senderId; always bind to source.senderId.
      const subjectId = source.senderId
      const provenance = sourceProvenance(source)
      if (!permitsText(JSON.stringify({ loop, provenance }))) continue
      if (isEntryRedactedByRules({
        scope: session.scope,
        scopeKey: session.scopeKey,
        subjectId,
        provenance,
        createdAt: at,
      }, rules)) continue
      const followUpAfter = Math.round(source.createdAt + loop.followUpHours * HOUR_MS)
      const expiresAt = Math.max(followUpAfter + HOUR_MS, Math.round(source.createdAt + loop.expiresInDays * DAY_MS))
      if (expiresAt <= at) continue
      await living.createOpenLoop({
        ...deletionFence,
        agentId: session.scope.agentId,
        scope: session.scope,
        subjectId,
        topic: loop.topic,
        contextExcerpt: loop.contextExcerpt ?? source.text.trim().slice(0, 160),
        followUpAfter,
        expiresAt,
        sourceMessageId: source.id,
        now: at,
      })
    }
  }

  async function persistLivingMemories(
    session: WorkingSessionRecord,
    messages: readonly WorkingMessageRecord[],
    extraction: ReturnType<typeof parseModelOutput>,
    at: number,
    deletionFence: DeletionFence,
    signal?: AbortSignal,
  ): Promise<number> {
    const { scope, scopeKey } = session
    const isGroup = scope.trustDomain === 'public' && scope.scopeKind === 'group'
    const isOwner = scope.trustDomain === 'owner' && (scope.scopeKind === 'owner' || scope.scopeKind === 'private' || scope.scopeKind === 'device')
    const first = messages[0]
    const last = messages.at(-1)
    if ((!isGroup && !isOwner) || !first || !last) return 0
    const [redactions, freshMessages] = await Promise.all([
      longTerm.getRedactions(scope.agentId),
      working.listRecentMessages(scope, {
        ...(isGroup ? {} : { afterSeq: first.seq - 1 }), beforeSeq: last.seq + 1,
        roles: ['user'], limit: isGroup ? GROUP_EXPRESSION_HISTORY : messages.length, now: at,
      }),
    ])
    function eligible(source: WorkingMessageRecord) {
      return source.scopeKey === scopeKey && source.role === 'user' && source.recalledAt === null &&
        permitsText(source.text) && !isEntryRedactedByRules({
          scope, scopeKey, subjectId: source.senderId, provenance: sourceProvenance(source), createdAt: at,
        }, redactions)
    }
    const eligibleMessages = freshMessages.filter(eligible)
    const currentIds = new Set(messages.map(message => message.id))
    const newSources = eligibleMessages.filter(source => currentIds.has(source.id))
    signal?.throwIfAborted()
    if (isGroup) {
      const candidates = repeatedGroupExpressions(extraction?.groupExpressions, newSources, eligibleMessages)
      let saved = 0
      for (const { source, text } of candidates) {
        signal?.throwIfAborted()
        if (!permitsText(text)) continue
        const id = memoryId('group-culture', scopeKey, normalizeLivingMemoryText(text))
        if (await longTerm.getEntry(id)) continue
        await longTerm.upsertEntry({
          ...deletionFence,
          id, scope, kind: 'episode', content: text, tags: ['group_culture'], epistemic: 'reported',
          portable: false, provenance: sourceProvenance(source), now: at,
        })
        saved++
      }
      return saved
    }

    const ownerMessages = newSources.filter(source => !ownerUserId || source.senderId === ownerUserId)
    let saved = 0
    for (const { interest, source } of statedLifeInterests(extraction?.lifeInterests, ownerMessages)) {
      signal?.throwIfAborted()
      const content = JSON.stringify(interest)
      if (!permitsText(content)) continue
      const id = memoryId('life-interest', scope.ownerUserId === undefined ? scope.agentId : scopeKey, interest.id)
      const previous = await longTerm.getEntry(id)
      if (previous && (previous.status !== 'active' || previous.scopeKey !== scopeKey)) continue
      if (previous) {
        const old = JSON.parse(previous.content) as typeof interest
        if (old.lastSyncAt >= interest.lastSyncAt || (!interest.progressLabel && !interest.sourceUrl)) continue
        const next = {
          ...old, lastSyncAt: interest.lastSyncAt,
          ...(interest.progressLabel ? { progressLabel: interest.progressLabel } : {}),
          ...(interest.sourceUrl ? { sourceUrl: interest.sourceUrl } : {}),
        }
        if (old.progressLabel === next.progressLabel && old.sourceUrl === next.sourceUrl) continue
        if (!permitsText(JSON.stringify(next))) continue
        await longTerm.upsertEntry({
          ...deletionFence,
          id, scope, kind: 'self_note', content: JSON.stringify(next), tags: ['life_interest'], epistemic: 'reported',
          subjectId: source.senderId, portable: false, provenance: sourceProvenance(source), now: at,
        })
      } else {
        await longTerm.upsertEntry({
          ...deletionFence,
          id, scope, kind: 'self_note', content, tags: ['life_interest'], epistemic: 'reported',
          subjectId: source.senderId, portable: false, provenance: sourceProvenance(source), now: at,
        })
      }
      saved++
    }

    if (!living || !ownerMessages.length) return saved
    const preferences = statedVibePreferences(extraction?.vibeFeedback, ownerMessages)
    if (!preferences.length) return saved
    const samples = await living.listVibeSamples({ agentId: scope.agentId, personaId: 'default', scopeKind: 'owner', limit: 200 })
    const known = new Set(samples.map(sample => normalizeLivingMemoryText(sample.preferredExample)))
    let samplesChanged = false
    for (const { source, badExample, preferredExample } of preferences) {
      signal?.throwIfAborted()
      const key = normalizeLivingMemoryText(preferredExample)
      if (!key || known.has(key) || ![badExample, preferredExample].every(permitsText)) continue
      const id = memoryId('owner-vibe', scope.agentId, key)
      await living.saveVibeSample({
        ...deletionFence,
        id, agentId: scope.agentId, scopeKind: 'owner', badExample, preferredExample, sourceMessageId: source.id, createdAt: at,
      })
      known.add(key)
      samplesChanged = true
    }
    if (samplesChanged) await onVibeSamplesChanged?.()
    return saved
  }

  async function retainIdleMemories(scope: UnifiedScopeKey, idle: boolean, at: number): Promise<void> {
    if (idle && retentionPolicy) await longTerm.applyRetention(scope, retentionPolicy, at).catch(() => {})
    if (personaEnabled()) await living?.expireDueOpenLoops(at).catch(() => {})
  }

  async function saveFactProgress(session: WorkingSessionRecord, through: number, at: number, deletionFence: DeletionFence, signal?: AbortSignal) {
    // A concurrent Web rename or attachment edit may have bumped the version. Re-read its metadata before retrying.
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = attempt === 0 ? session : await working.getSession(session.scope)
      if (!current || current.lastSeq < through) return
      const progress = factProgress(current)
      if (progress.through >= through) return
      signal?.throwIfAborted()
      const saved = await working.saveSummary({
        ...deletionFence,
        scope: current.scope, activeSummary: current.activeSummary, summaryThroughSeq: current.summaryThroughSeq,
        expectedVersion: current.version, now: at, metadataJson: JSON.stringify({ ...progress.metadata, factsThroughSeq: through }),
      })
      if (saved.ok) return
    }
  }

  async function runScope(
    scope: UnifiedScopeKey,
    scopeKey: string,
    { force, now: at = now(), signal }: ScopeRunOptions = {},
  ): Promise<ButlerConsolidationRunResult> {
    signal?.throwIfAborted()
    const generation = await longTerm.getDeletionGeneration?.(scope.agentId)
    const deletionFence: DeletionFence = generation === undefined ? {} : { expectedDeletionGeneration: generation }
    const session = await working.getSession(scope)
    if (!session) return skipped(scopeKey, 'no_session')
    const settings = getSettings()
    if (!force && !settings.enabled) return skipped(scopeKey, 'disabled')

    const idle = at - session.updatedAt >= settings.idleThresholdMs
    if (!settings.extractFacts && !settings.updateRollingSummary) {
      await retainIdleMemories(scope, idle, at)
      return skipped(scopeKey, 'disabled')
    }
    // Fact-only runs need a durable cursor without claiming these messages have been summarized.
    const factsThrough = factProgress(session).through
    const startSeq = settings.updateRollingSummary ? session.summaryThroughSeq : factsThrough
    const delta = session.lastSeq - startSeq
    if (!force && !idle && delta < activeCompactionThreshold(settings)) return skipped(scopeKey, 'not_idle')
    if (delta <= 0 || (!force && delta < settings.minMessagesToConsolidate)) {
      await retainIdleMemories(scope, idle, at)
      return skipped(scopeKey, delta <= 0 ? 'up_to_date' : 'below_threshold')
    }

    const limit = Math.max(1, settings.maxMessagesPerPass)
    const messages: WorkingMessageRecord[] = []
    // When summaries are re-enabled, first catch up to the last fact-only pass without extracting facts twice.
    const catchingUp = startSeq < factsThrough
    const extractFacts = settings.extractFacts && !catchingUp
    const endSeq = catchingUp ? factsThrough : session.lastSeq
    let summaryThroughSeq = startSeq
    while (messages.length < limit && summaryThroughSeq < endSeq) {
      signal?.throwIfAborted()
      const recent = await working.listRecentMessages(scope, {
        afterSeq: summaryThroughSeq, limit: limit - messages.length, now: at,
      })
      const batch = recent.filter(message => message.seq <= endSeq)
      messages.push(...batch.filter(message => message.role === 'user' || message.role === 'assistant'))
      // Fill the pass with conversation messages even when a page also contains tool or system events.
      summaryThroughSeq = batch.at(-1)?.seq ?? endSeq
    }
    const redactions = await longTerm.getRedactions(scope.agentId)
    const safeMessages = messages.filter(message =>
      permitsText(message.text) && permitsText(message.senderId) && permitsText(message.senderName) &&
      !isEntryRedactedByRules({
        scope, scopeKey, subjectId: message.senderId, provenance: sourceProvenance(message), createdAt: message.createdAt,
      }, redactions),
    )
    const lastMessage = safeMessages.at(-1)

    signal?.throwIfAborted()
    if (generation !== undefined && await longTerm.getDeletionGeneration?.(scope.agentId) !== generation) {
      return skipped(scopeKey, 'memory_deleted')
    }
    const extraction = lastMessage ? await extract(session, safeMessages, at, settings.updateRollingSummary, extractFacts, signal) : null
    signal?.throwIfAborted()
    if (generation !== undefined && await longTerm.getDeletionGeneration?.(scope.agentId) !== generation) {
      return skipped(scopeKey, 'memory_deleted')
    }
    let counts = { extractedMemories: 0, embeddedMemories: 0 }
    if (lastMessage && extractFacts && extraction?.memories.length) {
      // Keep the cursor retryable until the facts have been written.
      counts = await persistMemories(session, safeMessages, lastMessage, extraction.memories, settings.embedNewMemories, at, deletionFence, signal)
    }
    if (lastMessage && extractFacts && extraction?.openLoops.length) {
      await persistOpenLoops(session, safeMessages, extraction.openLoops, at, deletionFence)
    }
    if (extractFacts && personaEnabled()) counts.extractedMemories += await persistLivingMemories(session, safeMessages, extraction, at, deletionFence, signal)

    let newSummaryLength = 0
    if (!settings.updateRollingSummary) {
      if (!lastMessage || extraction || !modelProvider) await saveFactProgress(session, summaryThroughSeq, at, deletionFence, signal)
    } else if (summaryThroughSeq > session.summaryThroughSeq) {
      const previous = permitsText(session.activeSummary) ? session.activeSummary : ''
      const activeSummary = extraction?.summary && permitsText(extraction.summary)
        ? extraction.summary : mergeDeterministicSummary(previous, safeMessages)
      signal?.throwIfAborted()
      const input = { ...deletionFence, scope, activeSummary, summaryThroughSeq, expectedVersion: session.version, now: at }
      const saved = await working.saveSummary(input)
      if (saved.ok) {
        newSummaryLength = activeSummary.length
      } else {
        const latest = await working.getSession(scope)
        if (latest && latest.summaryThroughSeq < summaryThroughSeq && summaryThroughSeq <= latest.lastSeq) {
          const retrySummary = latest.activeSummary === session.activeSummary && latest.summaryThroughSeq === session.summaryThroughSeq
            ? activeSummary
            : mergeDeterministicSummary(permitsText(latest.activeSummary) ? latest.activeSummary : '',
                safeMessages.filter(message => message.seq > latest.summaryThroughSeq))
          signal?.throwIfAborted()
          const retried = await working.saveSummary({ ...input, activeSummary: retrySummary, expectedVersion: latest.version })
          if (retried.ok) newSummaryLength = retrySummary.length
        }
      }
    }
    if (generation !== undefined && await longTerm.getDeletionGeneration?.(scope.agentId) !== generation) {
      return skipped(scopeKey, 'memory_deleted')
    }
    await retainIdleMemories(scope, idle, at)
    if (!lastMessage) return skipped(scopeKey, 'no_new_messages')
    return { scopeKey, processedMessages: messages.length, summaryUpdated: newSummaryLength > 0, newSummaryLength, ...counts }
  }

  function consolidateScope(scope: UnifiedScopeKey, runOptions?: ScopeRunOptions): Promise<ButlerConsolidationRunResult> {
    const scopeKey = serializeUnifiedScopeKey(scope)
    const active = activeScopes.get(scopeKey)
    if (active) return active
    const run = Promise.resolve().then(() => runScope(scope, scopeKey, runOptions)).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'memory_deletion_generation_conflict') {
        return skipped(scopeKey, 'memory_deleted')
      }
      throw error
    }).finally(() => { activeScopes.delete(scopeKey) })
    activeScopes.set(scopeKey, run)
    return run
  }

  async function nextSessionPage(id: string, trustDomain: TrustDomain) {
    if (!working.listSessions) return []
    const cursorKey = `${trustDomain}:${id}`
    const after = scanCursors.get(cursorKey)
    const scopedOwnerId = trustDomain === 'owner' && options.scopedOwner ? ownerUserId : undefined
    const filter = { trustDomain, agentId: id, limit: SESSION_PAGE_SIZE,
      ...(scopedOwnerId === undefined ? {} : { ownerUserId: scopedOwnerId }) }
    let sessions = await working.listSessions(after ? { ...filter, after } : filter)
    if (after && !sessions.length) sessions = await working.listSessions(filter)
    const last = sessions.at(-1)
    if (last && sessions.length === SESSION_PAGE_SIZE) {
      scanCursors.set(cursorKey, { updatedAt: last.updatedAt, scopeKey: last.scopeKey })
    } else scanCursors.delete(cursorKey)
    return sessions.filter(session => session.scope.agentId === id && session.scope.trustDomain === trustDomain && session.scope.ownerUserId === scopedOwnerId)
  }

  async function runAgentSessions(id: string, at: number, signal?: AbortSignal): Promise<ButlerConsolidationRunResult[]> {
    const settings = getSettings()
    if (!settings.enabled) return []
    signal?.throwIfAborted()
    const [ownerSessions, publicSessions] = await Promise.all([
      nextSessionPage(id, 'owner'),
      nextSessionPage(id, 'public'),
    ])
    const results: ButlerConsolidationRunResult[] = []
    for (const session of [...ownerSessions, ...publicSessions]) {
      const startSeq = settings.updateRollingSummary ? session.summaryThroughSeq : factProgress(session).through
      if (at - session.updatedAt < settings.idleThresholdMs
        && session.lastSeq - startSeq < activeCompactionThreshold(settings)) continue
      signal?.throwIfAborted()
      const result = await consolidateScope(session.scope, { now: at, ...(signal === undefined ? {} : { signal }) })
      if (result.processedMessages > 0) results.push(result)
    }
    return results
  }

  async function runIdleSessions({ now: at = now(), signal }: IdleRunOptions = {}): Promise<readonly ButlerConsolidationRunResult[]> {
    // Bound calls to the shared provider and keep the poll active until all agents have settled.
    const limit = pLimit(2)
    const scans = await Promise.allSettled([...agentIds].map(id => limit(() => runAgentSessions(id, at, signal))))
    const results: ButlerConsolidationRunResult[] = []
    for (const scan of scans) {
      if (scan.status === 'rejected') throw scan.reason
      results.push(...scan.value)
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
