import { createHash } from 'node:crypto'
import { legacyExecutionClass } from '../../../contracts/modules/storage/domain/commitmentRouting.js'
import type {
  CommitmentCreateInput,
  LongTermMemoryInput,
  LongTermMemoryKind,
  MemoryProvenance,
  MemoryRedactionRule,
  UnifiedCommitmentStatus,
  UnifiedScopeKey,
  UnifiedStoragePort,
  WorkingMessageInput,
} from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  isEntryRedactedByRules,
  parseUnifiedScopeKey,
  serializeUnifiedScopeKey,
} from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

export type LegacyWorkingMessageV1 = WorkingMessageInput & { readonly id: string }
export type LegacyLongTermMemoryV1<Kind extends LongTermMemoryKind> = Omit<LongTermMemoryInput, 'id' | 'kind' | 'now'> & {
  readonly id: string
  readonly kind?: Kind
  readonly createdAt: number
}
export type LegacyPersonFactV1 = LegacyLongTermMemoryV1<'person_fact' | 'preference' | 'relationship'> & {
  readonly subjectId: string
}
export type LegacyRedactionV1 = MemoryRedactionRule
type LegacyJobStatus = UnifiedCommitmentStatus | 'active' | 'expired' | 'sending' | 'done'
export type LegacyCommitmentV1 = Omit<CommitmentCreateInput, 'id' | 'now'> & {
  readonly id: string
  readonly createdAt: number
  readonly status: LegacyJobStatus
}
export type LegacyDelegatedMemoryV1 = Omit<LegacyCommitmentV1, 'kind'> & { readonly kind?: 'delegated_note' }

/** Offline export format. Exporters resolve legacy keys, stable IDs and provenance before writing JSON. */
export interface LegacyMigrationSnapshotV1 {
  readonly version: 1
  readonly workingMessages?: readonly LegacyWorkingMessageV1[]
  readonly personFacts?: readonly LegacyPersonFactV1[]
  readonly groupKnowledge?: readonly LegacyLongTermMemoryV1<'knowledge' | 'cognition_node' | 'self_note'>[]
  readonly episodes?: readonly LegacyLongTermMemoryV1<'episode'>[]
  readonly semanticChunks?: readonly LegacyLongTermMemoryV1<'semantic_chunk'>[]
  readonly redactions?: readonly LegacyRedactionV1[]
  readonly commitments?: readonly LegacyCommitmentV1[]
  readonly delegatedMemories?: readonly LegacyDelegatedMemoryV1[]
}

const layers = {
  workingMessages: 'working',
  personFacts: 'longTerm',
  groupKnowledge: 'longTerm',
  episodes: 'longTerm',
  semanticChunks: 'longTerm',
  redactions: 'longTerm',
  commitments: 'commitments',
  delegatedMemories: 'commitments',
} as const
type Collection = keyof typeof layers
type Layer = typeof layers[Collection]
type IssueCode = 'invalid_record' | 'duplicate_id' | 'duplicate_platform_message_id' |
  'duplicate_idempotency_key' | 'duplicate_redaction' | 'inactive_commitment' |
  'duplicate_inactive_commitment' | 'conflicting_commitment_risk' | 'redacted'
interface ImportIssue {
  readonly collection: Collection
  readonly index: number
  readonly code: IssueCode
  readonly detail?: string
}
interface PreviewCounts { valid: number; skipped: number }
interface ImportCounts extends PreviewCounts { imported: number; alreadyPresent: number; redacted: number }

export interface UnifiedImportPreview {
  readonly version: 1
  readonly planHash: string
  readonly canApply: boolean
  readonly counts: Readonly<Record<Layer, Readonly<PreviewCounts>>>
  readonly issues: readonly ImportIssue[]
}
export interface UnifiedImportReceipt {
  readonly version: 1
  readonly planHash: string
  readonly appliedAt: number
  readonly counts: Readonly<Record<Layer, Readonly<ImportCounts>>>
  readonly redactions: { readonly recorded: number; readonly alreadyPresent: number }
  readonly issues: readonly ImportIssue[]
}
export interface UnifiedImportOptions {
  readonly expectedPlanHash: string
  readonly now?: number
}

type Row = Record<string, unknown>
type Decoder<T> = (value: unknown, field: string) => T
type RowLocation = Pick<ImportIssue, 'collection' | 'index'>
type PlannedRow<T> = RowLocation & { readonly value: T }
type IdentifiedMemory = LongTermMemoryInput & { readonly id: string }
type IdentifiedCommitment = CommitmentCreateInput & { readonly id: string }

const trustDomains = ['owner', 'public'] as const
const scopeKinds = ['owner', 'private', 'group', 'channel', 'device'] as const
const commitmentKinds = ['reminder', 'delegated_note', 'deferred_action', 'recurring_task'] as const
const commitmentStatuses: readonly LegacyJobStatus[] = [
  'active', 'pending', 'awaiting_approval', 'claimed', 'executing', 'sending',
  'completed', 'failed', 'unknown', 'cancelled', 'expired', 'done',
]

function isObject(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readObject(value: unknown, field: string, fields: readonly string[]): Row {
  if (!isObject(value)) throw new Error(`${field} must be an object`)
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error(`${field} has unsupported fields`)
  return value
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`)
  return value
}

function readText(value: unknown, field: string): string {
  const text = readString(value, field)
  if (!text.trim()) throw new Error(`${field} must have content`)
  return text
}

function readId(value: unknown, field: string): string {
  const id = readText(value, field)
  if (id !== id.trim() || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error(`${field} must be a stable identifier`)
  return id
}

function readJson(value: unknown, field: string): string {
  const text = readString(value, field)
  try { JSON.parse(text) } catch { throw new Error(`${field} must contain JSON`) }
  return text
}

function readNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`)
  return value
}

function readTime(value: unknown, field: string): number {
  const time = readNumber(value, field)
  if (!Number.isSafeInteger(time) || time < 0) throw new Error(`${field} must be a nonnegative safe integer`)
  return time
}

function readProbability(value: unknown, field: string): number {
  const probability = readNumber(value, field)
  if (probability < 0 || probability > 1) throw new Error(`${field} must be between 0 and 1`)
  return probability
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`)
  return value
}

function readList<T>(value: unknown, field: string, decode: Decoder<T>): T[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`)
  return Array.from(value, (item: unknown, index) => decode(item, `${field}[${index}]`))
}

function readEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  const match = allowed.find(choice => choice === value)
  if (match === undefined) throw new Error(`${field} has an unsupported value`)
  return match
}

function optional<Key extends string, Value>(row: Row, key: Key, decode: Decoder<Value>): Partial<Record<Key, Value>> {
  if (!Object.hasOwn(row, key)) return {}
  return { [key]: decode(row[key], key) } as Record<Key, Value>
}

function readScope(value: unknown, field: string): UnifiedScopeKey {
  const scope = readObject(value, field, ['agentId', 'trustDomain', 'scopeKind', 'scopeId', 'ownerUserId'])
  const valid = assertValidUnifiedScopeKey({
    agentId: readId(scope.agentId, `${field}.agentId`),
    trustDomain: readEnum(scope.trustDomain, `${field}.trustDomain`, trustDomains),
    scopeKind: readEnum(scope.scopeKind, `${field}.scopeKind`, scopeKinds),
    scopeId: readId(scope.scopeId, `${field}.scopeId`),
    ...optional(scope, 'ownerUserId', readId),
  })
  serializeUnifiedScopeKey(valid)
  return valid
}

function readSerializedScope(value: unknown, field: string): UnifiedScopeKey {
  try { return parseUnifiedScopeKey(readId(value, field)) } catch { throw new Error(`${field} must be a serialized scope key`) }
}

function readProvenance(value: unknown, scope: UnifiedScopeKey): MemoryProvenance {
  const row = readObject(value, 'provenance', ['sourceScopeKey', 'authorId', 'messageId', 'receiptId', 'excerpt', 'occurredAt'])
  const source = readSerializedScope(row.sourceScopeKey, 'provenance.sourceScopeKey')
  if (source.agentId !== scope.agentId ||
      ((scope.trustDomain === 'public' || scope.ownerUserId !== undefined) &&
        serializeUnifiedScopeKey(source) !== serializeUnifiedScopeKey(scope))) {
    throw new Error('provenance source is outside the memory trust boundary')
  }
  return {
    sourceScopeKey: serializeUnifiedScopeKey(source),
    occurredAt: readTime(row.occurredAt, 'provenance.occurredAt'),
    ...optional(row, 'authorId', readId),
    ...optional(row, 'messageId', readId),
    ...optional(row, 'receiptId', readId),
    ...optional(row, 'excerpt', readString),
  }
}

function readWorkingMessage(value: unknown): LegacyWorkingMessageV1 {
  const row = readObject(value, 'working message', [
    'id', 'scope', 'senderId', 'senderName', 'role', 'text', 'createdAt', 'expiresAt',
    'attachmentsJson', 'platformMessageId', 'replyToMessageId',
  ])
  return {
    id: readId(row.id, 'id'),
    scope: readScope(row.scope, 'scope'),
    senderId: readId(row.senderId, 'senderId'),
    senderName: readString(row.senderName, 'senderName'),
    role: readEnum(row.role, 'role', ['user', 'assistant', 'system', 'tool']),
    text: readString(row.text, 'text'),
    createdAt: readTime(row.createdAt, 'createdAt'),
    ...optional(row, 'expiresAt', readTime),
    ...optional(row, 'attachmentsJson', readJson),
    ...optional(row, 'platformMessageId', readId),
    ...optional(row, 'replyToMessageId', readId),
  }
}

function readMemory(value: unknown, kinds: readonly [LongTermMemoryKind, ...LongTermMemoryKind[]]): IdentifiedMemory {
  const row = readObject(value, 'long-term memory', [
    'id', 'scope', 'kind', 'subjectId', 'content', 'epistemic', 'portable', 'confidence', 'importance',
    'provenance', 'supersedesId', 'tags', 'embedding', 'embeddingModel', 'createdAt', 'expiresAt',
  ])
  const scope = readScope(row.scope, 'scope')
  const id = readId(row.id, 'id')
  const kind = Object.hasOwn(row, 'kind') ? readEnum(row.kind, 'kind', kinds) : kinds[0]
  const { subjectId } = optional(row, 'subjectId', readId)
  if (kinds[0] === 'person_fact' && subjectId === undefined) throw new Error('A person fact requires subjectId')
  if (id === row.supersedesId) throw new Error('A memory cannot supersede itself')
  const epistemic = readEnum(row.epistemic, 'epistemic', ['reported', 'observed', 'inferred', 'confirmed'])
  const provenance = readProvenance(row.provenance, scope)
  if (epistemic === 'observed' && !provenance.receiptId) {
    throw new Error('Observed memory requires provenance.receiptId')
  }
  return {
    id, scope, kind,
    content: readText(row.content, 'content'),
    epistemic,
    provenance,
    now: readTime(row.createdAt, 'createdAt'),
    ...(subjectId === undefined ? {} : { subjectId }),
    ...optional(row, 'portable', readBoolean),
    ...optional(row, 'confidence', readProbability),
    ...optional(row, 'importance', readProbability),
    ...optional(row, 'supersedesId', readId),
    ...optional(row, 'tags', (items, field) => readList(items, field, readString)),
    ...optional(row, 'embedding', (items, field) => readList(items, field, readNumber)),
    ...optional(row, 'embeddingModel', readId),
    ...optional(row, 'expiresAt', readTime),
  }
}

function readRedaction(value: unknown): MemoryRedactionRule {
  const row = readObject(value, 'redaction', ['agentId', 'subjectId', 'scopeKey', 'disabled', 'erasedBeforeAt', 'updatedAt'])
  const agentId = readId(row.agentId, 'agentId')
  const scope = row.scopeKey === null ? null : readSerializedScope(row.scopeKey, 'scopeKey')
  if (scope !== null && scope.agentId !== agentId) throw new Error('redaction scope belongs to a different agent')
  return {
    agentId,
    subjectId: readId(row.subjectId, 'subjectId'),
    scopeKey: scope === null ? null : serializeUnifiedScopeKey(scope),
    disabled: readBoolean(row.disabled, 'disabled'),
    erasedBeforeAt: readTime(row.erasedBeforeAt, 'erasedBeforeAt'),
    updatedAt: readTime(row.updatedAt, 'updatedAt'),
  }
}

function readCommitment(value: unknown, delegated: boolean): { input: IdentifiedCommitment; status: LegacyJobStatus } {
  const row = readObject(value, 'commitment', [
    'id', 'agentId', 'trustDomain', 'target', 'createdBy', 'kind', 'riskTier', 'title', 'payloadJson',
    'idempotencyKey', 'scheduleAt', 'cronExpr', 'maxAttempts', 'createdAt', 'status',
  ])
  const agentId = readId(row.agentId, 'agentId')
  const trustDomain = readEnum(row.trustDomain, 'trustDomain', trustDomains)
  const target = readScope(row.target, 'target')
  if (agentId !== target.agentId || trustDomain !== target.trustDomain) throw new Error('commitment target crosses the agent or trust boundary')
  const status = readEnum(row.status, 'status', commitmentStatuses)
  const riskTier = readEnum(row.riskTier, 'riskTier', ['L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED'])
  if (status === 'awaiting_approval' && riskTier !== 'L2_CONFIRM_REQUIRED') throw new Error('awaiting approval requires L2 risk')
  const kind = delegated && !Object.hasOwn(row, 'kind') ? 'delegated_note' :
    readEnum(row.kind, 'kind', delegated ? ['delegated_note'] : commitmentKinds)
  const attempts = optional(row, 'maxAttempts', readTime)
  if (attempts.maxAttempts === 0) throw new Error('maxAttempts must be positive')
  return {
    status,
    input: {
      agentId, trustDomain, target, kind, riskTier,
      id: readId(row.id, 'id'),
      createdBy: readId(row.createdBy, 'createdBy'),
      title: readText(row.title, 'title'),
      payloadJson: readJson(row.payloadJson, 'payloadJson'),
      scheduleAt: readTime(row.scheduleAt, 'scheduleAt'),
      now: readTime(row.createdAt, 'createdAt'),
      ...attempts,
      ...optional(row, 'idempotencyKey', readId),
      ...optional(row, 'cronExpr', readText),
    },
  }
}

function mergeRedactions(left: MemoryRedactionRule, right: MemoryRedactionRule): MemoryRedactionRule {
  return {
    ...left,
    disabled: left.disabled || right.disabled,
    erasedBeforeAt: Math.max(left.erasedBeforeAt, right.erasedBeforeAt),
    updatedAt: Math.max(left.updatedAt, right.updatedAt),
  }
}

function buildPlan(snapshot: unknown) {
  // Validate the same JSON values that the digest covers, including omitted optional fields.
  const canonicalSnapshot = JSON.stringify(snapshot, (_key, value: unknown) =>
    isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  if (canonicalSnapshot === undefined) throw new Error('snapshot must be a JSON object')
  const collections = Object.keys(layers)
  const source = readObject(JSON.parse(canonicalSnapshot), 'snapshot', ['version', ...collections])
  if (source.version !== 1) throw new Error('Unsupported migration snapshot version (expected 1)')
  const counts: Record<Layer, PreviewCounts> = {
    working: { valid: 0, skipped: 0 },
    longTerm: { valid: 0, skipped: 0 },
    commitments: { valid: 0, skipped: 0 },
  }
  const issues: ImportIssue[] = []
  const messages: PlannedRow<LegacyWorkingMessageV1>[] = []
  const memories: PlannedRow<IdentifiedMemory>[] = []
  const commitments: PlannedRow<IdentifiedCommitment>[] = []
  const redactions = new Map<string, MemoryRedactionRule>()

  function collect<T>(collection: Collection, decode: (value: unknown) => T, accept: (row: PlannedRow<T>) => IssueCode | undefined) {
    if (!Object.hasOwn(source, collection)) return
    const rows = source[collection]
    if (!Array.isArray(rows)) throw new Error(`${collection} must be an array`)
    const tally = counts[layers[collection]]
    for (const [index, raw] of rows.entries()) {
      try {
        const code = accept({ collection, index, value: decode(raw) })
        if (code) {
          tally.skipped++
          issues.push({ collection, index, code })
        } else {
          tally.valid++
        }
      } catch (error) {
        tally.skipped++
        const detail = error instanceof Error ? error.message : 'Invalid value'
        issues.push({ collection, index, code: 'invalid_record', detail })
      }
    }
  }

  collect('redactions', readRedaction, ({ value }) => {
    const key = JSON.stringify([value.agentId, value.subjectId, value.scopeKey])
    const existing = redactions.get(key)
    redactions.set(key, existing ? mergeRedactions(existing, value) : value)
    return existing ? 'duplicate_redaction' : undefined
  })

  const messageIds = new Set<string>()
  const platformIds = new Set<string>()
  collect('workingMessages', readWorkingMessage, row => {
    const { id, scope, platformMessageId } = row.value
    if (messageIds.has(id)) return 'duplicate_id'
    if (platformMessageId !== undefined) {
      const platformId = JSON.stringify([serializeUnifiedScopeKey(scope), platformMessageId])
      if (platformIds.has(platformId)) return 'duplicate_platform_message_id'
      platformIds.add(platformId)
    }
    messageIds.add(id)
    messages.push(row)
    return undefined
  })

  const memoryIds = new Set<string>()
  const memoryKinds = {
    personFacts: ['person_fact', 'preference', 'relationship'],
    groupKnowledge: ['knowledge', 'cognition_node', 'self_note'],
    episodes: ['episode'],
    semanticChunks: ['semantic_chunk'],
  } as const
  for (const collection of ['personFacts', 'groupKnowledge', 'episodes', 'semanticChunks'] as const) {
    collect(collection, value => readMemory(value, memoryKinds[collection]), row => {
      const { id } = row.value
      if (memoryIds.has(id)) return 'duplicate_id'
      memoryIds.add(id)
      memories.push(row)
      return undefined
    })
  }

  const candidates: (PlannedRow<IdentifiedCommitment> & { keys: readonly [string, ...string[]] })[] = []
  const restrictions = new Map<string, 'inactive' | 'approval'>()
  for (const collection of ['commitments', 'delegatedMemories'] as const) {
    collect(collection, value => readCommitment(value, collection === 'delegatedMemories'), row => {
      const { input, status } = row.value
      const { id, agentId, idempotencyKey } = input
      const keys: [string, ...string[]] = [JSON.stringify(['id', id])]
      if (idempotencyKey !== undefined) {
        keys.push(JSON.stringify(['idempotency', agentId, idempotencyKey]))
      }
      const inactive = status !== 'active' && status !== 'pending' && status !== 'awaiting_approval'
      if (inactive || input.riskTier === 'L2_CONFIRM_REQUIRED') {
        for (const key of keys) {
          if (restrictions.get(key) !== 'inactive') restrictions.set(key, inactive ? 'inactive' : 'approval')
        }
      }
      if (inactive) return 'inactive_commitment'
      candidates.push({ collection, index: row.index, value: input, keys })
      return undefined
    })
  }
  const commitmentKeys = new Set<string>()
  for (const { keys, ...row } of candidates) {
    let code: IssueCode | undefined
    if (keys.some(key => restrictions.get(key) === 'inactive')) code = 'duplicate_inactive_commitment'
    else if (row.value.riskTier !== 'L2_CONFIRM_REQUIRED' && keys.some(key => restrictions.get(key) === 'approval')) {
      code = 'conflicting_commitment_risk'
    } else if (commitmentKeys.has(keys[0])) code = 'duplicate_id'
    else if (keys[1] !== undefined && commitmentKeys.has(keys[1])) code = 'duplicate_idempotency_key'

    if (code) {
      counts.commitments.valid--
      counts.commitments.skipped++
      issues.push({ collection: row.collection, index: row.index, code })
    } else {
      for (const key of keys) commitmentKeys.add(key)
      commitments.push(row)
    }
  }

  issues.sort((a, b) => collections.indexOf(a.collection) - collections.indexOf(b.collection) || a.index - b.index)
  const planHash = createHash('sha256').update(canonicalSnapshot).digest('hex')
  const canApply = !issues.some(issue => issue.collection === 'redactions' && issue.code === 'invalid_record')
  const preview: UnifiedImportPreview = { version: 1, planHash, canApply, counts, issues }
  return { preview, redactions, messages, memories, commitments }
}

export function previewUnifiedImport(snapshot: unknown): UnifiedImportPreview {
  return buildPlan(snapshot).preview
}

/** Apply to an offline destination. Replaying the same plan leaves previously imported rows intact. */
export async function applyUnifiedImport(
  storage: UnifiedStoragePort,
  snapshot: unknown,
  options: UnifiedImportOptions,
): Promise<UnifiedImportReceipt> {
  const plan = buildPlan(snapshot)
  const { version, planHash } = plan.preview
  if (planHash !== options?.expectedPlanHash) throw new Error('Unified import plan hash mismatch')
  if (!plan.preview.canApply) {
    throw new Error('Unified import has invalid redactions. Correct the redactions and preview the snapshot again.')
  }
  const appliedAt = readTime(options.now ?? Date.now(), 'apply time')
  const issues = [...plan.preview.issues]
  const counts: Record<Layer, ImportCounts> = {
    working: { ...plan.preview.counts.working, imported: 0, alreadyPresent: 0, redacted: 0 },
    longTerm: { ...plan.preview.counts.longTerm, imported: 0, alreadyPresent: 0, redacted: 0 },
    commitments: { ...plan.preview.counts.commitments, imported: 0, alreadyPresent: 0, redacted: 0 },
  }
  const redactions = { recorded: 0, alreadyPresent: 0 }
  type SubjectRules = Map<string, Map<string | null, MemoryRedactionRule>>
  const rulesByAgent = new Map<string, SubjectRules>()
  async function rulesFor(agentId: string): Promise<SubjectRules> {
    const cached = rulesByAgent.get(agentId)
    if (cached) return cached
    const bySubject: SubjectRules = new Map()
    for (const rule of await storage.longTerm.getRedactions(agentId)) {
      const rules = bySubject.get(rule.subjectId) ?? new Map()
      rules.set(rule.scopeKey, rule)
      bySubject.set(rule.subjectId, rules)
    }
    rulesByAgent.set(agentId, bySubject)
    return bySubject
  }

  for (const incoming of plan.redactions.values()) {
    const bySubject = await rulesFor(incoming.agentId)
    const rules = bySubject.get(incoming.subjectId) ?? new Map<string | null, MemoryRedactionRule>()
    const previous = rules.get(incoming.scopeKey)
    const rule = previous ? mergeRedactions(previous, incoming) : incoming
    if (previous && previous.disabled === rule.disabled && previous.erasedBeforeAt === rule.erasedBeforeAt && previous.updatedAt === rule.updatedAt) {
      redactions.alreadyPresent++
      counts.longTerm.alreadyPresent++
    } else {
      rules.set(incoming.scopeKey, await storage.longTerm.recordRedaction(rule))
      bySubject.set(incoming.subjectId, rules)
      redactions.recorded++
      counts.longTerm.imported++
    }
  }

  async function allow(row: RowLocation, scope: UnifiedScopeKey, subjectId: string | null, createdAt: number, provenance?: MemoryProvenance) {
    const scopeKey = serializeUnifiedScopeKey(scope)
    const bySubject = await rulesFor(scope.agentId)
    const subjectRules = subjectId === null ? [] : bySubject.get(subjectId)?.values() ?? []
    const authorId = provenance?.authorId
    const authorRules = authorId && authorId !== subjectId ? bySubject.get(authorId)?.values() ?? [] : []
    if (!isEntryRedactedByRules({
      scope, scopeKey, subjectId, createdAt,
      provenance: provenance ?? { sourceScopeKey: scopeKey, occurredAt: createdAt },
    }, [...subjectRules, ...authorRules])) return true
    counts[layers[row.collection]].redacted++
    issues.push({ collection: row.collection, index: row.index, code: 'redacted' })
    return false
  }

  for (const row of plan.messages.sort((a, b) => a.value.createdAt - b.value.createdAt)) {
    const { scope, senderId, createdAt } = row.value
    if (!await allow(row, scope, senderId, createdAt)) continue
    try {
      const { inserted } = await storage.working.appendMessage(row.value)
      counts.working[inserted ? 'imported' : 'alreadyPresent']++
    } catch (error) {
      const detail = error instanceof Error ? error.message : ''
      if (row.value.platformMessageId === undefined && /UNIQUE constraint failed: working_messages\.id/u.test(detail)) {
        counts.working.alreadyPresent++
        continue
      }
      throw error
    }
  }
  for (const row of plan.memories.sort((a, b) => a.value.now - b.value.now)) {
    const { id, scope, subjectId, now, provenance } = row.value
    if (!await allow(row, scope, subjectId ?? null, now, provenance)) continue
    if (await storage.longTerm.getEntry(id)) {
      counts.longTerm.alreadyPresent++
    } else {
      await storage.longTerm.upsertEntry(row.value)
      counts.longTerm.imported++
    }
  }
  for (const row of plan.commitments) {
    const { id, target, createdBy, now } = row.value
    if (!await allow(row, target, createdBy, now)) continue
    if (await storage.commitments.get(id)) {
      counts.commitments.alreadyPresent++
      continue
    }
    const { created } = await storage.commitments.create({ ...row.value, executionClass: legacyExecutionClass(row.value) })
    counts.commitments[created ? 'imported' : 'alreadyPresent']++
  }
  return { version, planHash, appliedAt, counts, redactions, issues }
}
