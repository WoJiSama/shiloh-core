import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  CommitmentRecord,
  LongTermMemoryEntry,
  MemoryRedactionRule,
  UnifiedScopeKey,
  UnifiedStoragePort,
  WorkingMessageRecord,
} from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  canScopeReadLongTermEntry,
  isEntryRedactedByRules,
  serializeUnifiedScopeKey,
} from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import {
  createUnifiedCommitmentBridge,
  createUnifiedPersonMemoryBridge,
  toUnifiedScopeKeyFromLegacy,
} from '../../packages/core/storage-sqlite/storage/infrastructure/unifiedStorageAdapters.js'

function fakeUnifiedStorage() {
  const messages = new Map<string, WorkingMessageRecord>()
  const memories = new Map<string, LongTermMemoryEntry>()
  const rules = new Map<string, MemoryRedactionRule>()
  const jobs = new Map<string, CommitmentRecord>()
  const events: string[] = []
  const unused = async () => { throw new Error('Operation unused by the bridge and importer tests') }

  function updateJob(job: CommitmentRecord, now: number, change: Partial<CommitmentRecord>): CommitmentRecord {
    const updated = { ...job, ...change, updatedAt: now, version: job.version + 1 }
    jobs.set(job.id, updated)
    return updated
  }
  function leasedJob(id: string, owner: string, status: CommitmentRecord['status'], now: number) {
    const job = jobs.get(id)
    return job?.status === status && job.leaseOwner === owner && (job.leaseUntil ?? 0) > now ? job : undefined
  }
  const released = { leaseOwner: null, leaseUntil: null }

  const storage: UnifiedStoragePort = {
    dialect: 'sqlite',
    async health() {
      return {
        ok: true, dialect: 'sqlite', schemaVersion: 1, workingMessages: messages.size,
        longTermActiveEntries: [...memories.values()].filter(row => row.status === 'active').length,
        pendingCommitments: [...jobs.values()].filter(row => row.status === 'pending').length,
        unknownCommitments: [...jobs.values()].filter(row => row.status === 'unknown').length,
      }
    },
    async close() { events.push('close') },
    working: {
      async appendMessage(input) {
        const scopeKey = serializeUnifiedScopeKey(input.scope)
        const existing = messages.get(input.id ?? '') ?? [...messages.values()].find(row =>
          row.scopeKey === scopeKey && input.platformMessageId !== undefined && row.platformMessageId === input.platformMessageId,
        )
        if (existing) return { record: existing, inserted: false }
        const seq = Math.max(0, ...[...messages.values()].filter(row => row.scopeKey === scopeKey).map(row => row.seq)) + 1
        const record: WorkingMessageRecord = {
          ...input, id: input.id ?? `message-${messages.size + 1}`, scopeKey, seq, recalledAt: null,
          platformMessageId: input.platformMessageId ?? null, replyToMessageId: input.replyToMessageId ?? null,
          attachmentsJson: input.attachmentsJson ?? null, expiresAt: input.expiresAt ?? null,
        }
        events.push(`append:${record.id}`)
        messages.set(record.id, record)
        return { record, inserted: true }
      },
      async listRecentMessages(scope, options) {
        const scopeKey = serializeUnifiedScopeKey(scope)
        return [...messages.values()].filter(row => row.scopeKey === scopeKey &&
          (options?.beforeSeq === undefined || row.seq < options.beforeSeq) &&
          (options?.includeRecalled || row.recalledAt === null) &&
          (row.expiresAt === null || row.expiresAt > (options?.now ?? Date.now())),
        ).sort((a, b) => b.seq - a.seq).slice(0, options?.limit)
      },
      markRecalled: unused,
      getSession: unused,
      saveSummary: unused,
      pruneExpired: unused,
      purgeScope: unused,
      purgeSubject: unused,
    },
    longTerm: {
      async upsertEntry(input) {
        const { now, ...fields } = input
        const id = input.id ?? `memory-${memories.size + 1}`
        const previous = memories.get(id)
        const record: LongTermMemoryEntry = {
          ...fields, id, scopeKey: serializeUnifiedScopeKey(input.scope), status: 'active',
          subjectId: input.subjectId ?? null, portable: input.portable ?? false,
          confidence: input.confidence ?? 0.8, importance: input.importance ?? 0.5,
          supersedesId: input.supersedesId ?? null, tags: input.tags ?? [], embedding: input.embedding ?? null,
          embeddingModel: input.embeddingModel ?? null, expiresAt: input.expiresAt ?? null,
          createdAt: previous?.createdAt ?? now, updatedAt: now, lastAccessedAt: null, version: (previous?.version ?? 0) + 1,
        }
        events.push(`upsert:${id}`)
        if (isEntryRedactedByRules(record, [...rules.values()])) throw new Error('The memory is redacted')
        memories.set(id, record)
        return record
      },
      async getEntry(id) { return memories.get(id) ?? null },
      async listEntries(filter) {
        return [...memories.values()].filter(row =>
          canScopeReadLongTermEntry(filter.viewerScope, row, filter) &&
          !isEntryRedactedByRules(row, [...rules.values()]) &&
          (filter.subjectId === undefined || row.subjectId === filter.subjectId) &&
          (filter.kinds === undefined || filter.kinds.includes(row.kind)),
        ).slice(0, filter.limit)
      },
      async hybridSearch(query) {
        const entries = await storage.longTerm.listEntries(query)
        return entries.filter(entry => entry.content.includes(query.queryText)).map(entry => ({
          entry, bm25Score: 1, vectorScore: 0, rrfScore: 1,
        }))
      },
      async recordRedaction(rule) {
        const key = JSON.stringify([rule.agentId, rule.subjectId, rule.scopeKey])
        events.push(`redact:${rule.subjectId}`)
        rules.set(key, rule)
        return rule
      },
      async getRedactions(agentId, subjectId) {
        return [...rules.values()].filter(rule => rule.agentId === agentId && (subjectId === undefined || rule.subjectId === subjectId))
      },
      async purgeSubject(agentId, subjectId, scope, now = Date.now()) {
        const rule: MemoryRedactionRule = {
          agentId, subjectId, scopeKey: scope ? serializeUnifiedScopeKey(scope) : null,
          disabled: false, erasedBeforeAt: now, updatedAt: now,
        }
        let redactedEntries = 0
        events.push(`purge:${subjectId}`)
        for (const row of memories.values()) {
          if (row.status === 'redacted' || !isEntryRedactedByRules(row, [rule])) continue
          memories.set(row.id, { ...row, status: 'redacted', content: '', updatedAt: now, version: row.version + 1 })
          redactedEntries++
        }
        return { redactedEntries }
      },
      applyRetention: unused,
    },
    commitments: {
      async create(input) {
        const existing = jobs.get(input.id ?? '') ?? [...jobs.values()].find(job =>
          input.idempotencyKey !== undefined && job.agentId === input.agentId && job.idempotencyKey === input.idempotencyKey,
        )
        if (existing) return { record: existing, created: false }
        const { now, ...fields } = input
        const record: CommitmentRecord = {
          ...fields, executionClass: input.executionClass ?? 'reminder', id: input.id ?? `job-${jobs.size + 1}`, targetScopeKey: serializeUnifiedScopeKey(input.target),
          status: input.riskTier === 'L2_CONFIRM_REQUIRED' ? 'awaiting_approval' : 'pending',
          idempotencyKey: input.idempotencyKey ?? null, cronExpr: input.cronExpr ?? null,
          ...released, preDispatchProofSha256: null, resultJson: null, failureReason: null,
          attempts: 0, maxAttempts: input.maxAttempts ?? 3, version: 1, createdAt: now, updatedAt: now,
        }
        events.push(`create:${record.id}`)
        jobs.set(record.id, record)
        return { record, created: true }
      },
      async get(id) { return jobs.get(id) ?? null },
      async claimDue(input) {
        const due = [...jobs.values()].filter(job => job.executionClass === (input.worker === 'device' ? 'device_deferred_action' : 'reminder') && job.status === 'pending' && job.scheduleAt <= input.now &&
          job.attempts < job.maxAttempts && (input.agentId === undefined || job.agentId === input.agentId),
        ).sort((a, b) => a.scheduleAt - b.scheduleAt).slice(0, input.limit)
        return due.map(job => {
          events.push(`claim:${job.id}`)
          return updateJob(job, input.now, {
            status: 'claimed', leaseOwner: input.leaseOwner, leaseUntil: input.now + input.leaseDurationMs, attempts: job.attempts + 1,
          })
        })
      },
      async beginExecution(input) {
        const job = leasedJob(input.id, input.leaseOwner, 'claimed', input.now)
        if (!job) return null
        assert.match(input.preDispatchProofSha256, /^[0-9a-f]{64}$/u)
        events.push(`begin:${job.id}`)
        return updateJob(job, input.now, { status: 'executing', preDispatchProofSha256: input.preDispatchProofSha256 })
      },
      async complete(input) {
        const job = leasedJob(input.id, input.leaseOwner, 'executing', input.now)
        if (!job) return null
        events.push(`complete:${job.id}`)
        return updateJob(job, input.now, {
          ...released, status: input.nextScheduleAt === undefined ? 'completed' : 'pending',
          scheduleAt: input.nextScheduleAt ?? job.scheduleAt, resultJson: input.resultJson ?? null,
        })
      },
      async fail(input) {
        const job = leasedJob(input.id, input.leaseOwner, 'executing', input.now)
        if (!job) return null
        events.push(`fail:${job.id}`)
        const retry = input.retryAt !== undefined && job.attempts < job.maxAttempts
        return updateJob(job, input.now, {
          ...released, status: retry ? 'pending' : 'failed',
          scheduleAt: retry ? input.retryAt! : job.scheduleAt, failureReason: input.reason,
        })
      },
      async markUnknown(input) {
        const job = jobs.get(input.id)
        if (job?.status !== 'executing' || (input.leaseOwner !== undefined && job.leaseOwner !== input.leaseOwner)) return null
        events.push(`unknown:${job.id}`)
        return updateJob(job, input.now, { ...released, status: 'unknown', failureReason: input.reason })
      },
      async approve(id, now) {
        const job = jobs.get(id)
        return job?.status === 'awaiting_approval' ? updateJob(job, now, { status: 'pending' }) : null
      },
      list: unused,
      renewLease: unused,
      approveAndClaim: unused, reconcile: unused,
      reapExpiredLeases: unused,
      reject: unused,
      cancel: unused,
      purgeSubject: unused,
    },
  }
  return { storage, events }
}

const defaults = { agentId: 'agent-1', ownerUserIds: ['owner-1'] }
const groupA = { kind: 'group', id: 'group/A' } as const
const groupB = { kind: 'group', id: 'group/B' } as const
const ownerDm = { kind: 'private', id: 'conversation-1', peerId: 'owner-1' } as const
const publicDm = { kind: 'private', id: 'member-1' } as const
const scopeA = toUnifiedScopeKeyFromLegacy({ ...defaults, trustDomain: 'public', sceneKind: 'group', sceneId: groupA.id })
const scopeB = { ...scopeA, scopeId: groupB.id }
function fact(id: string, scene: typeof groupA | typeof groupB | typeof ownerDm | typeof publicDm, subjectId = 'member-1', at = 10) {
  return {
    id, subjectId, text: id, now: at, category: 'fact' as const, evidenceKind: 'reported' as const,
    source: { scene, authorId: subjectId, messageId: `source-${id}`, at, excerpt: id },
  }
}

test('legacy scope addresses retain their kind, domain and canonical identity', () => {
  assert.deepEqual(toUnifiedScopeKeyFromLegacy({
    agentId: ' persona:a ', trustDomain: 'public', sceneKind: 'group', sceneId: 123456,
  }), { agentId: 'persona:a', trustDomain: 'public', scopeKind: 'group', scopeId: '123456' })
  const valid = { agentId: 'persona:a', trustDomain: 'owner', sceneKind: 'device', sceneId: 'NAS:home' } as const
  assert.equal(serializeUnifiedScopeKey(toUnifiedScopeKeyFromLegacy(valid)), 'owner:persona%3Aa:device:NAS%3Ahome')
  assert.throws(() => toUnifiedScopeKeyFromLegacy({ ...valid, trustDomain: 'public' }), /Public trustDomain/)
  assert.throws(() => toUnifiedScopeKeyFromLegacy({ ...valid, sceneId: 'bad\u0000id' }), /sceneId/)
  assert.throws(() => toUnifiedScopeKeyFromLegacy({ ...valid, sceneId: Number.MAX_SAFE_INTEGER + 1 }), /sceneId/)
  assert.throws(() => toUnifiedScopeKeyFromLegacy({ ...valid, agentId: ' ' }), /agentId/)
})

test('person facts route by verified private peer and keep public reads out of the owner domain', async () => {
  const { storage } = fakeUnifiedStorage()
  const bridge = createUnifiedPersonMemoryBridge(storage, defaults)
  const secret = await bridge.saveFact({ ...fact('private preference', ownerDm, 'owner-1'), category: 'preference' })
  assert.ok(secret.saved)
  assert.equal(secret.entry.kind, 'preference')
  assert.equal(secret.entry.scope.trustDomain, 'owner')
  const publicFact = await bridge.saveFact({ ...fact('group relationship', groupA, 'owner-1'), category: 'relationship' })
  assert.ok(publicFact.saved)
  assert.equal(publicFact.entry.kind, 'relationship')
  assert.equal(publicFact.entry.scope.trustDomain, 'public')
  const ordinary = await bridge.saveFact(fact('ordinary private', publicDm))
  assert.ok(ordinary.saved)
  assert.equal(ordinary.entry.scope.trustDomain, 'public')

  const query = { subjectId: 'owner-1', viewerUserId: 'owner-1', now: 20 }
  assert.deepEqual((await bridge.queryFacts({ ...query, scene: groupA })).map(row => row.id), ['group relationship'])
  assert.deepEqual((await bridge.queryFacts({ ...query, scene: ownerDm, query: 'private' })).map(row => row.id), ['private preference'])
  assert.equal((await bridge.queryFacts({ ...query, scene: ownerDm })).length, 2)
  assert.deepEqual(await bridge.queryFacts({ ...query, scene: ownerDm, viewerUserId: 'member-1' }), [])
  assert.deepEqual(await bridge.queryFacts({ ...query, scene: publicDm, viewerUserId: 'member-1' }), [])
  const otherAgent = createUnifiedPersonMemoryBridge(storage, { ...defaults, agentId: 'another-agent' })
  assert.deepEqual(await otherAgent.queryFacts({ ...query, scene: ownerDm }), [])
  await assert.rejects(bridge.saveFact(fact('fake owner source', ownerDm)), /verified peer/)
  await assert.rejects(bridge.saveFact(fact('private preference', groupA, 'owner-1')), /same subject, author, and scene/)
})

test('scene redactions hide facts and source authors in one group while a global disable spans groups', async () => {
  const { storage } = fakeUnifiedStorage()
  const bridge = createUnifiedPersonMemoryBridge(storage, defaults)
  await bridge.saveFact({
    ...fact('portable from A', groupA), category: 'name', evidenceKind: 'self', sensitivity: 'ordinary', portable: true,
  })
  await bridge.saveFact(fact('from B', groupB))
  const authoredByMember = fact('about someone else', groupA, 'member-2')
  await bridge.saveFact({ ...authoredByMember, source: { ...authoredByMember.source, authorId: 'member-1' } })
  const query = { subjectId: 'member-1', viewerUserId: 'member-2', now: 20 }
  assert.deepEqual((await bridge.queryFacts({ ...query, scene: groupB })).map(row => row.id), ['from B'])
  assert.equal((await bridge.disableUserInScene({ subjectId: 'member-1', scene: groupA, now: 15 })).scopeKey, serializeUnifiedScopeKey(scopeA))
  assert.deepEqual(await bridge.queryFacts({ ...query, scene: groupA }), [])
  assert.deepEqual(await bridge.queryFacts({ ...query, subjectId: 'member-2', scene: groupA }), [])
  assert.deepEqual((await bridge.queryFacts({ ...query, scene: groupB })).map(row => row.id), ['from B'])
  assert.deepEqual(await bridge.saveFact(fact('new in A', groupA, 'member-1', 21)), { saved: false, reason: 'redacted' })
  assert.equal((await bridge.saveFact(fact('new in B', groupB, 'member-1', 21))).saved, true)
  assert.equal((await bridge.disableUserGlobally({ subjectId: 'member-1', now: 22 })).scopeKey, null)
  assert.deepEqual(await bridge.queryFacts({ ...query, scene: groupB, now: 23 }), [])
  assert.deepEqual(await bridge.saveFact(fact('after opt-out', publicDm, 'member-1', 24)), { saved: false, reason: 'redacted' })
})

test('global forget records a cutoff before purge, rejects backfill, and allows new facts', async () => {
  const { storage, events } = fakeUnifiedStorage()
  const bridge = createUnifiedPersonMemoryBridge(storage, defaults)
  await bridge.saveFact(fact('old-a', groupA))
  await bridge.saveFact(fact('old-b', groupB))
  assert.deepEqual(await bridge.forgetUser({ subjectId: 'member-1', now: 25 }), { redactedEntries: 2 })
  assert.deepEqual(events.slice(-2), ['redact:member-1', 'purge:member-1'])
  assert.deepEqual(await bridge.saveFact({ ...fact('late extraction', groupA), now: 30 }), { saved: false, reason: 'redacted' })
  assert.equal((await bridge.saveFact(fact('fresh', groupA, 'member-1', 31))).saved, true)
  assert.deepEqual((await bridge.queryFacts({ subjectId: 'member-1', viewerUserId: 'member-1', scene: groupA, now: 32 }))
    .map(row => row.id), ['fresh'])
})

test('a concurrent forget preserves the opt-out recorded through another bridge on the same port', async () => {
  const { storage } = fakeUnifiedStorage()
  const first = createUnifiedPersonMemoryBridge(storage, defaults)
  const second = createUnifiedPersonMemoryBridge(storage, defaults)
  await Promise.all([
    first.disableUserGlobally({ subjectId: 'member-1', now: 20 }),
    second.forgetUser({ subjectId: 'member-1', now: 25 }),
  ])
  assert.deepEqual(await storage.longTerm.getRedactions(defaults.agentId, 'member-1'), [{
    agentId: defaults.agentId, subjectId: 'member-1', scopeKey: null, disabled: true, erasedBeforeAt: 25, updatedAt: 25,
  }])
  assert.deepEqual(await first.saveFact(fact('after concurrent commands', groupA, 'member-1', 26)), {
    saved: false, reason: 'redacted',
  })
})

test('commitment bridges retain group, channel, private, owner and device targets', async () => {
  const { storage } = fakeUnifiedStorage()
  const bridge = createUnifiedCommitmentBridge(storage, defaults)
  const shared = { content: 'check the schedule', scheduleAt: 100, now: 10 }
  const group = (await bridge.createReminder({ ...shared, target: groupA, createdBy: 'owner-1' })).record
  const channel = (await bridge.createReminder({ ...shared, target: { kind: 'channel', id: 'chat:channel' }, createdBy: 'member-1' })).record
  const dm = (await bridge.createReminder({ ...shared, target: publicDm, createdBy: 'member-1' })).record
  const owner = (await bridge.createReminder({ ...shared, target: ownerDm, createdBy: 'owner-1' })).record
  assert.deepEqual([group, channel, dm, owner].map(row => [row.target.scopeKind, row.trustDomain]), [
    ['group', 'public'], ['channel', 'public'], ['private', 'public'], ['private', 'owner'],
  ])
  const note = (await bridge.createDelegatedNote({ target: groupA, createdBy: 'member-1', content: 'verbatim note', now: 10 })).record
  assert.equal(note.kind, 'delegated_note')
  assert.equal(JSON.parse(note.payloadJson).content, 'verbatim note')
  assert.equal(note.scheduleAt, Number.MAX_SAFE_INTEGER)
  const ownerAction = (await bridge.createDeviceAction({
    target: { kind: 'owner', id: 'owner-1' }, createdBy: 'owner-1', action: 'read_status', riskTier: 'L0_READ', now: 10,
  })).record
  assert.equal(ownerAction.target.scopeKind, 'owner')
  assert.equal(ownerAction.status, 'pending')
  const device = (await bridge.createDeviceAction({
    target: { kind: 'device', id: 'node:nas' }, createdBy: 'owner-1', action: 'change_settings', now: 10,
  })).record
  assert.equal(device.target.scopeKind, 'device')
  assert.equal(device.trustDomain, 'owner')
  assert.equal(device.riskTier, 'L2_CONFIRM_REQUIRED')
  assert.equal(device.status, 'awaiting_approval')
  await assert.rejects(bridge.createDeviceAction({
    target: { kind: 'device', id: device.target.scopeId },
    createdBy: 'member-1', action: 'change_settings',
  }), /verified owner/)
})

test('commitment collisions expose records only to the original creator in the original scene', async () => {
  const { storage } = fakeUnifiedStorage()
  const bridge = createUnifiedCommitmentBridge(storage, defaults)
  const reminder = {
    target: ownerDm, createdBy: 'owner-1', id: 'owner-reminder', idempotencyKey: 'event-1',
    content: 'owner reminder content', scheduleAt: 100, now: 10,
  }
  const { record } = await bridge.createReminder(reminder)
  assert.deepEqual(await bridge.createReminder(reminder), { created: false, record })
  await assert.rejects(bridge.createReminder({ ...reminder, target: groupA }), /already in use/)
  await assert.rejects(bridge.createReminder({
    ...reminder, id: 'another-id', target: groupB, createdBy: 'member-1',
  }), /already in use/)

  const note = { target: groupA, createdBy: 'member-1', content: 'own note', idempotencyKey: 'note-1', now: 10 }
  await bridge.createDelegatedNote(note)
  await assert.rejects(bridge.createDelegatedNote({ ...note, createdBy: 'member-2' }), /already in use/)
})

test('L2 waits for approval and an ambiguous dispatch becomes unknown after proof is persisted', async () => {
  const { storage, events } = fakeUnifiedStorage()
  const bridge = createUnifiedCommitmentBridge(storage, defaults)
  const { record } = await bridge.createDeviceAction({
    id: 'l2-action', target: { kind: 'device', id: 'node-1' }, createdBy: 'owner-1', action: 'change_settings', now: 100,
  })
  const worker = { worker: 'device' as const, leaseOwner: 'worker-1', leaseDurationMs: 50, now: () => 110 }
  const unexpected = async (): Promise<never> => assert.fail('The commitment must stay unclaimed')
  assert.deepEqual(await bridge.claimAndRun({ ...worker, run: unexpected }), [])
  assert.equal((await storage.commitments.approve(record.id, 105))?.status, 'pending')

  assert.deepEqual(await bridge.claimAndRun({
    ...worker,
    async run(executing) {
      assert.equal(executing.status, 'executing')
      const persisted = await storage.commitments.get(executing.id)
      assert.match(persisted?.preDispatchProofSha256 ?? '', /^[a-f0-9]{64}$/u)
      assert.equal(persisted?.preDispatchProofSha256, executing.preDispatchProofSha256)
      events.push(`dispatch:${executing.id}`)
      throw new Error('Connection ended after dispatch')
    },
  }), [{ id: record.id, status: 'unknown' }])
  assert.deepEqual(events, ['create:l2-action', 'claim:l2-action', 'begin:l2-action', 'dispatch:l2-action', 'unknown:l2-action'])
  assert.deepEqual(await bridge.claimAndRun({ ...worker, now: () => 500, run: unexpected }), [])
  assert.equal((await storage.commitments.get(record.id))?.attempts, 1)
})

test('workers settle explicit failure and success, and skip dispatch when begin loses the lease', async () => {
  const { storage, events } = fakeUnifiedStorage()
  const bridge = createUnifiedCommitmentBridge(storage, defaults)
  const shared = { target: groupA, createdBy: 'member-1', content: 'check', now: 50, scheduleAt: 100 }
  await bridge.createReminder({ ...shared, id: 'ok' })
  await bridge.createReminder({ ...shared, id: 'safe-retry' })
  let clock = 100
  const worker = { leaseOwner: 'worker', leaseDurationMs: 10, now: () => clock }
  assert.deepEqual(await bridge.claimAndRun({
    ...worker,
    async run(row) {
      clock++
      return row.id === 'ok'
        ? { status: 'completed', resultJson: '{"sent":true}' }
        : { status: 'failed', reason: 'Dispatcher declined before sending', retryAt: 150 }
    },
  }), [{ id: 'ok', status: 'completed' }, { id: 'safe-retry', status: 'pending' }])
  assert.equal((await storage.commitments.get('ok'))?.updatedAt, 101)
  assert.equal((await storage.commitments.get('safe-retry'))?.scheduleAt, 150)
  clock = 150
  const firstProof = (await storage.commitments.get('safe-retry'))?.preDispatchProofSha256
  assert.deepEqual(await bridge.claimAndRun({
    ...worker,
    async run(row) {
      assert.notEqual(row.preDispatchProofSha256, firstProof)
      return { status: 'completed' }
    },
  }), [{ id: 'safe-retry', status: 'completed' }])
  await bridge.createReminder({ ...shared, id: 'expired-claim' })
  const lostLease = createUnifiedCommitmentBridge({
    ...storage, commitments: { ...storage.commitments, async beginExecution() { return null } },
  }, defaults)
  assert.deepEqual(await lostLease.claimAndRun({
    ...worker,
    async run() { return assert.fail('Dispatch requires an executing lease') },
  }), [{ id: 'expired-claim', status: 'lease_lost' }])
  assert.ok(events.indexOf('begin:ok') < events.indexOf('complete:ok'))
  assert.ok(events.indexOf('begin:safe-retry') < events.indexOf('fail:safe-retry'))
})
