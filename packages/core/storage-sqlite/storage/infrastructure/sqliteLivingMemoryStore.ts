import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
  LivingMemoryStore,
  OpenLoopRecord,
  OpenLoopStatus,
  ShilohInnerState,
  ShilohJournalEntry,
  VibeFeedbackSample,
  VibeScopeKind,
} from '../../../../plugin-sdk/contracts/livingMemory.js'
import { normalizeSimMood } from '../../../../plugin-sdk/modules/persona/domain/mood.js'
import type { TrustDomain } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  parseUnifiedScopeKey,
  serializeUnifiedScopeKey,
} from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'
import { assertMemoryDeletionGeneration } from './sqliteMemoryDeletion.js'

const VALID_OPEN_LOOP_STATUSES = new Set<OpenLoopStatus>(['open', 'mentioned', 'resolved', 'expired'])
const VALID_VIBE_SCOPE_KINDS = new Set<VibeScopeKind>(['any', 'owner', 'private', 'group', 'device'])
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/gu

type OpenLoopRow = {
  id: string
  agent_id: string
  scope_key: string
  trust_domain: TrustDomain
  subject_id: string
  topic: string
  context_excerpt: string
  follow_up_after: number
  expires_at: number
  status: OpenLoopStatus
  source_message_id: string | null
  created_at: number
  updated_at: number
}

type JournalRow = {
  id: string
  agent_id: string
  day_key: string
  entry_text: string
  mood: string
  source_summary_json: string
  created_at: number
}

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

function normalizeTopicKey(topic: string): string {
  const normalized = topic.normalize('NFKC').toLowerCase().trim()
  const compact = normalized.replace(/[\s\p{P}\p{S}]+/gu, '')
  return compact || normalized
}

function sanitizePromptInline(text: string, maxLength: number): string {
  return text.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/gu, ' ').trim().slice(0, maxLength)
}

function toOpenLoopRecord(row: OpenLoopRow): OpenLoopRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    scopeKey: row.scope_key,
    scope: parseUnifiedScopeKey(row.scope_key),
    trustDomain: row.trust_domain,
    subjectId: row.subject_id,
    topic: row.topic,
    contextExcerpt: row.context_excerpt,
    followUpAfter: row.follow_up_after,
    expiresAt: row.expires_at,
    status: row.status,
    sourceMessageId: row.source_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toJournalEntry(row: JournalRow): ShilohJournalEntry {
  return {
    id: row.id,
    agentId: row.agent_id,
    dayKey: row.day_key,
    entryText: row.entry_text,
    mood: row.mood,
    sourceSummaryJson: row.source_summary_json,
    createdAt: row.created_at,
  }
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

export function formatDueOpenLoopPrompt(loop: OpenLoopRecord): string {
  const topic = sanitizePromptInline(loop.topic, 120)
  const excerpt = sanitizePromptInline(loop.contextExcerpt, 120)
  const excerptPart = excerpt ? `（当时提到：${excerpt}）` : ''
  return `如果对话时机合适，可以顺口轻问一下「${topic}」怎么样了${excerptPart}；不用刻意提起，也别催促。`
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

  return {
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

    async recordOwnerReplied(agentId, now) {
      db.prepare(`
        UPDATE shiloh_inner_state
        SET consecutive_unanswered_outreach = 0, updated_at = MAX(updated_at, ?)
        WHERE agent_id = ? AND consecutive_unanswered_outreach > 0
      `).run(assertSafeTimestamp(now, 'now'), assertNonEmptyText(agentId, 'agentId'))
    },

    async createOpenLoop(input) {
      const scope = assertValidUnifiedScopeKey(input.scope)
      const agentId = assertNonEmptyText(input.agentId, 'agentId')
      if (scope.agentId !== agentId) {
        throw new TypeError('Open loop agentId must match scope.agentId')
      }
      const subjectId = assertNonEmptyText(input.subjectId, 'subjectId')
      const topic = assertNonEmptyText(input.topic, 'topic')
      const contextExcerpt = String(input.contextExcerpt ?? '').trim()
      const followUpAfter = assertSafeTimestamp(input.followUpAfter, 'followUpAfter')
      const expiresAt = assertSafeTimestamp(input.expiresAt, 'expiresAt')
      const now = assertSafeTimestamp(input.now, 'now')
      if (expiresAt <= followUpAfter) {
        throw new TypeError('Open loop expiresAt must be greater than followUpAfter')
      }
      const scopeKey = serializeUnifiedScopeKey(scope)
      const topicKey = normalizeTopicKey(topic)

      return runSqliteTransaction(db, () => {
        assertMemoryDeletionGeneration(db, agentId, input.expectedDeletionGeneration)
        const activeRows = db.prepare(`
          SELECT * FROM open_loops
          WHERE agent_id = ? AND scope_key = ? AND subject_id = ?
            AND status IN ('open', 'mentioned', 'resolved') AND expires_at > ?
          ORDER BY created_at ASC
        `).all(agentId, scopeKey, subjectId, now) as OpenLoopRow[]

        const duplicate = activeRows.find(row => normalizeTopicKey(row.topic) === topicKey)
        if (duplicate) {
          return { record: toOpenLoopRecord(duplicate), created: false }
        }

        const id = input.id ? assertNonEmptyText(input.id, 'id') : randomUUID()
        db.prepare(`
          INSERT INTO open_loops (
            id, agent_id, scope_key, trust_domain, subject_id, topic,
            context_excerpt, follow_up_after, expires_at, status,
            source_message_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
        `).run(
          id,
          agentId,
          scopeKey,
          scope.trustDomain,
          subjectId,
          topic,
          contextExcerpt,
          followUpAfter,
          expiresAt,
          input.sourceMessageId ?? null,
          now,
          now,
        )
        const row = db.prepare('SELECT * FROM open_loops WHERE id = ?').get(id) as OpenLoopRow | undefined
        if (!row) throw new Error('Open loop missing after insert')
        return { record: toOpenLoopRecord(row), created: true }
      })
    },

    async listDueOpenLoops({ viewerScope, subjectId, now, limit = 5 }) {
      const scope = assertValidUnifiedScopeKey(viewerScope)
      const validSubjectId = assertNonEmptyText(subjectId, 'subjectId')
      const validNow = assertSafeTimestamp(now, 'now')
      const cappedLimit = clampLimit(limit, 5)

      const notRedactedSql = `
        AND NOT EXISTS (
          SELECT 1 FROM memory_redactions mr
          WHERE mr.agent_id = open_loops.agent_id
            AND mr.subject_id = open_loops.subject_id
            AND (mr.scope_key = '' OR mr.scope_key = open_loops.scope_key)
            AND (mr.disabled = 1 OR (mr.erased_before_at > 0 AND mr.erased_before_at >= open_loops.created_at))
        )
      `
      let rows: OpenLoopRow[]
      if (scope.trustDomain === 'public') {
        const scopeKey = serializeUnifiedScopeKey(scope)
        rows = db.prepare(`
          SELECT * FROM open_loops
          WHERE agent_id = ? AND scope_key = ? AND trust_domain = 'public'
            AND subject_id = ? AND status = 'open'
            AND follow_up_after <= ? AND expires_at > ?
            ${notRedactedSql}
          ORDER BY follow_up_after ASC, created_at ASC
          LIMIT ?
        `).all(scope.agentId, scopeKey, validSubjectId, validNow, validNow, cappedLimit) as OpenLoopRow[]
      } else {
        rows = db.prepare(`
          SELECT * FROM open_loops
          WHERE agent_id = ? AND trust_domain = 'owner'
            AND subject_id = ? AND status = 'open'
            AND follow_up_after <= ? AND expires_at > ?
            ${notRedactedSql}
          ORDER BY follow_up_after ASC, created_at ASC
          LIMIT ?
        `).all(scope.agentId, validSubjectId, validNow, validNow, cappedLimit) as OpenLoopRow[]
      }
      return rows.map(toOpenLoopRecord)
    },

    async listOpenLoops(filter) {
      const agentId = assertNonEmptyText(filter.agentId, 'agentId')
      const conditions = ['agent_id = ?']
      const params: SQLInputValue[] = [agentId]
      if (filter.scopeKey !== undefined) {
        conditions.push('scope_key = ?')
        params.push(filter.scopeKey)
      }
      if (filter.subjectId !== undefined) {
        conditions.push('subject_id = ?')
        params.push(filter.subjectId)
      }
      if (filter.statuses !== undefined) {
        if (!filter.statuses.length) return []
        for (const status of filter.statuses) {
          if (!VALID_OPEN_LOOP_STATUSES.has(status)) {
            throw new TypeError(`Invalid open loop status: ${String(status)}`)
          }
        }
        conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
        params.push(...filter.statuses)
      }
      params.push(clampLimit(filter.limit, 50, 200))
      const rows = db.prepare(`
        SELECT * FROM open_loops
        WHERE ${conditions.join(' AND ')}
        ORDER BY updated_at DESC, created_at DESC
        LIMIT ?
      `).all(...params) as OpenLoopRow[]
      return rows.map(toOpenLoopRecord)
    },

    async updateOpenLoopStatus(id, status, now) {
      if (!VALID_OPEN_LOOP_STATUSES.has(status)) {
        throw new TypeError(`Invalid open loop status: ${String(status)}`)
      }
      const validId = assertNonEmptyText(id, 'id')
      const validNow = assertSafeTimestamp(now, 'now')
      const result = db.prepare(`
        UPDATE open_loops SET status = ?, updated_at = ? WHERE id = ?
          AND (? <> 'mentioned' OR status = 'open')
      `).run(status, validNow, validId, status)
      if (!result.changes) return null
      const row = db.prepare('SELECT * FROM open_loops WHERE id = ?').get(validId) as OpenLoopRow | undefined
      return row ? toOpenLoopRecord(row) : null
    },

    async expireDueOpenLoops(now) {
      const validNow = assertSafeTimestamp(now, 'now')
      const result = db.prepare(`
        UPDATE open_loops
        SET status = 'expired', updated_at = ?
        WHERE status IN ('open', 'mentioned') AND expires_at <= ?
      `).run(validNow, validNow)
      return { expiredCount: Number(result.changes) }
    },

    async purgeOpenLoopsBySubject({ agentId, subjectId, scopeKey }) {
      const validAgentId = assertNonEmptyText(agentId, 'agentId')
      const validSubjectId = assertNonEmptyText(subjectId, 'subjectId')
      const result = scopeKey !== undefined
        ? db.prepare('DELETE FROM open_loops WHERE agent_id = ? AND subject_id = ? AND scope_key = ?')
            .run(validAgentId, validSubjectId, scopeKey)
        : db.prepare('DELETE FROM open_loops WHERE agent_id = ? AND subject_id = ?')
            .run(validAgentId, validSubjectId)
      return { deletedCount: Number(result.changes) }
    },

    async saveJournalEntry(input) {
      const agentId = assertNonEmptyText(input.agentId, 'agentId')
      const dayKey = assertNonEmptyText(input.dayKey, 'dayKey')
      const entryText = assertNonEmptyText(input.entryText, 'entryText')
      const mood = String(input.mood ?? 'cozy').trim() || 'cozy'
      const sourceSummaryJson = input.sourceSummaryJson ?? '{}'
      const createdAt = assertSafeTimestamp(input.createdAt, 'createdAt')
      const id = input.id ? assertNonEmptyText(input.id, 'id') : randomUUID()

      return runSqliteTransaction(db, () => {
        db.prepare(`
          INSERT INTO shiloh_journal_entries (
            id, agent_id, day_key, entry_text, mood, source_summary_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (agent_id, day_key) DO UPDATE SET
            entry_text = excluded.entry_text,
            mood = excluded.mood,
            source_summary_json = excluded.source_summary_json,
            created_at = excluded.created_at
        `).run(id, agentId, dayKey, entryText, mood, sourceSummaryJson, createdAt)
        const row = db.prepare(`
          SELECT * FROM shiloh_journal_entries WHERE agent_id = ? AND day_key = ?
        `).get(agentId, dayKey) as JournalRow | undefined
        if (!row) throw new Error('Journal entry missing after upsert')
        return toJournalEntry(row)
      })
    },

    async getJournalEntry(agentId, dayKey) {
      const validAgentId = assertNonEmptyText(agentId, 'agentId')
      const validDayKey = assertNonEmptyText(dayKey, 'dayKey')
      const row = db.prepare(`
        SELECT * FROM shiloh_journal_entries WHERE agent_id = ? AND day_key = ?
      `).get(validAgentId, validDayKey) as JournalRow | undefined
      return row ? toJournalEntry(row) : null
    },

    async listJournalEntries({ agentId, limit = 30 }) {
      const validAgentId = assertNonEmptyText(agentId, 'agentId')
      const cappedLimit = clampLimit(limit, 30, 365)
      const rows = db.prepare(`
        SELECT * FROM shiloh_journal_entries
        WHERE agent_id = ?
        ORDER BY day_key DESC
        LIMIT ?
      `).all(validAgentId, cappedLimit) as JournalRow[]
      return rows.map(toJournalEntry)
    },

    async saveVibeSample(input) {
      const agentId = assertNonEmptyText(input.agentId, 'agentId')
      const preferredExample = assertNonEmptyText(input.preferredExample, 'preferredExample')
      const personaId = String(input.personaId ?? 'default').trim() || 'default'
      const scopeKind: VibeScopeKind = input.scopeKind ?? 'any'
      if (!VALID_VIBE_SCOPE_KINDS.has(scopeKind)) {
        throw new TypeError(`Invalid vibe sample scopeKind: ${String(scopeKind)}`)
      }
      const scenarioTag = String(input.scenarioTag ?? '').trim()
      const badExample = String(input.badExample ?? '').trim()
      const note = String(input.note ?? '').trim()
      const enabled = input.enabled === false ? 0 : 1
      const createdAt = assertSafeTimestamp(input.createdAt, 'createdAt')
      const id = input.id ? assertNonEmptyText(input.id, 'id') : randomUUID()
      const sourceMessageId = input.sourceMessageId ?? null

      return runSqliteTransaction(db, () => {
        assertMemoryDeletionGeneration(db, agentId, input.expectedDeletionGeneration)
        const existing = db.prepare('SELECT * FROM vibe_feedback_samples WHERE id = ?').get(id) as VibeRow | undefined
        if (existing && existing.agent_id !== agentId) {
          throw new Error('vibe_sample_agent_mismatch')
        }
        if (sourceMessageId !== null) {
          if (scopeKind !== 'owner' || !db.prepare(`
            SELECT 1 FROM working_messages AS message
            WHERE message.id = ? AND message.agent_id = ? AND message.trust_domain = 'owner' AND message.role = 'user'
              AND message.recalled_at IS NULL AND NOT EXISTS (
                SELECT 1 FROM memory_redactions AS rule
                WHERE rule.agent_id = message.agent_id AND rule.subject_id = message.sender_id
                  AND (rule.scope_key = '' OR rule.scope_key = message.scope_key)
                  AND (rule.disabled = 1 OR (rule.erased_before_at > 0 AND rule.erased_before_at >= message.created_at))
              )
          `).get(sourceMessageId, agentId)) throw new Error('vibe_sample_source_unavailable')
          if (existing) return toVibeSample(existing)
        }
        db.prepare(`
          INSERT INTO vibe_feedback_samples (
            id, agent_id, persona_id, scope_kind, scenario_tag,
            bad_example, preferred_example, note, enabled, created_at, source_message_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET
            persona_id = excluded.persona_id,
            scope_kind = excluded.scope_kind,
            scenario_tag = excluded.scenario_tag,
            bad_example = excluded.bad_example,
            preferred_example = excluded.preferred_example,
            note = excluded.note,
            enabled = excluded.enabled,
            created_at = excluded.created_at
        `).run(id, agentId, personaId, scopeKind, scenarioTag, badExample, preferredExample, note, enabled, createdAt, sourceMessageId)
        const row = db.prepare('SELECT * FROM vibe_feedback_samples WHERE id = ?').get(id) as VibeRow | undefined
        if (!row) throw new Error('Vibe feedback sample missing after upsert')
        return toVibeSample(row)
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
        if (!VALID_VIBE_SCOPE_KINDS.has(filter.scopeKind)) {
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
}
