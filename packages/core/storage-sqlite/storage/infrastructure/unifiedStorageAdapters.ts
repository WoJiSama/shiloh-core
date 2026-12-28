import { createHash } from 'node:crypto'
import type { PersonMemoryDraft, PersonMemoryQuery, PersonMemoryScene } from '../../../contracts/personMemory.js'
import type {
  ActionRiskTier,
  CommitmentCreateInput,
  CommitmentRecord,
  LongTermMemoryEntry,
  LongTermMemoryInput,
  MemoryRedactionRule,
  TrustDomain,
  UnifiedScopeKey,
  UnifiedScopeKind,
  UnifiedStoragePort,
} from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  canScopeReadLongTermEntry,
  isEntryRedactedByRules,
  serializeUnifiedScopeKey,
} from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

type LegacyId = string | number

interface BridgeDefaults {
  readonly agentId: string
  readonly ownerUserIds?: readonly string[]
}

export interface LegacyScopeAddress {
  readonly agentId: string
  readonly trustDomain: TrustDomain
  readonly sceneKind: UnifiedScopeKind
  readonly sceneId: LegacyId
}

function legacyId(value: LegacyId, field: string): string {
  const id = typeof value === 'string' ? value.trim() : Number.isSafeInteger(value) && value > 0 ? String(value) : ''
  if (!id || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error(`Invalid ${field}`)
  return id
}

export function toUnifiedScopeKeyFromLegacy(input: LegacyScopeAddress): UnifiedScopeKey {
  const scope = assertValidUnifiedScopeKey({
    agentId: legacyId(input.agentId, 'agentId'),
    trustDomain: input.trustDomain,
    scopeKind: input.sceneKind,
    scopeId: legacyId(input.sceneId, 'sceneId'),
  })
  // Scope IDs must also be representable in the canonical key.
  serializeUnifiedScopeKey(scope)
  return scope
}

export type LegacyCommitmentTarget =
  | { readonly kind: 'private'; readonly id: LegacyId; readonly peerId?: LegacyId }
  | { readonly kind: Exclude<UnifiedScopeKind, 'private'>; readonly id: LegacyId }

function privatePeer(scene: Extract<LegacyCommitmentTarget, { kind: 'private' }>): string {
  return legacyId(scene.peerId ?? scene.id, 'private peer ID')
}

function legacyRouting(defaults: BridgeDefaults) {
  const agentId = legacyId(defaults.agentId, 'agentId')
  const ownerIds = new Set(defaults.ownerUserIds?.map(id => legacyId(id, 'owner user ID')))
  function scopeFor(scene: LegacyCommitmentTarget): UnifiedScopeKey {
    const ownerScope = scene.kind === 'owner' || scene.kind === 'device' ||
      (scene.kind === 'private' && ownerIds.has(privatePeer(scene)))
    return toUnifiedScopeKeyFromLegacy({
      agentId, trustDomain: ownerScope ? 'owner' : 'public', sceneKind: scene.kind, sceneId: scene.id,
    })
  }
  return { agentId, ownerIds, scopeFor }
}

type PersonFactDraft = Omit<PersonMemoryDraft, 'identity'> & { readonly id?: string; readonly now?: number }
type PersonFactQuery = Omit<PersonMemoryQuery, 'identity'>
type PersonRedactionInput = { readonly subjectId: string; readonly now?: number }
type PersonSceneRedactionInput = PersonRedactionInput & { readonly scene: PersonMemoryScene }

const PERSON_FACT_KINDS = ['person_fact', 'preference', 'relationship'] as const
const redactionWrites = new WeakMap<UnifiedStoragePort['longTerm'], Map<string, Promise<void>>>()
const categoryKinds = {
  name: 'person_fact',
  interest: 'preference',
  preference: 'preference',
  fact: 'person_fact',
  event: 'person_fact',
  relationship: 'relationship',
  impression: 'person_fact',
} as const satisfies Record<PersonMemoryDraft['category'], typeof PERSON_FACT_KINDS[number]>

function time(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${field}`)
  return value
}

/** Bind one bridge to the agent ID resolved by the legacy host for this bot/persona. */
export function createUnifiedPersonMemoryBridge(storage: UnifiedStoragePort, defaults: BridgeDefaults) {
  const { agentId, scopeFor } = legacyRouting(defaults)
  const { longTerm } = storage
  const pendingRedactions = redactionWrites.get(longTerm) ?? new Map<string, Promise<void>>()
  redactionWrites.set(longTerm, pendingRedactions)

  async function saveFact(input: PersonFactDraft): Promise<
    { saved: true; entry: LongTermMemoryEntry } | { saved: false; reason: 'redacted' }
  > {
    const subjectId = legacyId(input.subjectId, 'subject ID')
    const authorId = legacyId(input.source.authorId, 'source author ID')
    const { scene } = input.source
    if (scene.kind === 'private' && privatePeer(scene) !== authorId) throw new Error('Private fact source must be the verified peer')
    if (input.evidenceKind === 'self' && authorId !== subjectId) throw new Error('Self-reported facts require the subject as author')
    const scope = scopeFor(scene)
    const scopeKey = serializeUnifiedScopeKey(scope)
    const now = time(input.now ?? Date.now(), 'fact write time')
    const kind = categoryKinds[input.category]
    if (!Object.hasOwn(categoryKinds, input.category) || !input.text.trim()) throw new Error('Invalid person fact')
    const fact: LongTermMemoryInput = {
      scope, subjectId, kind, now, content: input.text,
      epistemic: input.evidenceKind === 'inferred' ? 'inferred' : 'reported',
      portable: input.portable === true && input.sensitivity === 'ordinary' && scene.kind === 'group' &&
        input.evidenceKind === 'self' && (kind === 'preference' || input.category === 'name') &&
        !input.relatedUserIds?.some(id => id !== subjectId),
      provenance: {
        sourceScopeKey: scopeKey,
        authorId,
        messageId: legacyId(input.source.messageId, 'source message ID'),
        excerpt: input.source.excerpt,
        occurredAt: time(input.source.at, 'fact source time'),
      },
      tags: [
        `legacy:category:${input.category}`,
        `legacy:evidence:${input.evidenceKind}`,
        `legacy:sensitivity:${input.sensitivity ?? 'personal'}`,
      ],
      ...(input.id === undefined ? {} : { id: legacyId(input.id, 'fact ID') }),
      ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
      ...(input.validUntil === undefined ? {} : { expiresAt: time(input.validUntil, 'fact expiration') }),
      ...(input.supersedes === undefined ? {} : { supersedesId: legacyId(input.supersedes, 'superseded fact ID') }),
    }
    if (fact.id !== undefined && fact.id === fact.supersedesId) throw new Error('A fact cannot supersede itself')
    for (const id of [fact.id, fact.supersedesId]) {
      if (id === undefined) continue
      const existing = await longTerm.getEntry(id)
      if ((!existing && id === fact.supersedesId) || (existing &&
        (existing.scopeKey !== scopeKey || existing.subjectId !== subjectId || existing.provenance.authorId !== authorId))) {
        throw new Error('Fact IDs must refer to the same subject, author, and scene')
      }
    }
    const people = [...new Set([subjectId, authorId])]
    const rules = (await Promise.all(people.map(id => longTerm.getRedactions(agentId, id)))).flat()
    if (isEntryRedactedByRules({ scope, scopeKey, subjectId, provenance: fact.provenance, createdAt: now }, rules)) {
      return { saved: false, reason: 'redacted' }
    }
    return { saved: true, entry: await longTerm.upsertEntry(fact) }
  }

  async function queryFacts(input: PersonFactQuery): Promise<LongTermMemoryEntry[]> {
    const viewerScope = scopeFor(input.scene)
    const subjectId = legacyId(input.subjectId, 'subject ID')
    const viewer = legacyId(input.viewerUserId, 'viewer user ID')
    const publicPrivate = input.scene.kind === 'private' && viewerScope.trustDomain === 'public'
    if (input.scene.kind === 'private' && (privatePeer(input.scene) !== viewer || (publicPrivate && viewer !== subjectId))) return []

    const now = time(input.now ?? Date.now(), 'fact query time')
    const offset = time(input.offset ?? 0, 'fact query offset')
    const limit = Math.min(50, Math.max(1, time(input.limit ?? 12, 'fact query limit')))
    const filter = {
      viewerScope, subjectId, now, kinds: PERSON_FACT_KINDS,
      includePortableCrossScope: input.localOnly !== true,
      limit: time(offset + limit, 'fact query range'),
    }
    const queryText = input.query?.trim()
    const entries = queryText
      ? (await longTerm.hybridSearch({ ...filter, queryText })).map(hit => hit.entry)
      : await longTerm.listEntries(filter)
    const viewerKey = serializeUnifiedScopeKey(viewerScope)
    const people = new Set([subjectId])
    for (const { provenance } of entries) {
      if (provenance.authorId) people.add(provenance.authorId)
    }
    const rules = (await Promise.all([...people].map(id => longTerm.getRedactions(agentId, id)))).flat()
    return entries.filter(entry =>
      entry.subjectId === subjectId &&
      canScopeReadLongTermEntry(viewerScope, entry, filter) &&
      !isEntryRedactedByRules(entry, rules) &&
      (!publicPrivate || entry.provenance.authorId === viewer) &&
      (!input.localOnly || (entry.scopeKey === viewerKey && entry.provenance.sourceScopeKey === viewerKey && !entry.portable)) &&
      (!input.portableOnly || entry.portable),
    ).slice(offset, offset + limit)
  }

  async function recordRule(input: PersonRedactionInput & { readonly scene?: PersonMemoryScene }, disabled: boolean) {
    const subjectId = legacyId(input.subjectId, 'subject ID')
    const now = time(input.now ?? Date.now(), 'redaction time')
    const scope = input.scene ? scopeFor(input.scene) : undefined
    const scopeKey = scope ? serializeUnifiedScopeKey(scope) : null
    const previous = (await longTerm.getRedactions(agentId, subjectId)).find(rule => rule.scopeKey === scopeKey)
    const rule: MemoryRedactionRule = await longTerm.recordRedaction({
      agentId, subjectId, scopeKey,
      disabled: disabled || previous?.disabled === true,
      erasedBeforeAt: Math.max(now, previous?.erasedBeforeAt ?? 0),
      updatedAt: Math.max(now, previous?.updatedAt ?? 0),
    })
    return { rule, scope, now }
  }

  // Concurrent commands through this port must preserve an existing opt-out while advancing its cutoff.
  async function writeRedaction<T>(subjectId: string, write: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([agentId, legacyId(subjectId, 'subject ID')])
    const operation = (pendingRedactions.get(key) ?? Promise.resolve()).then(write)
    const tail = operation.then(() => undefined, () => undefined)
    pendingRedactions.set(key, tail)
    try {
      return await operation
    } finally {
      if (pendingRedactions.get(key) === tail) pendingRedactions.delete(key)
    }
  }

  return {
    saveFact,
    queryFacts,
    disableUserInScene(input: PersonSceneRedactionInput) {
      return writeRedaction(input.subjectId, async () => (await recordRule(input, true)).rule)
    },
    disableUserGlobally(input: PersonRedactionInput) {
      return writeRedaction(input.subjectId, async () => (await recordRule(input, true)).rule)
    },
    async forgetUser(input: PersonRedactionInput & { readonly scene?: PersonMemoryScene }) {
      return writeRedaction(input.subjectId, async () => {
        const { rule, scope, now } = await recordRule(input, false)
        return longTerm.purgeSubject(agentId, rule.subjectId, scope, now)
      })
    },
  }
}

interface CommitmentDraft {
  readonly target: LegacyCommitmentTarget
  readonly createdBy: LegacyId
  readonly title?: string
  readonly id?: string
  readonly idempotencyKey?: string
  readonly now?: number
}

type DispatchOutcome =
  | { readonly status: 'completed'; readonly resultJson?: string; readonly nextScheduleAt?: number }
  /** A retry requires confirmation that dispatch produced no side effect. */
  | { readonly status: 'failed'; readonly reason: string; readonly retryAt?: number }
  | { readonly status: 'unknown'; readonly reason: string }

interface ClaimAndRunInput {
  readonly worker?: 'device' | 'scheduler'
  readonly leaseOwner: string
  readonly leaseDurationMs: number
  readonly limit?: number
  readonly now?: () => number
  readonly run: (record: CommitmentRecord) => Promise<DispatchOutcome>
}

/** Undated notes are discoverable in the ledger without becoming due work. */
const UNDATED_NOTE_SCHEDULE = Number.MAX_SAFE_INTEGER

export function createUnifiedCommitmentBridge(storage: UnifiedStoragePort, defaults: BridgeDefaults) {
  const { agentId, ownerIds, scopeFor } = legacyRouting(defaults)
  const { commitments } = storage

  async function create(
    input: CommitmentDraft,
    kind: CommitmentCreateInput['kind'],
    riskTier: ActionRiskTier,
    title: string,
    payload: object,
    scheduleAt?: number,
  ) {
    const target = scopeFor(input.target)
    const createdBy = legacyId(input.createdBy, 'commitment creator ID')
    if (target.trustDomain === 'owner' && !ownerIds.has(createdBy)) throw new Error('An owner commitment requires a verified owner creator')
    if (input.target.kind === 'private' && privatePeer(input.target) !== createdBy) throw new Error('A private commitment requires its verified peer')
    const now = time(input.now ?? Date.now(), 'commitment write time')
    const resolvedTitle = (input.title ?? title).trim()
    if (!resolvedTitle) throw new Error('A commitment requires a title')
    const targetKey = serializeUnifiedScopeKey(target)
    const explicitId = input.id === undefined ? undefined : legacyId(input.id, 'commitment ID')
    if (explicitId !== undefined) {
      const existingById = await commitments.get(explicitId)
      if (existingById) {
        if (existingById.agentId !== agentId || existingById.targetScopeKey !== targetKey ||
          existingById.createdBy !== createdBy || existingById.kind !== kind) {
          throw new Error('Commitment ID or idempotency key is already in use')
        }
        return { record: existingById, created: false }
      }
    }
    const result = await commitments.create({
      agentId, trustDomain: target.trustDomain, target, createdBy, kind, riskTier,
      executionClass: kind === 'deferred_action' ? 'device_deferred_action' : 'reminder',
      title: resolvedTitle, payloadJson: JSON.stringify(payload),
      scheduleAt: time(scheduleAt ?? now, 'commitment schedule'), now,
      ...(explicitId === undefined ? {} : { id: explicitId }),
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: legacyId(input.idempotencyKey, 'idempotency key') }),
    })
    if (result.record.targetScopeKey !== targetKey ||
      result.record.createdBy !== createdBy || result.record.kind !== kind) {
      throw new Error('Commitment ID or idempotency key is already in use')
    }
    return result
  }

  async function claimAndRun(input: ClaimAndRunInput) {
    const now = input.now ?? Date.now
    const { leaseOwner } = input
    const worker = input.worker ?? 'scheduler'
    if (worker !== 'scheduler' && worker !== 'device') throw new Error('Unknown bridge worker')
    const claimed = await commitments.claimDue({
      worker,
      now: now(), agentId, leaseOwner, leaseDurationMs: input.leaseDurationMs,
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    })
    const results: { id: string; status: CommitmentRecord['status'] | 'lease_lost' }[] = []
    for (const record of claimed) {
      if (record.executionClass !== (worker === 'device' ? 'device_deferred_action' : 'reminder')) continue
      const { id } = record
      const proof = createHash('sha256').update(JSON.stringify([
        id, record.targetScopeKey, record.kind, record.riskTier, record.title, record.payloadJson,
        record.idempotencyKey, record.scheduleAt, record.attempts, leaseOwner,
      ])).digest('hex')
      const executing = await commitments.beginExecution({ id, leaseOwner, preDispatchProofSha256: proof, now: now() })
      if (!executing) {
        results.push({ id, status: 'lease_lost' })
        continue
      }
      let settled: CommitmentRecord | null | undefined
      let uncertainty = 'Dispatch or outcome recording ended without a verified result'
      try {
        const outcome = await input.run(executing)
        const lease = { id, leaseOwner, now: now() }
        switch (outcome.status) {
          case 'completed':
            settled = await commitments.complete({
              ...lease,
              ...(outcome.resultJson === undefined ? {} : { resultJson: outcome.resultJson }),
              ...(outcome.nextScheduleAt === undefined ? {} : { nextScheduleAt: outcome.nextScheduleAt }),
            })
            break
          case 'failed':
            settled = await commitments.fail({
              ...lease, reason: outcome.reason,
              ...(outcome.retryAt === undefined ? {} : { retryAt: outcome.retryAt }),
            })
            break
          case 'unknown':
            uncertainty = outcome.reason
        }
      } catch {
        // A throw leaves the side effect unverified, so it follows the same path as an ambiguous result.
      }
      if (settled === undefined) {
        settled = await commitments.markUnknown({ id, leaseOwner, reason: uncertainty, now: now() })
      }
      results.push({ id, status: settled?.status ?? 'lease_lost' })
    }
    return results
  }

  return {
    async createReminder(input: CommitmentDraft & {
      readonly content: string
      readonly scheduleAt: number
      readonly reminderMessage?: string
      readonly sourceMessageId?: LegacyId
    }) {
      if (!input.content.trim()) throw new Error('A reminder requires content')
      return create(input, 'reminder', 'L1_SAFE_WRITE', input.content, {
        content: input.content, reminderMessage: input.reminderMessage, sourceMessageId: input.sourceMessageId,
      }, input.scheduleAt)
    },
    async createDelegatedNote(input: CommitmentDraft & {
      readonly content: string
      readonly dueAt?: number
      readonly ownerName?: string
      readonly sourceAt?: number
    }) {
      if (!input.content.trim()) throw new Error('A delegated note requires content')
      return create(input, 'delegated_note', 'L1_SAFE_WRITE', input.content, {
        content: input.content, ownerName: input.ownerName, dueAt: input.dueAt ?? 0, sourceAt: input.sourceAt,
      }, input.dueAt || UNDATED_NOTE_SCHEDULE)
    },
    async createDeviceAction(input: CommitmentDraft & {
      readonly target: { readonly kind: 'owner' | 'device'; readonly id: LegacyId }
      readonly action: string
      readonly params?: Readonly<Record<string, unknown>>
      /** Supplied by the trusted device capability policy. Unclassified actions require confirmation. */
      readonly riskTier?: ActionRiskTier
      readonly scheduleAt?: number
    }) {
      if (input.target.kind !== 'device' && input.target.kind !== 'owner') throw new Error('An action requires an owner or device target')
      if (!input.action.trim()) throw new Error('A device action requires a name')
      return create(input, 'deferred_action', input.riskTier ?? 'L2_CONFIRM_REQUIRED', input.action, {
        action: input.action, params: input.params ?? {},
      }, input.scheduleAt)
    },
    claimAndRun,
  }
}
