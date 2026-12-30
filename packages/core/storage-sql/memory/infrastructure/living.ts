import { randomUUID } from 'node:crypto'
import type { SqlExecutor } from '../../../contracts/persistence.js'
import type { LivingMemoryStore, ShilohInnerState,
  VibeFeedbackSample } from '../../../../plugin-sdk/contracts/livingMemory.js'
import type { MemoryRedactionRule, WorkingMessageRecord } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { planVibeSampleSave, prepareVibeSample, projectEnergyMood } from '../../../../plugin-sdk/modules/storage/domain/vibeSamples.js'
import { normalizeSimMood } from '../../../../plugin-sdk/modules/persona/domain/mood.js'
import { digest, limit, tables, type MemoryContext } from './shared.js'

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
  const { db, get, put, rows, remove, write } = ctx
  const getInner = (sql: SqlExecutor, agentId: string) => get<ShilohInnerState>(sql, tables.inner, digest(required(agentId, 'agentId')))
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

  const vibesFor = async (sql: SqlExecutor, agentId: string) =>
    (await rows<VibeFeedbackSample>(sql, tables.vibes, ' AND agent_id = ?', [digest(agentId)])).map(row => row.value)

  async function sourceAvailable(sql: SqlExecutor, sample: VibeFeedbackSample) {
    if (!sample.sourceMessageId) return true
    if (sample.scopeKind !== 'owner') return false
    const message = await get<WorkingMessageRecord>(sql, tables.messages, sample.sourceMessageId)
    if (!message || message.scope.agentId !== sample.agentId || message.scope.trustDomain !== 'owner'
      || message.scope.ownerUserId !== ctx.partition[1] || message.role !== 'user' || message.recalledAt !== null) return false
    const rules = await Promise.all([null, message.scopeKey].map(scopeKey =>
      get<MemoryRedactionRule>(sql, tables.rules, ctx.ruleId(sample.agentId, message.senderId, scopeKey))))
    return !rules.some(rule => rule && (rule.disabled || (rule.erasedBeforeAt > 0 && rule.erasedBeforeAt >= message.createdAt)))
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
    async getEnergyMoodState(agentId) {
      const state = await getInner(db, agentId)
      return state && projectEnergyMood(state)
    },
    async updateEnergyMoodState(agentId, now, update) {
      return projectEnergyMood(await store.updateInnerState(agentId, now,
        current => ({ ...current, ...projectEnergyMood(update(projectEnergyMood(current))) })))
    },
    saveVibeSample: input => write(async sql => {
      const agentId = required(input.agentId, 'agentId')
      await ctx.checkGeneration(sql, agentId, input.expectedDeletionGeneration)
      const id = input.id ?? randomUUID()
      const previous = await get<VibeFeedbackSample>(sql, tables.vibes, id)
      const record = prepareVibeSample(input, agentId, id, previous)
      if (!await sourceAvailable(sql, record)) throw new Error('vibe_sample_source_unavailable')
      if (previous && input.sourceMessageId) return previous
      const active: VibeFeedbackSample[] = []
      for (const sample of await vibesFor(sql, agentId)) {
        if (await sourceAvailable(sql, sample)) active.push(sample)
        else await remove(sql, tables.vibes, sample.id)
      }
      const { duplicate, evict } = planVibeSampleSave(active, record, previous)
      if (duplicate) return duplicate
      for (const sample of evict) await remove(sql, tables.vibes, sample.id)
      await saveVibe(sql, record)
      return record
    }),
    listVibeSamples: input => ctx.read(async sql => {
      const samples = (await vibesFor(sql, input.agentId)).filter(value =>
        (input.personaId === undefined || value.personaId === input.personaId || value.personaId === 'default') &&
        (input.scopeKind === undefined || value.scopeKind === 'any' || value.scopeKind === input.scopeKind) &&
        (!input.enabledOnly || value.enabled)).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      const result: VibeFeedbackSample[] = []
      const maximum = limit(input.limit, 20, 200)
      for (const sample of samples) {
        if (result.length >= maximum) break
        if (await sourceAvailable(sql, sample)) result.push(sample)
      }
      return result
    }),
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
  return { store, saveInner, saveVibe }
}
