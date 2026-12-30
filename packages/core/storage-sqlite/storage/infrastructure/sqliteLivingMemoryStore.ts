import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
  LivingMemoryStore,
  ShilohInnerState,
  VibeFeedbackSample,
  VibeScopeKind,
} from '../../../../plugin-sdk/contracts/livingMemory.js'
import { planVibeSampleSave, prepareVibeSample, projectEnergyMood, VIBE_SCOPE_KINDS } from '../../../../plugin-sdk/modules/storage/domain/vibeSamples.js'
import { normalizeSimMood } from '../../../../plugin-sdk/modules/persona/domain/mood.js'
import { runSqliteTransaction } from './sqliteDatabase.js'
import { assertMemoryDeletionGeneration } from './sqliteMemoryDeletion.js'

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/gu

type VibeRow = {
  id: string
  agent_id: string
  persona_id: string
  scope_kind: VibeScopeKind
  scenario_tag: string
  bad_example: string
  preferred_example: string
  note: string
  enabled: number
  created_at: number
  source_message_id: string | null
}

type InnerStateRow = {
  agent_id: string
  current_activity: string
  current_thought: string
  energy: number
  mood_json: string | null
  recent_slices_json: string
  last_wake_at: number | null
  next_wake_at: number | null
  last_outreach_at: number | null
  consecutive_unanswered_outreach: number
  daily_outreach_day_key: string
  daily_outreach_count: number
  daily_wake_count: number
  deferred_thought: string | null
  updated_at: number
}

const MAX_RECENT_INNER_SLICES = 8

function assertSafeTimestamp(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Invalid living memory ${field}`)
  }
  return value
}

function assertNonEmptyText(value: string, field: string): string {
  const trimmed = String(value ?? '').trim()
  if (!trimmed) throw new TypeError(`Living memory ${field} must not be empty`)
  return trimmed
}

function defaultInnerState(agentId: string, now: number): ShilohInnerState {
  return {
    agentId, currentActivity: '', currentThought: '', energy: 100, mood: null, recentSlices: [],
    lastWakeAt: null, nextWakeAt: null, lastOutreachAt: null, consecutiveUnansweredOutreach: 0,
    dailyOutreachDayKey: '', dailyOutreachCount: 0, dailyWakeCount: 0, deferredThought: null, updatedAt: now,
  }
}

function toInnerState(row: InnerStateRow): ShilohInnerState {
  const slices: unknown = JSON.parse(row.recent_slices_json)
  return {
    agentId: row.agent_id,
    currentActivity: row.current_activity,
    currentThought: row.current_thought,
    energy: row.energy,
    mood: row.mood_json === null ? null : normalizeSimMood(JSON.parse(row.mood_json), row.updated_at),
    recentSlices: Array.isArray(slices) ? slices.filter(item =>
      Number.isSafeInteger(item?.at) && item.at >= 0 && typeof item.text === 'string')
      .slice(-MAX_RECENT_INNER_SLICES).map(({ at, text }) => ({ at, text })) : [],
    lastWakeAt: row.last_wake_at,
    nextWakeAt: row.next_wake_at,
    lastOutreachAt: row.last_outreach_at,
    consecutiveUnansweredOutreach: row.consecutive_unanswered_outreach,
    dailyOutreachDayKey: row.daily_outreach_day_key,
    dailyOutreachCount: row.daily_outreach_count,
    dailyWakeCount: row.daily_wake_count,
    deferredThought: row.deferred_thought,
    updatedAt: row.updated_at,
  }
}

function clampLimit(limit: number | undefined, fallback: number, max = 100): number {
  if (limit === undefined) return fallback
  if (!Number.isFinite(limit) || limit < 1) return 1
  return Math.min(max, Math.floor(limit))
}

function sanitizePromptInline(text: string, maxLength: number): string {
  return text.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/gu, ' ').trim().slice(0, maxLength)
}

function toVibeSample(row: VibeRow): VibeFeedbackSample {
  return {
    id: row.id,
    agentId: row.agent_id,
    personaId: row.persona_id,
    scopeKind: row.scope_kind,
    scenarioTag: row.scenario_tag,
    badExample: row.bad_example,
    preferredExample: row.preferred_example,
    note: row.note,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    ...(row.source_message_id ? { sourceMessageId: row.source_message_id } : {}),
  }
}

export function formatVibeSamplesForPrompt(
  samples: readonly VibeFeedbackSample[],
  limit = 6,
): readonly string[] {
  const maxItems = Math.max(0, Math.floor(limit))
  if (maxItems === 0) return []
  const lines: string[] = []
  for (const sample of samples) {
    if (lines.length >= maxItems) break
    if (!sample.enabled) continue
    const preferred = sanitizePromptInline(sample.preferredExample, 160)
    if (!preferred) continue
    const bad = sanitizePromptInline(sample.badExample, 160)
    const tag = sanitizePromptInline(sample.scenarioTag, 40)
    const note = sanitizePromptInline(sample.note, 80)
    const prefix = tag ? `（${tag}）` : ''
    const core = bad ? `不要说「${bad}」，更适合「${preferred}」` : `可以说「${preferred}」`
    const suffix = note ? `（${note}）` : ''
    lines.push(`${prefix}${core}${suffix}`)
  }
  return lines
}

export function createSqliteLivingMemoryStore(db: DatabaseSync): LivingMemoryStore {
  function readInnerState(agentId: string): ShilohInnerState | null {
    const row = db.prepare('SELECT * FROM shiloh_inner_state WHERE agent_id = ?').get(agentId) as InnerStateRow | undefined
    return row ? toInnerState(row) : null
  }

  function writeInnerState(state: ShilohInnerState): ShilohInnerState {
    const agentId = assertNonEmptyText(state.agentId, 'agentId')
    const { energy } = state
    const mood = normalizeSimMood(state.mood, state.updatedAt)
    if (!Number.isFinite(energy) || energy < 0 || energy > 100) {
      throw new TypeError('Invalid living memory energy')
    }
    const recentSlices = state.recentSlices.slice(-MAX_RECENT_INNER_SLICES).map(({ at, text }) => ({
      at: assertSafeTimestamp(at, 'recentSlices.at'), text,
    }))
    const optionalTimestamp = (value: number | null, field: string) => value === null ? null : assertSafeTimestamp(value, field)
    db.prepare(`
      INSERT INTO shiloh_inner_state (
        agent_id, current_activity, current_thought, energy, mood_json, recent_slices_json,
        last_wake_at, next_wake_at, last_outreach_at, consecutive_unanswered_outreach,
        daily_outreach_day_key, daily_outreach_count, daily_wake_count, deferred_thought, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (agent_id) DO UPDATE SET
        current_activity = excluded.current_activity, current_thought = excluded.current_thought,
        energy = excluded.energy, mood_json = excluded.mood_json, recent_slices_json = excluded.recent_slices_json,
        last_wake_at = excluded.last_wake_at, next_wake_at = excluded.next_wake_at,
        last_outreach_at = excluded.last_outreach_at, consecutive_unanswered_outreach = excluded.consecutive_unanswered_outreach,
        daily_outreach_day_key = excluded.daily_outreach_day_key, daily_outreach_count = excluded.daily_outreach_count,
        daily_wake_count = excluded.daily_wake_count, deferred_thought = excluded.deferred_thought, updated_at = excluded.updated_at
    `).run(
      agentId, state.currentActivity, state.currentThought, energy, mood === null ? null : JSON.stringify(mood),
      JSON.stringify(recentSlices), optionalTimestamp(state.lastWakeAt, 'lastWakeAt'),
      optionalTimestamp(state.nextWakeAt, 'nextWakeAt'), optionalTimestamp(state.lastOutreachAt, 'lastOutreachAt'),
      assertSafeTimestamp(state.consecutiveUnansweredOutreach, 'consecutiveUnansweredOutreach'),
      state.dailyOutreachDayKey, assertSafeTimestamp(state.dailyOutreachCount, 'dailyOutreachCount'),
      assertSafeTimestamp(state.dailyWakeCount, 'dailyWakeCount'), state.deferredThought,
      assertSafeTimestamp(state.updatedAt, 'updatedAt'),
    )
    return { ...state, agentId, mood, recentSlices }
  }

  const sourceAvailable = db.prepare(`
    SELECT 1 FROM working_messages AS message
    WHERE message.id = ? AND message.agent_id = ? AND message.trust_domain = 'owner' AND message.role = 'user'
      AND message.recalled_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM memory_redactions AS rule
        WHERE rule.agent_id = message.agent_id AND rule.subject_id = message.sender_id
          AND (rule.scope_key = '' OR rule.scope_key = message.scope_key)
          AND (rule.disabled = 1 OR (rule.erased_before_at > 0 AND rule.erased_before_at >= message.created_at))
      )
  `)
  const deleteVibe = db.prepare('DELETE FROM vibe_feedback_samples WHERE id = ?')

  const store: LivingMemoryStore = {
    async getInnerState(agentId) {
      return readInnerState(assertNonEmptyText(agentId, 'agentId'))
    },

    async upsertInnerState(state) {
      writeInnerState(state)
    },

    async updateInnerState(agentId, now, update) {
      const validAgentId = assertNonEmptyText(agentId, 'agentId')
      const at = assertSafeTimestamp(now, 'now')
      return runSqliteTransaction(db, () => {
        const current = readInnerState(validAgentId) ?? defaultInnerState(validAgentId, at)
        const next = update(current)
        if (next.agentId !== validAgentId) throw new TypeError('Inner state agentId cannot change during an update')
        return writeInnerState({ ...next, updatedAt: Math.max(current.updatedAt, at) })
      })
    },

    async getEnergyMoodState(agentId) {
      const state = await store.getInnerState(agentId)
      return state && projectEnergyMood(state)
    },

    async updateEnergyMoodState(agentId, now, update) {
      return projectEnergyMood(await store.updateInnerState(agentId, now,
        current => ({ ...current, ...projectEnergyMood(update(projectEnergyMood(current))) })))
    },

    async saveVibeSample(input) {
      const agentId = assertNonEmptyText(input.agentId, 'agentId')
      const id = input.id ? assertNonEmptyText(input.id, 'id') : randomUUID()
      return runSqliteTransaction(db, () => {
        assertMemoryDeletionGeneration(db, agentId, input.expectedDeletionGeneration)
        const row = db.prepare('SELECT * FROM vibe_feedback_samples WHERE id = ?').get(id) as VibeRow | undefined
        const previous = row ? toVibeSample(row) : null
        const record = prepareVibeSample(input, agentId, id, previous)
        if (record.sourceMessageId !== undefined && !sourceAvailable.get(record.sourceMessageId, agentId)) {
          throw new Error('vibe_sample_source_unavailable')
        }
        if (previous && input.sourceMessageId) return previous
        const samples = (db.prepare('SELECT * FROM vibe_feedback_samples WHERE agent_id = ?').all(agentId) as VibeRow[])
          .map(toVibeSample).filter(sample => {
            if (!sample.sourceMessageId || sourceAvailable.get(sample.sourceMessageId, agentId)) return true
            deleteVibe.run(sample.id)
            return false
          })
        const { duplicate, evict } = planVibeSampleSave(samples, record, previous)
        if (duplicate) return duplicate
        for (const sample of evict) deleteVibe.run(sample.id)
        db.prepare(`
          INSERT INTO vibe_feedback_samples (
            id, agent_id, persona_id, scope_kind, scenario_tag,
            bad_example, preferred_example, note, enabled, created_at, source_message_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET persona_id = excluded.persona_id, scope_kind = excluded.scope_kind,
            scenario_tag = excluded.scenario_tag, bad_example = excluded.bad_example,
            preferred_example = excluded.preferred_example, note = excluded.note, enabled = excluded.enabled
        `).run(id, agentId, record.personaId, record.scopeKind, record.scenarioTag, record.badExample,
          record.preferredExample, record.note, record.enabled ? 1 : 0, record.createdAt, record.sourceMessageId ?? null)
        return record
      })
    },

    async listVibeSamples(filter) {
      const agentId = assertNonEmptyText(filter.agentId, 'agentId')
      const conditions = ['agent_id = ?']
      const params: SQLInputValue[] = [agentId]
      if (filter.personaId !== undefined) {
        const personaId = String(filter.personaId).trim() || 'default'
        conditions.push(`(persona_id = ? OR persona_id = 'default')`)
        params.push(personaId)
      }
      if (filter.scopeKind !== undefined) {
        if (!VIBE_SCOPE_KINDS.has(filter.scopeKind)) {
          throw new TypeError(`Invalid vibe sample scopeKind: ${String(filter.scopeKind)}`)
        }
        conditions.push(`(scope_kind = ? OR scope_kind = 'any')`)
        params.push(filter.scopeKind)
      }
      if (filter.enabledOnly) {
        conditions.push('enabled = 1')
      }
      conditions.push(`(source_message_id IS NULL OR EXISTS (
        SELECT 1 FROM working_messages AS source
        WHERE source.id = vibe_feedback_samples.source_message_id AND source.recalled_at IS NULL
          AND source.agent_id = vibe_feedback_samples.agent_id AND source.trust_domain = 'owner' AND source.role = 'user'
          AND vibe_feedback_samples.scope_kind = 'owner'
          AND NOT EXISTS (
            SELECT 1 FROM memory_redactions AS rule
            WHERE rule.agent_id = source.agent_id AND rule.subject_id = source.sender_id
              AND (rule.scope_key = '' OR rule.scope_key = source.scope_key)
              AND (rule.disabled = 1 OR (rule.erased_before_at > 0 AND rule.erased_before_at >= source.created_at))
          )
      ))`)
      params.push(clampLimit(filter.limit, 20, 200))
      const rows = db.prepare(`
        SELECT * FROM vibe_feedback_samples
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `).all(...params) as VibeRow[]
      return rows.map(toVibeSample)
    },

    async setVibeSampleEnabled(id, enabled, agentId) {
      const validId = assertNonEmptyText(id, 'id')
      const result = agentId !== undefined
        ? db.prepare(`
            UPDATE vibe_feedback_samples SET enabled = ? WHERE id = ? AND agent_id = ?
          `).run(enabled ? 1 : 0, validId, assertNonEmptyText(agentId, 'agentId'))
        : db.prepare(`
            UPDATE vibe_feedback_samples SET enabled = ? WHERE id = ?
          `).run(enabled ? 1 : 0, validId)
      return result.changes > 0
    },

    async deleteVibeSample(id, agentId) {
      const validId = assertNonEmptyText(id, 'id')
      const result = agentId !== undefined
        ? db.prepare('DELETE FROM vibe_feedback_samples WHERE id = ? AND agent_id = ?')
            .run(validId, assertNonEmptyText(agentId, 'agentId'))
        : db.prepare('DELETE FROM vibe_feedback_samples WHERE id = ?').run(validId)
      return result.changes > 0
    },
  }
  return store
}
