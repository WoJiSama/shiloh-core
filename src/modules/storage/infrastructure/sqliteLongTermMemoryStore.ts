import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  HybridSearchHit,
  HybridSearchQuery,
  LongTermMemoryEntry,
  LongTermMemoryKind,
  LongTermMemoryStore,
  MemoryEpistemic,
  MemoryLifecycleStatus,
  MemoryProvenance,
  MemoryRedactionRule,
} from '../../../contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  canScopeReadLongTermEntry,
  computeRrfScores,
  cosineSimilarity,
  isEntryRedactedByRules,
  parseUnifiedScopeKey,
  scoreBm25Candidates,
  selectRetentionTargets,
  serializeUnifiedScopeKey,
} from '../domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

type MemoryRow = {
  id: string
  agent_id: string
  scope_key: string
  kind: LongTermMemoryKind
  subject_id: string | null
  content: string
  epistemic: MemoryEpistemic
  portable: number
  status: MemoryLifecycleStatus
  confidence: number
  importance: number
  provenance_json: string
  supersedes_id: string | null
  tags_json: string
  embedding_json: string | null
  embedding_model: string | null
  created_at: number
  updated_at: number
  last_accessed_at: number | null
  expires_at: number | null
  version: number
}

type RedactionRow = {
  agent_id: string
  subject_id: string
  scope_key: string
  disabled: number
  erased_before_at: number
  updated_at: number
}

type ListFilter = Parameters<LongTermMemoryStore['listEntries']>[0]
type RetentionRow = Pick<MemoryRow, 'id' | 'status' | 'importance' | 'updated_at' | 'last_accessed_at' | 'expires_at'>
type SubjectPurgeRow = Pick<MemoryRow, 'id' | 'subject_id' | 'provenance_json'>

function toEntry(row: MemoryRow): LongTermMemoryEntry {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    scope: parseUnifiedScopeKey(row.scope_key),
    kind: row.kind,
    subjectId: row.subject_id,
    content: row.content,
    epistemic: row.epistemic,
    portable: row.portable === 1,
    status: row.status,
    confidence: row.confidence,
    importance: row.importance,
    provenance: JSON.parse(row.provenance_json) as MemoryProvenance,
    supersedesId: row.supersedes_id,
    tags: JSON.parse(row.tags_json) as string[],
    embedding: row.embedding_json === null ? null : JSON.parse(row.embedding_json) as number[],
    embeddingModel: row.embedding_model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at,
    expiresAt: row.expires_at,
    version: row.version,
  }
}

function toRedactionRule(row: RedactionRow): MemoryRedactionRule {
  return {
    agentId: row.agent_id,
    subjectId: row.subject_id,
    scopeKey: row.scope_key === '' ? null : row.scope_key,
    disabled: row.disabled === 1,
    erasedBeforeAt: row.erased_before_at,
    updatedAt: row.updated_at,
  }
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && !Number.isNaN(value) ? Math.max(min, Math.min(max, value)) : fallback
}

function rankByScore(scores: ReadonlyMap<string, number>): string[] {
  return [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}

function rankSearchHits(entries: readonly LongTermMemoryEntry[], query: HybridSearchQuery): HybridSearchHit[] {
  const bm25Scores = scoreBm25Candidates(query.queryText, entries.map(entry => ({
    id: entry.id,
    text: `${entry.content} ${entry.tags.join(' ')}`,
  })))
  const vectorScores = new Map<string, number>()
  const queryEmbedding = query.queryEmbedding
  if (queryEmbedding?.length) {
    for (const entry of entries) {
      if (entry.embedding?.length !== queryEmbedding.length) continue
      if (query.embeddingModel !== undefined && entry.embeddingModel !== null && query.embeddingModel !== entry.embeddingModel) continue
      const similarity = cosineSimilarity(queryEmbedding, entry.embedding)
      if (similarity > 0) vectorScores.set(entry.id, similarity)
    }
  }

  const rrfScores = computeRrfScores([rankByScore(bm25Scores), rankByScore(vectorScores)], 60)
  const hits: HybridSearchHit[] = []
  for (const entry of entries) {
    const rrfScore = rrfScores.get(entry.id)
    if (rrfScore === undefined) continue
    hits.push({ entry, bm25Score: bm25Scores.get(entry.id) ?? 0, vectorScore: vectorScores.get(entry.id) ?? 0, rrfScore })
  }
  return hits.sort((a, b) => b.rrfScore - a.rrfScore
    || b.entry.importance - a.entry.importance
    || b.entry.updatedAt - a.entry.updatedAt)
    .slice(0, Math.floor(clamp(query.limit, 1, 100, 10)))
}

export function createSqliteLongTermMemoryStore(db: DatabaseSync): LongTermMemoryStore {
  const findEntryById = db.prepare('SELECT * FROM long_term_memories WHERE id = ?')

  function readRedactions(agentId: string, subjectId?: string): MemoryRedactionRule[] {
    const filterSubject = subjectId !== undefined
    const rows = db.prepare(`
      SELECT * FROM memory_redactions WHERE agent_id = ?${filterSubject ? ' AND subject_id = ?' : ''}
      ORDER BY subject_id, scope_key
    `).all(...(filterSubject ? [agentId, subjectId] : [agentId])) as RedactionRow[]
    return rows.map(toRedactionRule)
  }

  function writeRedaction(rule: Omit<MemoryRedactionRule, 'disabled'> & { readonly disabled?: boolean }): MemoryRedactionRule {
    const key = [rule.agentId, rule.subjectId, rule.scopeKey ?? ''] as const
    const previous = db.prepare(`
      SELECT disabled, erased_before_at FROM memory_redactions WHERE agent_id = ? AND subject_id = ? AND scope_key = ?
    `).get(...key) as Pick<RedactionRow, 'disabled' | 'erased_before_at'> | undefined
    const disabled = rule.disabled ?? (previous?.disabled === 1)
    const erasedBeforeAt = Math.max(rule.erasedBeforeAt, previous?.erased_before_at ?? rule.erasedBeforeAt)
    if (previous) {
      db.prepare(`
        UPDATE memory_redactions SET disabled = ?, erased_before_at = ?, updated_at = ?
        WHERE agent_id = ? AND subject_id = ? AND scope_key = ?
      `).run(disabled ? 1 : 0, erasedBeforeAt, rule.updatedAt, ...key)
    } else {
      db.prepare(`
        INSERT INTO memory_redactions (agent_id, subject_id, scope_key, disabled, erased_before_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(...key, disabled ? 1 : 0, erasedBeforeAt, rule.updatedAt)
    }
    return { ...rule, scopeKey: key[2] === '' ? null : key[2], disabled, erasedBeforeAt }
  }

  function readVisibleEntries(filter: ListFilter, statuses: readonly MemoryLifecycleStatus[], limit?: number): LongTermMemoryEntry[] {
    const viewer = assertValidUnifiedScopeKey(filter.viewerScope)
    if (!statuses.length || filter.kinds?.length === 0) return []

    const distinctStatuses = [...new Set(statuses)]
    const conditions = ['agent_id = ?', `status IN (${distinctStatuses.map(() => '?').join(', ')})`]
    const bindings: string[] = [viewer.agentId, ...distinctStatuses]
    if (viewer.trustDomain === 'public') {
      conditions.push("trust_domain = 'public'")
      conditions.push(filter.includePortableCrossScope === true ? '(scope_key = ? OR portable = 1)' : 'scope_key = ?')
      bindings.push(serializeUnifiedScopeKey(viewer))
    }
    if (filter.kinds) {
      const kinds = [...new Set(filter.kinds)]
      conditions.push(`kind IN (${kinds.map(() => '?').join(', ')})`)
      bindings.push(...kinds)
    }
    if (filter.subjectId !== undefined) {
      conditions.push('subject_id = ?')
      bindings.push(filter.subjectId)
    }

    const rows = db.prepare(`
      SELECT * FROM long_term_memories WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC, id
    `).iterate(...bindings)
    const entries: LongTermMemoryEntry[] = []
    let rules: MemoryRedactionRule[] | undefined
    for (const row of rows) {
      const entry = toEntry(row as MemoryRow)
      // SQL handles the requested lifecycle statuses before the domain visibility check.
      if (!canScopeReadLongTermEntry(viewer, { ...entry, status: 'active' }, filter)) continue
      // The open cursor keeps the rule lookup in the same SQLite read snapshot.
      rules ??= readRedactions(viewer.agentId)
      if (isEntryRedactedByRules(entry, rules)) continue
      entries.push(entry)
      if (entries.length === limit) break
    }
    return entries
  }

  return {
    async upsertEntry(input) {
      const scope = assertValidUnifiedScopeKey(input.scope)
      const scopeKey = serializeUnifiedScopeKey(scope)
      if (!input.content.trim()) throw new Error('Long-term memory content must be non-empty')
      if (!Number.isInteger(input.provenance.occurredAt)) throw new Error('Memory provenance.occurredAt must be a finite integer')
      if (input.epistemic === 'observed' && !input.provenance.receiptId?.trim()) {
        throw new Error('Observed long-term memory requires a non-empty provenance.receiptId')
      }
      const id = input.id ?? randomUUID()
      if (input.supersedesId === id) throw new Error('A long-term memory entry cannot supersede itself')
      const subjectId = input.subjectId ?? null

      return runSqliteTransaction(db, () => {
        const previousRow = findEntryById.get(id) as MemoryRow | undefined
        if (previousRow && previousRow.agent_id !== scope.agentId) {
          throw new Error('Long-term memory ID already belongs to another agent')
        }
        const previous = previousRow ? toEntry(previousRow) : null
        const rules = readRedactions(scope.agentId)
        const proposed = { scope, scopeKey, subjectId, provenance: input.provenance, createdAt: previous?.createdAt ?? input.now }
        if (previous?.status === 'redacted'
          || (previous && isEntryRedactedByRules(previous, rules))
          || isEntryRedactedByRules(proposed, rules)) {
          throw new Error('Cannot write a redacted long-term memory entry')
        }

        if (input.supersedesId !== undefined) {
          const result = db.prepare(`
            UPDATE long_term_memories SET status = 'superseded', updated_at = ?, version = version + 1
            WHERE id = ? AND agent_id = ? AND status != 'redacted'
          `).run(input.now, input.supersedesId, scope.agentId)
          if (Number(result.changes) !== 1) throw new Error('Superseded long-term memory entry must exist under the same agent and must not be redacted')
        }

        const fields = [
          scopeKey, scope.trustDomain, scope.agentId, scope.scopeKind, scope.scopeId,
          input.kind, subjectId, input.content, input.epistemic, input.portable === true ? 1 : 0,
          clamp(input.confidence, 0, 1, 0.8), clamp(input.importance, 0, 1, 0.5),
          JSON.stringify(input.provenance), input.supersedesId ?? null, JSON.stringify(input.tags ?? []),
          input.embedding === undefined ? null : JSON.stringify(input.embedding), input.embeddingModel ?? null,
          input.now, input.expiresAt ?? null,
        ]
        if (previousRow) {
          db.prepare(`
            UPDATE long_term_memories SET scope_key = ?, trust_domain = ?, agent_id = ?, scope_kind = ?, scope_id = ?,
              kind = ?, subject_id = ?, content = ?, epistemic = ?, portable = ?, confidence = ?, importance = ?,
              provenance_json = ?, supersedes_id = ?, tags_json = ?, embedding_json = ?, embedding_model = ?,
              updated_at = ?, expires_at = ?, status = 'active', version = version + 1
            WHERE id = ?
          `).run(...fields, id)
        } else {
          db.prepare(`
            INSERT INTO long_term_memories (
              scope_key, trust_domain, agent_id, scope_kind, scope_id, kind, subject_id, content, epistemic, portable,
              confidence, importance, provenance_json, supersedes_id, tags_json, embedding_json, embedding_model,
              updated_at, expires_at, id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(...fields, id, input.now)
        }
        const saved = findEntryById.get(id) as MemoryRow | undefined
        if (!saved) throw new Error('Could not read the saved long-term memory entry')
        return toEntry(saved)
      })
    },

    async getEntry(id) {
      const row = findEntryById.get(id) as MemoryRow | undefined
      return row ? toEntry(row) : null
    },

    async listEntries(filter) {
      return readVisibleEntries(filter, filter.statuses ?? ['active'], Math.floor(clamp(filter.limit, 1, 500, 50)))
    },

    async hybridSearch(query) {
      const now = query.now
      const search = () => {
        const entries = readVisibleEntries({ ...query, now: now ?? Date.now() }, ['active'])
        const hits = rankSearchHits(entries, query)
        if (now === undefined || !hits.length) return hits

        const touch = db.prepare('UPDATE long_term_memories SET last_accessed_at = ? WHERE id = ?')
        return hits.map(hit => {
          const { entry } = hit
          if (entry.lastAccessedAt !== null && entry.lastAccessedAt >= now) return hit
          touch.run(now, entry.id)
          return { ...hit, entry: { ...entry, lastAccessedAt: now } }
        })
      }
      return now === undefined ? search() : runSqliteTransaction(db, search)
    },

    async recordRedaction(rule) {
      return runSqliteTransaction(db, () => writeRedaction(rule))
    },

    async getRedactions(agentId, subjectId) {
      return readRedactions(agentId, subjectId)
    },

    async applyRetention(scope, policy, now) {
      const validScope = assertValidUnifiedScopeKey(scope)
      const scopeKey = serializeUnifiedScopeKey(validScope)
      return runSqliteTransaction(db, () => {
        const rows = db.prepare(`
          SELECT id, status, importance, updated_at, last_accessed_at, expires_at FROM long_term_memories
          WHERE agent_id = ? AND scope_key = ?
        `).all(validScope.agentId, scopeKey) as RetentionRow[]
        const { archiveIds, purgeIds } = selectRetentionTargets(rows.map(row => ({
          id: row.id,
          status: row.status,
          importance: row.importance,
          updatedAt: row.updated_at,
          lastAccessedAt: row.last_accessed_at,
          expiresAt: row.expires_at,
        })), policy, now)

        const archive = db.prepare("UPDATE long_term_memories SET status = 'archived', updated_at = ?, version = version + 1 WHERE id = ?")
        const purge = db.prepare('DELETE FROM long_term_memories WHERE id = ?')
        for (const id of archiveIds) archive.run(now, id)
        for (const id of purgeIds) purge.run(id)
        return { archived: archiveIds.length, purged: purgeIds.length }
      })
    },

    async purgeSubject(agentId, subjectId, scope, now = Date.now()) {
      const validScope = scope ? assertValidUnifiedScopeKey(scope) : null
      if (validScope && validScope.agentId !== agentId) throw new Error('Purge scope must belong to the requested agent')
      const scopeKey = validScope ? serializeUnifiedScopeKey(validScope) : null

      return runSqliteTransaction(db, () => {
        writeRedaction({ agentId, subjectId, scopeKey, erasedBeforeAt: now, updatedAt: now })
        const rows = db.prepare(`
          SELECT id, subject_id, provenance_json FROM long_term_memories WHERE agent_id = ?${scopeKey === null ? '' : ' AND scope_key = ?'}
        `).all(...(scopeKey === null ? [agentId] : [agentId, scopeKey])) as SubjectPurgeRow[]
        const scrub = db.prepare(`
          UPDATE long_term_memories SET status = 'redacted', content = '', embedding_json = NULL, tags_json = '[]',
            provenance_json = ?, updated_at = ?, version = version + 1 WHERE id = ?
        `)
        let redactedEntries = 0
        for (const row of rows) {
          const { excerpt: _excerpt, ...provenance } = JSON.parse(row.provenance_json) as MemoryProvenance
          if (row.subject_id !== subjectId && provenance.authorId !== subjectId) continue
          redactedEntries += Number(scrub.run(JSON.stringify(provenance), now, row.id).changes)
        }
        return { redactedEntries }
      })
    },

    async redactEntry(id, { agentId, now = Date.now(), expectedVersion }) {
      return runSqliteTransaction(db, () => {
        const row = findEntryById.get(id) as MemoryRow | undefined
        if (!row || row.agent_id !== agentId || row.status === 'redacted' ||
            (expectedVersion !== undefined && row.version !== expectedVersion)) return false
        const { excerpt: _excerpt, ...provenance } = JSON.parse(row.provenance_json) as MemoryProvenance
        const result = db.prepare(`
          UPDATE long_term_memories SET status = 'redacted', content = '', embedding_json = NULL, embedding_model = NULL,
            tags_json = '[]', provenance_json = ?, updated_at = ?, version = version + 1
          WHERE id = ? AND agent_id = ? AND status != 'redacted'
        `).run(JSON.stringify(provenance), now, id, agentId)
        return Number(result.changes) === 1
      })
    },

    async addEntryEmbedding(id, { agentId, expectedVersion, embedding, embeddingModel, now }) {
      if (!embedding.length || !embedding.every(Number.isFinite) || !embeddingModel.trim()) return false
      return runSqliteTransaction(db, () => {
        const row = findEntryById.get(id) as MemoryRow | undefined
        if (!row || row.agent_id !== agentId || row.status !== 'active' || row.version !== expectedVersion ||
            (row.expires_at !== null && row.expires_at <= now)) return false
        const entry = toEntry(row)
        if (entry.embedding?.length || isEntryRedactedByRules(entry, readRedactions(agentId))) return false
        const result = db.prepare(`
          UPDATE long_term_memories SET embedding_json = ?, embedding_model = ?, version = version + 1 WHERE id = ?
        `).run(JSON.stringify(embedding), embeddingModel, id)
        return Number(result.changes) === 1
      })
    },
  }
}
