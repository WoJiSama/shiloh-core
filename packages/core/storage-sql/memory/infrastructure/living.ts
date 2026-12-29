import { randomUUID } from 'node:crypto'
import type { SqlExecutor } from '../../../contracts/persistence.js'
import type { LivingMemoryStore, OpenLoopRecord, OpenLoopStatus, ShilohInnerState,
  ShilohJournalEntry, VibeFeedbackSample } from '../../../../plugin-sdk/contracts/livingMemory.js'
import type { MemoryRedactionRule } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { normalizeSimMood } from '../../../../plugin-sdk/modules/persona/domain/mood.js'
import { parseUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { digest, key, limit, tables, type MemoryContext } from './shared.js'

const statuses = new Set<OpenLoopStatus>(['open', 'mentioned', 'resolved', 'expired'])
const topicKey = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
function required(value: string, field: string) {
  if (!value.trim()) throw new TypeError('Missing living memory ' + field)
  return value.trim()
}
function timestamp(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid living memory time or counter')
  return value
}
function defaultState(agentId: string, now: number): ShilohInnerState {
  return { agentId, currentActivity: '', currentThought: '', energy: 100, mood: null, recentSlices: [],
    lastWakeAt: null, nextWakeAt: null, lastOutreachAt: null, consecutiveUnansweredOutreach: 0, dailyOutreachDayKey: '',
    dailyOutreachCount: 0, dailyWakeCount: 0, deferredThought: null, updatedAt: now }
}
export function createLiving(ctx: MemoryContext) {
  const { db, scene, get, put, rows, remove, read, write } = ctx
  const loops = async (sql: SqlExecutor, agentId: string, scopeKey?: string) =>
    (await rows<OpenLoopRecord>(sql, tables.loops, ' AND agent_id = ?' + (scopeKey === undefined ? '' : ' AND scene_id = ?'),
      scopeKey === undefined ? [digest(agentId)] : [digest(agentId), digest(scopeKey)])).map(row => row.value)
  const saveLoop = (sql: SqlExecutor, record: OpenLoopRecord) => put(sql, tables.loops, record.id, record,
    { agentId: record.agentId, scopeKey: record.scopeKey, at: record.expiresAt, state: record.status })
  const getInner = (sql: SqlExecutor, agentId: string) => get<ShilohInnerState>(sql, tables.inner, digest(required(agentId, 'agentId')))
  const saveJournal = (sql: SqlExecutor, record: ShilohJournalEntry) => put(sql, tables.journal, key(record.agentId, record.dayKey), record,
    { agentId: record.agentId, at: record.createdAt })
  const saveVibe = (sql: SqlExecutor, record: VibeFeedbackSample) => put(sql, tables.vibes, record.id, record,
    { agentId: record.agentId, at: record.createdAt })

  async function saveInner(sql: SqlExecutor, state: ShilohInnerState) {
    const agentId = required(state.agentId, 'agentId')
    if (!Number.isFinite(state.energy) || state.energy < 0 || state.energy > 100) throw new TypeError('Invalid living memory energy')
    for (const value of [state.lastWakeAt, state.nextWakeAt, state.lastOutreachAt, state.updatedAt,
      state.consecutiveUnansweredOutreach, state.dailyOutreachCount, state.dailyWakeCount]) {
      if (value !== null) timestamp(value)
    }
    const record = { ...state, agentId, mood: normalizeSimMood(state.mood, state.updatedAt),
      recentSlices: state.recentSlices.slice(-8).map(({ at, text }) => ({ at: timestamp(at), text })) }
    await put(sql, tables.inner, digest(agentId), record, { agentId, at: state.updatedAt })
    return record
  }

  const getRules = async (sql: SqlExecutor, agentId: string) =>
    (await rows<MemoryRedactionRule>(sql, tables.rules, ' AND agent_id = ?', [digest(agentId)])).map(row => row.value)
  function blocked(record: OpenLoopRecord, rules: readonly MemoryRedactionRule[]) {
    return rules.some(rule => rule.subjectId === record.subjectId &&
      (rule.scopeKey === null || rule.scopeKey === record.scopeKey) &&
      (rule.disabled || (rule.erasedBeforeAt > 0 && rule.erasedBeforeAt >= record.createdAt)))
  }

  async function purge(sql: SqlExecutor, agentId: string, subjectId: string, scopeKey: string | null) {
    let deletedCount = 0
    for (const record of await loops(sql, agentId, scopeKey ?? undefined)) {
      if (record.subjectId === subjectId) deletedCount += await remove(sql, tables.loops, record.id)
    }
    return { deletedCount }
  }

  const store: LivingMemoryStore = {
    getInnerState: agent => getInner(db, agent),
    upsertInnerState: state => write(async sql => { await saveInner(sql, state) }),
    updateInnerState: (agent, now, update) => write(async sql => {
      const agentId = required(agent, 'agentId')
      const current = await getInner(sql, agentId) ?? defaultState(agentId, timestamp(now))
      const next = update(current)
      if (next.agentId !== agentId) throw new Error('Inner state agentId cannot change')
      return saveInner(sql, { ...next, updatedAt: Math.max(current.updatedAt, timestamp(now)) })
    }),
    recordOwnerReplied: (agentId, now) => write(async sql => {
      const current = await getInner(sql, agentId)
      if (current && current.consecutiveUnansweredOutreach > 0) {
        await saveInner(sql, { ...current, consecutiveUnansweredOutreach: 0, updatedAt: Math.max(current.updatedAt, timestamp(now)) })
      }
    }),
    createOpenLoop: input => write(async sql => {
      const target = scene(input.scope)
      const agentId = required(input.agentId, 'agentId')
      const subjectId = required(input.subjectId, 'subjectId')
      const topic = required(input.topic, 'topic')
      const followUpAfter = timestamp(input.followUpAfter)
      const expiresAt = timestamp(input.expiresAt)
      const now = timestamp(input.now)
      if (agentId !== target.scope.agentId || expiresAt <= followUpAfter) throw new Error('Invalid open loop scope or expiry')
      await ctx.checkGeneration(sql, agentId, input.expectedDeletionGeneration)
      const record: OpenLoopRecord = {
        id: input.id ?? randomUUID(), agentId, scope: target.scope, scopeKey: target.scopeKey, trustDomain: target.scope.trustDomain,
        subjectId, topic, followUpAfter, expiresAt, contextExcerpt: input.contextExcerpt?.trim() ?? '', status: 'open',
        sourceMessageId: input.sourceMessageId ?? null, createdAt: now, updatedAt: now,
      }
      const rules = await getRules(sql, agentId)
      if (blocked(record, rules)) throw new Error('Cannot write a redacted open loop')
      const duplicate = (await loops(sql, agentId, target.scopeKey)).sort((a, b) => a.createdAt - b.createdAt).find(value =>
        value.subjectId === subjectId && value.expiresAt > now && value.status !== 'expired' && topicKey(value.topic) === topicKey(topic))
      if (duplicate) return { record: duplicate, created: false }
      if (await get(sql, tables.loops, record.id)) throw new Error('Open loop ID already exists')
      await saveLoop(sql, record)
      return { record, created: true }
    }),
    listDueOpenLoops: input => read(async sql => {
      const target = scene(input.viewerScope)
      const rules = await getRules(sql, target.scope.agentId)
      return (await loops(sql, target.scope.agentId, target.scopeKey)).filter(value =>
        value.subjectId === input.subjectId && value.status === 'open' && value.followUpAfter <= input.now &&
        value.expiresAt > input.now && !blocked(value, rules))
        .sort((a, b) => a.followUpAfter - b.followUpAfter || a.createdAt - b.createdAt).slice(0, limit(input.limit, 5))
    }),
    listOpenLoops: input => read(async sql => {
      if (input.scopeKey !== undefined && scene(parseUnifiedScopeKey(input.scopeKey)).scope.agentId !== input.agentId) return []
      const rules = await getRules(sql, input.agentId)
      return (await loops(sql, input.agentId, input.scopeKey)).filter(value =>
        (input.subjectId === undefined || value.subjectId === input.subjectId) &&
        (input.statuses === undefined || input.statuses.includes(value.status)) && !blocked(value, rules))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt).slice(0, limit(input.limit, 50, 200))
    }),
    updateOpenLoopStatus: (id, state, now) => write(async sql => {
      if (!statuses.has(state)) throw new Error('Invalid open loop status')
      const record = await get<OpenLoopRecord>(sql, tables.loops, id)
      if (!record || (state === 'mentioned' && record.status !== 'open') || blocked(record, await getRules(sql, record.agentId))) return null
      const next = { ...record, status: state, updatedAt: timestamp(now) }
      await saveLoop(sql, next)
      return next
    }),
    expireDueOpenLoops: now => write(async sql => {
      let expiredCount = 0
      for (const { value } of await rows<OpenLoopRecord>(sql, tables.loops,
        ' AND record_state IN (?, ?) AND event_ms <= ?', ['open', 'mentioned', timestamp(now)])) {
        await saveLoop(sql, { ...value, status: 'expired', updatedAt: now })
        expiredCount++
      }
      return { expiredCount }
    }),
    purgeOpenLoopsBySubject: input => write(sql => {
      if (input.scopeKey !== undefined && scene(parseUnifiedScopeKey(input.scopeKey)).scope.agentId !== input.agentId) {
        throw new Error('Purge scene belongs to another agent')
      }
      return purge(sql, input.agentId, input.subjectId, input.scopeKey ?? null)
    }),
    saveJournalEntry: input => write(async sql => {
      const agentId = required(input.agentId, 'agentId')
      const dayKey = required(input.dayKey, 'dayKey')
      const previous = await get<ShilohJournalEntry>(sql, tables.journal, key(agentId, dayKey))
      const record = { id: previous?.id ?? input.id ?? randomUUID(), agentId, dayKey, entryText: required(input.entryText, 'entryText'),
        mood: input.mood?.trim() || 'cozy', sourceSummaryJson: input.sourceSummaryJson ?? '{}', createdAt: timestamp(input.createdAt) }
      await saveJournal(sql, record)
      return record
    }),
    getJournalEntry: (agentId, dayKey) => get(db, tables.journal, key(agentId, dayKey)),
    async listJournalEntries(input) {
      return (await rows<ShilohJournalEntry>(db, tables.journal, ' AND agent_id = ?', [digest(input.agentId)]))
        .map(row => row.value).sort((a, b) => a.dayKey > b.dayKey ? -1 : a.dayKey < b.dayKey ? 1 : 0).slice(0, limit(input.limit, 30, 365))
    },
    saveVibeSample: input => write(async sql => {
      const agentId = required(input.agentId, 'agentId')
      await ctx.checkGeneration(sql, agentId, input.expectedDeletionGeneration)
      const id = input.id ?? randomUUID()
      const previous = await get<VibeFeedbackSample>(sql, tables.vibes, id)
      if (previous && previous.agentId !== agentId) throw new Error('Vibe sample agent mismatch')
      const scopeKind = input.scopeKind ?? 'any'
      if (!['any', 'owner', 'private', 'group', 'device'].includes(scopeKind)) throw new Error('Invalid vibe scope')
      const sourceMessageId = input.sourceMessageId ?? previous?.sourceMessageId
      const record: VibeFeedbackSample = { id, agentId, scopeKind, personaId: input.personaId?.trim() || 'default',
        preferredExample: required(input.preferredExample, 'preferredExample'), badExample: input.badExample?.trim() ?? '',
        scenarioTag: input.scenarioTag?.trim() ?? '', note: input.note?.trim() ?? '', enabled: input.enabled ?? true,
        createdAt: previous?.createdAt ?? timestamp(input.createdAt), ...(sourceMessageId === undefined ? {} : { sourceMessageId }) }
      await saveVibe(sql, record)
      return record
    }),
    async listVibeSamples(input) {
      return (await rows<VibeFeedbackSample>(db, tables.vibes, ' AND agent_id = ?', [digest(input.agentId)])).map(row => row.value)
        .filter(value => (input.personaId === undefined || value.personaId === input.personaId) &&
          (input.scopeKind === undefined || value.scopeKind === 'any' || value.scopeKind === input.scopeKind) &&
          (!input.enabledOnly || value.enabled)).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit(input.limit, 30, 200))
    },
    setVibeSampleEnabled: (id, enabled, agentId) => write(async sql => {
      const record = await get<VibeFeedbackSample>(sql, tables.vibes, id)
      if (!record || (agentId !== undefined && record.agentId !== agentId)) return false
      await saveVibe(sql, { ...record, enabled })
      return true
    }),
    deleteVibeSample: (id, agentId) => write(async sql => {
      const record = await get<VibeFeedbackSample>(sql, tables.vibes, id)
      return record !== null && (agentId === undefined || record.agentId === agentId) && !!await remove(sql, tables.vibes, id)
    }),
  }
  return { store, purge, saveInner, saveJournal, saveLoop, saveVibe, getRules, blocked }
}
