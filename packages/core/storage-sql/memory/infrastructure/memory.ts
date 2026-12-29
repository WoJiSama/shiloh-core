import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'
import type { CommitmentRecord, LongTermMemoryEntry, MemoryRedactionRule, UnifiedStoragePort,
  WorkingMessageRecord, WorkingSessionRecord } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { isDeepStrictEqual } from 'node:util'
import type { OpenLoopRecord, ShilohInnerState, ShilohJournalEntry, VibeFeedbackSample } from '../../../../plugin-sdk/contracts/livingMemory.js'
import { isEntryRedactedByRules } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createCommitments } from './commitments.js'
import { createLiving } from './living.js'
import { createLongTerm } from './longTerm.js'
import { createContext, digest, key, scoped, tables, validateId } from './shared.js'
import { createWorking } from './working.js'

export { memoryTables } from './shared.js'

/** Trusted host migration input. Each record must have been assigned to this storage owner's partition. */
export interface MemorySnapshot {
  readonly importId: string
  readonly sessions?: readonly WorkingSessionRecord[]
  readonly messages?: readonly WorkingMessageRecord[]
  readonly entries?: readonly LongTermMemoryEntry[]
  readonly redactions?: readonly MemoryRedactionRule[]
  readonly commitments?: readonly CommitmentRecord[]
  readonly openLoops?: readonly OpenLoopRecord[]
  readonly innerStates?: readonly ShilohInnerState[]
  readonly journals?: readonly ShilohJournalEntry[]
  readonly vibes?: readonly VibeFeedbackSample[]
}

function importedCommitment(commitment: CommitmentRecord): CommitmentRecord {
  const terminal = ['completed', 'failed', 'cancelled', 'unknown'].includes(commitment.status)
  const shouldFreeze = !terminal && (commitment.status === 'executing' || commitment.executionClass === 'unclassified' ||
    (commitment.status === 'claimed' && commitment.riskTier === 'L2_CONFIRM_REQUIRED'))
  const status = shouldFreeze ? 'unknown' : commitment.status === 'claimed' ? 'pending' : commitment.status
  return { ...commitment, status, leaseOwner: null, leaseUntil: null,
    failureReason: shouldFreeze ? 'migration_requires_reconciliation' : commitment.failureReason,
    version: commitment.version + (status === commitment.status ? 0 : 1) }
}

export function createSqlMemoryStorage(db: SqlDatabase, scope: DataScope) {
  const ctx = createContext(db, scope)
  const working = createWorking(ctx)
  const longTerm = createLongTerm(ctx)
  const commitments = createCommitments(ctx)
  const living = createLiving(ctx)
  type Mutation = { id: string; agentId: string; now: number; expectedVersion?: number; expectedDeletionGeneration?: number }
  const owns = (value: WorkingSessionRecord['scope'], agentId: string) =>
    value.trustDomain === 'owner' && value.ownerUserId === scope.ownerUserId && value.agentId === agentId
  type OwnerMutation = Mutation & ({ action: 'delete' } | { action: 'edit'; content: string;
    kind?: LongTermMemoryEntry['kind']; importance?: number; tags?: readonly string[] } |
    { action: 'loop'; status: 'open' | 'resolved' | 'expired'; expectedUpdatedAt?: number })
  async function mutateOwnerData(input: OwnerMutation, authorize: (tx: SqlExecutor) => Promise<void>) {
    return ctx.write(async tx => {
      const generation = await ctx.generation(tx, input.agentId)
      const missing = { outcome: 'not_found' } as const
      const conflict = { outcome: 'conflict' } as const
      if (input.action === 'loop') {
        const loop = await ctx.get<OpenLoopRecord>(tx, tables.loops, input.id)
        if (!loop || !owns(loop.scope, input.agentId) || loop.agentId !== input.agentId || loop.trustDomain !== 'owner' ||
          living.blocked(loop, await living.getRules(tx, input.agentId))) return missing
        if ((input.expectedDeletionGeneration !== undefined && input.expectedDeletionGeneration !== generation) ||
          (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== loop.updatedAt)) return conflict
        if (loop.status === input.status) return { outcome: 'loop', loop } as const
        if (loop.expiresAt <= input.now && input.status !== 'expired') return conflict
        if (loop.status === 'expired' && input.status !== 'open') return conflict
        if (loop.status === 'resolved' && input.status !== 'open') return conflict
        const next = { ...loop, status: input.status, updatedAt: Math.max(loop.updatedAt + 1, input.now) }
        await authorize(tx)
        await living.saveLoop(tx, next)
        return { outcome: 'loop', loop: next } as const
      }
      const entry = await longTerm.find(tx, input.id)
      if (!entry || !owns(entry.scope, input.agentId) || entry.status === 'redacted' ||
        isEntryRedactedByRules(entry, await longTerm.rules(tx, input.agentId))) return missing
      if ((input.expectedVersion !== undefined && input.expectedVersion !== entry.version) ||
        (input.expectedDeletionGeneration !== undefined && input.expectedDeletionGeneration !== generation)) return conflict
      if (input.action === 'edit' && (entry.status !== 'active' || (entry.expiresAt !== null && entry.expiresAt <= input.now))) return conflict
      await authorize(tx)
      if (input.action === 'delete') {
        const { excerpt: _excerpt, ...provenance } = entry.provenance
        await longTerm.save(tx, { ...entry, provenance, status: 'redacted', content: '', tags: [], embedding: null,
          embeddingModel: null, updatedAt: Math.max(entry.updatedAt, input.now), version: entry.version + 1 })
        await ctx.advanceGeneration(tx, input.agentId)
        return { outcome: 'deleted', entry } as const
      }
      const unchanged = entry.content === input.content
      const next: LongTermMemoryEntry = { ...entry, content: input.content, epistemic: 'confirmed', kind: input.kind ?? entry.kind,
        tags: input.tags ?? entry.tags, importance: input.importance ?? entry.importance, version: entry.version + 1,
        updatedAt: Math.max(entry.updatedAt, input.now), embedding: unchanged ? entry.embedding : null,
        embeddingModel: unchanged ? entry.embeddingModel : null }
      await longTerm.save(tx, next)
      return { outcome: 'edited', entry: next } as const
    }, authorize)
  }
  const store = {
    dialect: db.dialect,
    working: working.store,
    longTerm: longTerm.store,
    commitments: commitments.store,
    living: living.store,
    redactSubject: (input: Parameters<NonNullable<UnifiedStoragePort['redactSubject']>>[0]) => ctx.write(async sql => {
      const scene = input.scope ? ctx.scene(input.scope) : undefined
      if (scene && scene.scope.agentId !== input.agentId) throw new Error('Redaction scene belongs to another agent')
      const scopeKey = scene?.scopeKey ?? null
      const { redactedEntries } = await longTerm.purge(sql, input.agentId, input.subjectId, scopeKey, input.now, input.disabled ?? true)
      const { deletedCount } = await living.purge(sql, input.agentId, input.subjectId, scopeKey)
      const sourceMessages = new Set((await ctx.rows<WorkingMessageRecord>(sql, tables.messages, ' AND agent_id = ?', [digest(input.agentId)]))
        .map(row => row.value).filter(value => value.senderId === input.subjectId && (scopeKey === null || value.scopeKey === scopeKey))
        .map(value => value.id))
      for (const { value } of await ctx.rows<VibeFeedbackSample>(sql, tables.vibes, ' AND agent_id = ?', [digest(input.agentId)])) {
        if (value.sourceMessageId !== undefined && sourceMessages.has(value.sourceMessageId)) await ctx.remove(sql, tables.vibes, value.id)
      }
      const { deletedMessages } = await working.purge(sql, input.agentId, input.subjectId, scopeKey)
      const { cancelled } = await commitments.purge(sql, input.agentId, input.subjectId, scopeKey, input.now)
      return { longTermRedacted: redactedEntries, openLoopsDeleted: deletedCount, workingPurged: deletedMessages, commitmentsCancelled: cancelled }
    }),
    health: () => ctx.read(async sql => {
      async function count(table: string, state?: string) {
        const result = await sql.one<{ total_no: number }>('SELECT COUNT(*) AS total_no FROM ' + table + ' WHERE ' +
          scoped + (state === undefined ? '' : ' AND record_state = ?'), state === undefined ? ctx.partition : [...ctx.partition, state])
        return Number(result?.total_no ?? 0)
      }
      const schema = await sql.one<{ schema_no: number }>('SELECT schema_no FROM shiloh_schema_versions ORDER BY schema_no DESC LIMIT 1')
      return { ok: true, dialect: db.dialect, schemaVersion: Number(schema?.schema_no ?? 0),
        workingMessages: await count(tables.messages), longTermActiveEntries: await count(tables.entries, 'active'),
        pendingCommitments: await count(tables.commitments, 'pending'), unknownCommitments: await count(tables.commitments, 'unknown') }
    }),
    close: () => db.close(),
  } satisfies UnifiedStoragePort

  /**
   * Imports a frozen snapshot atomically. The import ID and digest form a retry ledger.
   * Claims and active dispatches lose their lease during handoff. Dispatched work is marked unknown.
   */
  async function importSnapshot(snapshot: MemorySnapshot): Promise<{ imported: boolean }> {
    validateId(snapshot.importId)
    const fingerprint = digest(JSON.stringify(snapshot))
    return ctx.write(async sql => {
      const existing = await ctx.get<string>(sql, tables.imports, snapshot.importId)
      if (existing !== null) {
        if (existing !== fingerprint) throw new Error('Memory snapshot import ID was reused with different content')
        return { imported: false }
      }
      const insert = async (table: Parameters<typeof ctx.get>[1], id: string) => {
        validateId(id)
        if (await ctx.get(sql, table, id) !== null) throw new Error('Memory snapshot conflicts with an existing ' + table + ' record')
      }
      const verifyScene = (value: { readonly scope: WorkingSessionRecord['scope']; readonly scopeKey: string }) => {
        const target = ctx.scene(value.scope)
        if (target.scopeKey !== value.scopeKey) throw new Error('Memory snapshot contains an invalid scene key')
        return target
      }
      const agents = new Set<string>()
      const fencedAgents = new Set<string>()
      for (const rule of snapshot.redactions ?? []) {
        const existingRule = await ctx.get<MemoryRedactionRule>(sql, tables.rules, ctx.ruleId(rule.agentId, rule.subjectId, rule.scopeKey))
        if (existingRule) throw new Error('Memory snapshot conflicts with an existing redaction rule')
        // Existing data would require an erasure cascade; require the affected agent to be new in this partition.
        if ((await ctx.rows(sql, tables.entries, ' AND agent_id = ?', [digest(rule.agentId)])).length ||
          (await ctx.rows(sql, tables.messages, ' AND agent_id = ?', [digest(rule.agentId)])).length) {
          throw new Error('Memory snapshot redaction conflicts with existing agent data')
        }
        await longTerm.saveRule(sql, rule)
        agents.add(rule.agentId)
        fencedAgents.add(rule.agentId)
      }
      const sessions = new Map<string, WorkingSessionRecord>()
      const byAgent = new Map<string, readonly MemoryRedactionRule[]>()
      const rules = async (agentId: string) => {
        if (!byAgent.has(agentId)) byAgent.set(agentId, await longTerm.rules(sql, agentId))
        return byAgent.get(agentId)!
      }
      for (const session of snapshot.sessions ?? []) {
        const target = verifyScene(session)
        await insert(tables.sessions, target.sceneId)
        if ((await rules(session.scope.agentId)).some(rule => rule.scopeKey === null || rule.scopeKey === session.scopeKey)
          && (session.activeSummary || session.summaryThroughSeq)) throw new Error('Memory snapshot contains a summary affected by redaction')
        await working.saveSession(sql, session)
        sessions.set(target.sceneId, session)
        agents.add(session.scope.agentId)
      }
      const sequences = new Set<string>()
      for (const record of snapshot.messages ?? []) {
        const target = verifyScene(record)
        const session = sessions.get(target.sceneId)
        if (!session || !Number.isSafeInteger(record.seq) || record.seq <= 0 || record.seq > session.lastSeq) throw new Error('Memory snapshot message has invalid sequence')
        const sequenceKey = key(record.scopeKey, String(record.seq))
        if (sequences.has(sequenceKey)) throw new Error('Memory snapshot contains duplicate message sequences')
        sequences.add(sequenceKey)
        const restrictions = await rules(record.scope.agentId)
        if (restrictions.some(rule => rule.subjectId === record.senderId &&
          (rule.scopeKey === null || rule.scopeKey === record.scopeKey) && (rule.disabled || rule.erasedBeforeAt >= record.createdAt))) {
          throw new Error('Memory snapshot contains a redacted message')
        }
        agents.add(record.scope.agentId)
      }
      await working.insertMessages(sql, snapshot.messages ?? [])
      for (const entry of snapshot.entries ?? []) {
        const target = verifyScene(entry)
        await insert(tables.entries, entry.id)
        if ((target.scope.trustDomain === 'public' || target.scope.ownerUserId !== undefined) && entry.provenance.sourceScopeKey !== entry.scopeKey) {
          throw new Error('Memory snapshot contains cross-scene provenance')
        }
        if (entry.status === 'redacted') {
          if (entry.content || entry.tags.length || entry.embedding !== null || entry.embeddingModel !== null || entry.provenance.excerpt !== undefined) {
            throw new Error('Memory snapshot contains unscrubbed redacted content')
          }
        } else if (isEntryRedactedByRules(entry, await rules(entry.scope.agentId))) {
          throw new Error('Memory snapshot contains a redacted entry')
        }
        await longTerm.save(sql, entry)
        agents.add(entry.scope.agentId)
      }
      for (const commitment of snapshot.commitments ?? []) {
        const target = verifyScene({ scope: commitment.target, scopeKey: commitment.targetScopeKey })
        if (target.scope.agentId !== commitment.agentId || target.scope.trustDomain !== commitment.trustDomain) {
          throw new Error('Memory snapshot contains a commitment scene mismatch')
        }
        await insert(tables.commitments, commitment.id)
        const routeValid = commitment.kind !== 'deferred_action' ? commitment.executionClass === 'reminder'
          : commitment.executionClass !== 'reminder'
        if (!routeValid) throw new Error('Memory snapshot contains invalid commitment routing')
        await commitments.save(sql, importedCommitment(commitment))
        agents.add(commitment.agentId)
      }
      for (const loop of snapshot.openLoops ?? []) {
        const target = verifyScene(loop)
        if (loop.agentId !== target.scope.agentId || loop.trustDomain !== target.scope.trustDomain ||
          living.blocked(loop, await living.getRules(sql, loop.agentId))) throw new Error('Memory snapshot contains an invalid or redacted open loop')
        await insert(tables.loops, loop.id)
        await living.saveLoop(sql, loop)
        agents.add(loop.agentId)
      }
      for (const state of snapshot.innerStates ?? []) {
        await insert(tables.inner, digest(state.agentId))
        await living.saveInner(sql, state)
        agents.add(state.agentId)
      }
      for (const journal of snapshot.journals ?? []) {
        validateId(journal.id)
        await insert(tables.journal, key(journal.agentId, journal.dayKey))
        await living.saveJournal(sql, journal)
        agents.add(journal.agentId)
      }
      for (const vibe of snapshot.vibes ?? []) {
        await insert(tables.vibes, vibe.id)
        await living.saveVibe(sql, vibe)
        agents.add(vibe.agentId)
      }
      for (const agent of agents) {
        if (fencedAgents.has(agent) || await ctx.generation(sql, agent) === 0) await ctx.advanceGeneration(sql, agent)
      }
      await ctx.put(sql, tables.imports, snapshot.importId, fingerprint)
      return { imported: true }
    })
  }
  async function verifySnapshot(snapshot: MemorySnapshot): Promise<boolean> {
    validateId(snapshot.importId)
    return ctx.read(async sql => {
      if (await ctx.get<string>(sql, tables.imports, snapshot.importId) !== digest(JSON.stringify(snapshot))) return false
      async function matches<T>(table: Parameters<typeof ctx.rows>[1], expected: readonly T[] | undefined,
        id: (item: T) => string, map: (value: T) => unknown = value => value) {
        if (!expected?.length) return true
        const actual = new Map((await ctx.rows(sql, table)).map(row => [row.id, row.value]))
        return expected.every(value => isDeepStrictEqual(actual.get(id(value)), map(value)))
      }
      const entries = new Map((await ctx.rows<{ entry: LongTermMemoryEntry }>(sql, tables.entries)).map(row => [row.id, row.value.entry]))
      return (snapshot.entries ?? []).every(entry => isDeepStrictEqual(entries.get(entry.id), entry)) &&
        await matches(tables.sessions, snapshot.sessions, value => digest(value.scopeKey)) &&
        await matches(tables.messages, snapshot.messages, value => value.id) &&
        await matches(tables.rules, snapshot.redactions, value => ctx.ruleId(value.agentId, value.subjectId, value.scopeKey)) &&
        await matches(tables.commitments, snapshot.commitments, value => value.id, importedCommitment) &&
        await matches(tables.loops, snapshot.openLoops, value => value.id) &&
        await matches(tables.journal, snapshot.journals, value => key(value.agentId, value.dayKey)) &&
        await matches(tables.vibes, snapshot.vibes, value => value.id) &&
        await matches(tables.inner, snapshot.innerStates, value => digest(value.agentId))
    })
  }
  return { ...store, importSnapshot, verifySnapshot, mutateOwnerData }
}
export const createSqlUnifiedStorage = createSqlMemoryStorage
