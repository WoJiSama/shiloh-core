import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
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
} from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  canScopeReadLongTermEntry,
  computeRrfScores,
  isEntryRedactedByRules,
  parseUnifiedScopeKey,
  scoreBm25Candidates,
  selectRetentionTargets,
  serializeUnifiedScopeKey,
  tokenizeForSearch,
} from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { isMemoryVectorCandidate, matchLongTermMemory, maxMemoryVectorCandidates, memoryHealth, memoryPageOffset, rankMemoryVectors } from '../../../../plugin-sdk/modules/storage/domain/longTermMemoryMatching.js'
import { runSqliteTransaction } from './sqliteDatabase.js'
import { advanceMemoryDeletionGeneration, assertMemoryDeletionGeneration, readMemoryDeletionGeneration } from './sqliteMemoryDeletion.js'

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
  embedding_dimensions?: number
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
type LexicalSearchRow = Pick<MemoryRow, 'id' | 'scope_key' | 'subject_id' | 'created_at' | 'provenance_json'> & {
  search_token_count: number | null
  matched_tokens: string | null
}

const maxCachedVectors = 1_024
const maxFtsQueryTokens = 12
const accessTouchStaleMs = 60_000
const selectColumnsWithoutEmbedding = `
  memory.id, memory.agent_id, memory.scope_key, memory.kind, memory.subject_id, memory.content,
  memory.epistemic, memory.portable, memory.status, memory.confidence, memory.importance,
  memory.provenance_json, memory.supersedes_id, memory.tags_json, NULL AS embedding_json,
  memory.embedding_model, memory.created_at, memory.updated_at, memory.last_accessed_at,
  memory.expires_at, memory.version
`

function parseEmbedding(json: string | null): number[] | null {
  return json === null ? null : JSON.parse(json) as number[]
}

function toEntry(row: MemoryRow, embedding: readonly number[] | null = parseEmbedding(row.embedding_json)): LongTermMemoryEntry {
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
    embedding,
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

function searchLimit(query: HybridSearchQuery): number {
  return Math.floor(clamp(query.limit, 1, 100, 10))
}

function rankSearchHits(
  entries: readonly LongTermMemoryEntry[],
  query: HybridSearchQuery,
  vectorScores: ReadonlyMap<string, number>,
): HybridSearchHit[] {
  const bm25Scores = scoreBm25Candidates(query.queryText, entries.map(entry => ({
    id: entry.id,
    text: `${entry.content} ${entry.tags.join(' ')}`,
  })))
  const rrfScores = computeRrfScores([rankByScore(bm25Scores), [...vectorScores.keys()]], 60)
  const hits: HybridSearchHit[] = []
  for (const entry of entries) {
    const rrfScore = rrfScores.get(entry.id)
    if (rrfScore === undefined) continue
    hits.push({ entry, bm25Score: bm25Scores.get(entry.id) ?? 0, vectorScore: vectorScores.get(entry.id) ?? 0, rrfScore })
  }
  return hits.sort((a, b) => b.rrfScore - a.rrfScore
    || b.entry.importance - a.entry.importance
    || b.entry.updatedAt - a.entry.updatedAt)
}

function createMemorySearchIndex(db: DatabaseSync) {
  const insert = db.prepare('INSERT INTO long_term_memories_fts (entry_id, tokens) VALUES (?, ?)')
  const setTokenCount = db.prepare('UPDATE long_term_memories SET search_token_count = ? WHERE id = ?')
  const remove = db.prepare('DELETE FROM long_term_memories_fts WHERE entry_id = ?')
  return {
    insert(id: string, content: string, tags: readonly string[]) {
      const tokens = tokenizeForSearch(`${content} ${tags.join(' ')}`)
      insert.run(id, tokens.join(' '))
      setTokenCount.run(tokens.length, id)
    },
    remove(id: string) { remove.run(id) },
  }
}

/** Runs inside the v3 migration transaction. */
export function backfillSqliteLongTermMemoryIndex(db: DatabaseSync): void {
  const index = createMemorySearchIndex(db)
  const rows = db.prepare("SELECT id, content, tags_json FROM long_term_memories WHERE status = 'active'").all() as
    Pick<MemoryRow, 'id' | 'content' | 'tags_json'>[]
  for (const row of rows) index.insert(row.id, row.content, JSON.parse(row.tags_json) as string[])
}

export function createSqliteLongTermMemoryStore(db: DatabaseSync): LongTermMemoryStore {
  const findEntryById = db.prepare('SELECT * FROM long_term_memories WHERE id = ?')
  const searchIndex = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'long_term_memories_fts'").get()
    ? createMemorySearchIndex(db)
    : undefined
  const vectorCache = new Map<string, { version: number; vector: readonly number[] }>()

  function readCachedEmbedding(row: MemoryRow): readonly number[] | null {
    const cached = vectorCache.get(row.id)
    if (cached) vectorCache.delete(row.id)
    if (row.embedding_json === null) return null
    const vector = cached?.version === row.version ? cached.vector : Object.freeze(parseEmbedding(row.embedding_json)!)
    vectorCache.set(row.id, { version: row.version, vector })
    if (vectorCache.size > maxCachedVectors) vectorCache.delete(vectorCache.keys().next().value!)
    return vector
  }

  function removeFromSearch(id: string): void {
    vectorCache.delete(id)
    searchIndex?.remove(id)
  }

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

  function visibilityFilter(filter: ListFilter, statuses: readonly MemoryLifecycleStatus[]) {
    const viewer = assertValidUnifiedScopeKey(filter.viewerScope)
    if (!statuses.length || filter.kinds?.length === 0) return null

    const distinctStatuses = [...new Set(statuses.filter(status => status !== 'redacted'))]
    if (!distinctStatuses.length) return null
    const conditions = ['memory.agent_id = ?', `memory.status IN (${distinctStatuses.map(() => '?').join(', ')})`]
    const bindings: SQLInputValue[] = [viewer.agentId, ...distinctStatuses]
    if (viewer.trustDomain === 'public') conditions.push("memory.trust_domain = 'public'")
    if (filter.entryTrustDomain) {
      conditions.push('memory.trust_domain = ?')
      bindings.push(filter.entryTrustDomain)
    }
    if (filter.entryScopeKind) {
      conditions.push('memory.scope_kind = ?')
      bindings.push(filter.entryScopeKind)
    }
    const ownerWide = filter.ownerWide && !filter.exactScopeOnly && viewer.trustDomain === 'owner' && viewer.ownerUserId !== undefined
    if (ownerWide) {
      conditions.push("memory.trust_domain = 'owner'")
    } else if (filter.exactScopeOnly || viewer.trustDomain === 'public' || viewer.ownerUserId !== undefined) {
      conditions.push('memory.scope_key = ?')
      bindings.push(serializeUnifiedScopeKey(viewer))
    } else {
      conditions.push("length(memory.scope_key) - length(replace(memory.scope_key, ':', '')) = 3")
    }
    conditions.push(`CASE
      WHEN memory.trust_domain <> 'public' THEN 1
      WHEN json_valid(memory.provenance_json) THEN json_extract(memory.provenance_json, '$.sourceScopeKey') = memory.scope_key
      ELSE 0 END`)
    if (filter.kinds) {
      const kinds = [...new Set(filter.kinds)]
      conditions.push(`memory.kind IN (${kinds.map(() => '?').join(', ')})`)
      bindings.push(...kinds)
    }
    if (filter.entryId !== undefined) {
      conditions.push('memory.id = ?')
      bindings.push(filter.entryId)
    }
    if (filter.missingEmbedding) conditions.push("(memory.embedding_json IS NULL OR memory.embedding_json = '[]')")
    if (filter.subjectId !== undefined) {
      conditions.push('memory.subject_id = ?')
      bindings.push(filter.subjectId)
    }
    if (filter.now !== undefined && !Number.isNaN(filter.now)) {
      conditions.push(filter.includeExpiredHistory
        ? "(memory.status <> 'active' OR memory.expires_at IS NULL OR memory.expires_at > ?)"
        : '(memory.expires_at IS NULL OR memory.expires_at > ?)')
      bindings.push(filter.now)
    }
    return { viewer, ownerWide, bindings, where: conditions.join(' AND ') }
  }

  function* visibleRows(filter: ListFilter, statuses: readonly MemoryLifecycleStatus[], vectorMetadata = false): IterableIterator<MemoryRow> {
    const visibility = visibilityFilter(filter, statuses)
    if (!visibility) return
    const { viewer, ownerWide, where, bindings } = visibility
    const includeEmbeddings = filter.includeEmbeddings !== false
    const selectClause = includeEmbeddings ? 'memory.*' : selectColumnsWithoutEmbedding
    const dimensions = vectorMetadata ? ', COALESCE(json_array_length(memory.embedding_json), 0) AS embedding_dimensions' : ''
    const rows = db.prepare(`
      SELECT ${selectClause}${dimensions} FROM long_term_memories AS memory WHERE ${where} ORDER BY memory.updated_at DESC, memory.id
    `).iterate(...bindings)
    let rules: MemoryRedactionRule[] | undefined
    for (const result of rows) {
      const row = result as MemoryRow
      const entry = toEntry(row, null)
      // SQL handles the requested lifecycle statuses before the domain visibility check.
      if (ownerWide ? entry.scope.ownerUserId !== viewer.ownerUserId : !canScopeReadLongTermEntry(viewer, { ...entry, status: 'active', expiresAt: null }, filter)) continue
      // The open cursor keeps the rule lookup in the same SQLite read snapshot.
      rules ??= readRedactions(viewer.agentId)
      if (isEntryRedactedByRules(entry, rules)) continue
      yield row
    }
  }

  function readVisiblePage(filter: ListFilter, countAll: boolean) {
    const entries: LongTermMemoryEntry[] = []
    const offset = memoryPageOffset(filter.offset)
    const limit = Math.floor(clamp(filter.limit, 1, 500, 50))
    let total = 0
    for (const row of visibleRows(filter, filter.statuses ?? ['active'])) {
      if (total++ >= offset && entries.length < limit) entries.push(toEntry(row, readCachedEmbedding(row)))
      if (!countAll && entries.length === limit) break
    }
    return { items: entries, total }
  }

  function searchLexically(query: HybridSearchQuery) {
    const visibility = visibilityFilter(query, ['active'])
    if (!visibility) return { items: [], total: 0 }
    const { viewer, ownerWide, where, bindings } = visibility
    const allTokens = [...new Set(tokenizeForSearch(query.queryText))]
    if (!allTokens.length) return { items: [], total: 0 }
    const bounded = allTokens.length > maxFtsQueryTokens
    const tokens = bounded ? allTokens.slice(0, maxFtsQueryTokens) : allTokens
    // unicode61 treats standalone underscores as punctuation. Canonical BM25 can match them.
    if (tokens.some(token => /^_+$/u.test(token))) return undefined
    const match = tokens.map(token => `"${token}"`).join(' OR ')
    const rules = readRedactions(viewer.agentId)
    const rows = db.prepare(`
      WITH matches AS MATERIALIZED (
        SELECT entry_id, tokens FROM long_term_memories_fts WHERE long_term_memories_fts MATCH ?
      )
      SELECT memory.id, memory.scope_key, memory.subject_id, memory.created_at,
             ${rules.length ? 'memory.provenance_json' : 'NULL AS provenance_json'},
             memory.search_token_count, matches.tokens AS matched_tokens
      FROM long_term_memories AS memory LEFT JOIN matches ON matches.entry_id = memory.id
      WHERE ${where} ORDER BY memory.updated_at DESC, memory.id
    `).iterate(match, ...bindings)
    const candidates: { id: string; text: string }[] = []
    let documentCount = 0
    let totalLength = 0
    for (const result of rows) {
      const row = result as LexicalSearchRow
      if (ownerWide && parseUnifiedScopeKey(row.scope_key).ownerUserId !== viewer.ownerUserId) continue
      if (rules.length && isEntryRedactedByRules({
        scope: parseUnifiedScopeKey(row.scope_key), scopeKey: row.scope_key, subjectId: row.subject_id,
        createdAt: row.created_at, provenance: JSON.parse(row.provenance_json) as MemoryProvenance,
      }, rules)) continue
      if (row.search_token_count === null) return undefined
      documentCount++
      totalLength += row.search_token_count
      if (row.matched_tokens !== null) candidates.push({ id: row.id, text: row.matched_tokens })
    }
    const bm25Scores = scoreBm25Candidates(bounded ? tokens.join(' ') : query.queryText, candidates, { documentCount, totalLength })
    const offset = memoryPageOffset(query.offset)
    const ranking = rankByScore(bm25Scores)
    const items = ranking.slice(offset, offset + searchLimit(query)).map((id, index) => ({
      entry: toEntry(findEntryById.get(id) as MemoryRow),
      vectorScore: 0,
      bm25Score: bm25Scores.get(id)!,
      rrfScore: 1 / (61 + offset + index),
    }))
    return { items, total: ranking.length }
  }

  function* matchingEntries(input: Pick<Parameters<LongTermMemoryStore['upsertEntry']>[0], 'scope' | 'kind' | 'subjectId' | 'now' | 'embedding'>) {
    for (const row of visibleRows({ viewerScope: input.scope, exactScopeOnly: true, kinds: [input.kind], now: input.now,
      ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }), includeEmbeddings: Boolean(input.embedding?.length),
    }, ['active'])) yield toEntry(row)
  }

  function readSearchHit(id: string) {
    const row = findEntryById.get(id) as MemoryRow
    return toEntry(row, readCachedEmbedding(row))
  }

  function searchPage(query: HybridSearchQuery) {
    return runSqliteTransaction(db, () => {
      const filter = { ...query, offset: 0, now: query.now ?? Date.now() }
      const statuses = query.statuses ?? ['active']
      const lexicalHits = searchIndex && !query.queryEmbedding?.length &&
        statuses.length === 1 && statuses[0] === 'active' ? searchLexically({ ...filter, offset: query.offset ?? 0 }) : undefined
      if (lexicalHits) return lexicalHits
      const documents: LongTermMemoryEntry[] = []
      // Read embedding JSON only after the visibility, dimension, model and recency checks.
      const candidateIds: string[] = []
      const wantsVectors = Boolean(query.queryEmbedding?.length)
      for (const row of visibleRows({ ...filter, includeEmbeddings: false }, statuses, wantsVectors)) {
        documents.push(toEntry(row, null))
        if (candidateIds.length < maxMemoryVectorCandidates &&
          isMemoryVectorCandidate(query, row.embedding_dimensions ?? 0, row.embedding_model)) candidateIds.push(row.id)
      }
      const vectors = rankMemoryVectors(candidateIds.map(readSearchHit), query)
      const hits = rankSearchHits(documents, query, vectors)
      const offset = memoryPageOffset(query.offset)
      const items = hits.slice(offset, offset + searchLimit(query)).map(hit => ({
        ...hit, entry: readSearchHit(hit.entry.id),
      }))
      return { items, total: hits.length }
    }, 'deferred')
  }

  return {
    async getDeletionGeneration(agentId) {
      return readMemoryDeletionGeneration(db, agentId)
    },
    async findExactEntry(input) {
      const exact = matchLongTermMemory(matchingEntries(input), { ...input, scopeKey: serializeUnifiedScopeKey(input.scope) }, true)
      return exact ? readSearchHit(exact.id) : null
    },

    async upsertEntry(input) {
      const scope = assertValidUnifiedScopeKey(input.scope)
      const scopeKey = serializeUnifiedScopeKey(scope)
      if ((scope.trustDomain === 'public' || scope.ownerUserId !== undefined) && input.provenance.sourceScopeKey !== scopeKey) {
        throw new Error('Long-term memory provenance must belong to the same scope')
      }
      if (!input.content.trim()) throw new Error('Long-term memory content must be non-empty')
      if (!Number.isInteger(input.provenance.occurredAt)) throw new Error('Memory provenance.occurredAt must be a finite integer')
      if (input.epistemic === 'observed' && !input.provenance.receiptId?.trim()) {
        throw new Error('Observed long-term memory requires a non-empty provenance.receiptId')
      }
      const id = input.id ?? randomUUID()
      if (input.supersedesId === id) throw new Error('A long-term memory entry cannot supersede itself')
      const subjectId = input.subjectId ?? null

      return runSqliteTransaction(db, () => {
        assertMemoryDeletionGeneration(db, scope.agentId, input.expectedDeletionGeneration)
        const previousRow = findEntryById.get(id) as MemoryRow | undefined
        if (previousRow && previousRow.scope_key !== scopeKey) {
          throw new Error('Long-term memory ID already belongs to another scope')
        }
        const previous = previousRow ? toEntry(previousRow) : null
        const rules = readRedactions(scope.agentId)
        const proposed = { scope, scopeKey, subjectId, provenance: input.provenance, createdAt: previous?.createdAt ?? input.now }
        if (previous?.status === 'redacted'
          || (previous && isEntryRedactedByRules(previous, rules))
          || isEntryRedactedByRules(proposed, rules)) {
          throw new Error('Cannot write a redacted long-term memory entry')
        }

        if (input.expectedVersion !== undefined && previous?.version !== input.expectedVersion) throw new Error('memory_version_conflict')
        if (input.deduplicate && !previous && !input.supersedesId) {
          const duplicate = matchLongTermMemory(matchingEntries(input), { ...input, scopeKey })
          if (duplicate) {
            const existing = toEntry(findEntryById.get(duplicate.id) as MemoryRow)
            if (input.deduplicate === 'keep') return existing
            const updatedAt = Math.max(duplicate.updatedAt, input.now)
            db.prepare('UPDATE long_term_memories SET updated_at = ?, version = version + 1 WHERE id = ?').run(updatedAt, duplicate.id)
            return { ...existing, updatedAt, version: existing.version + 1 }
          }
        }

        if (input.supersedesId !== undefined) {
          const expected = input.expectedSupersededVersion
          const activeScopeCheck = expected === undefined ? '' : `
            AND status = 'active' AND version = ? AND (expires_at IS NULL OR expires_at > ?)
          `
          const result = db.prepare(`
            UPDATE long_term_memories SET status = 'superseded', updated_at = ?, version = version + 1
            WHERE id = ? AND scope_key = ? AND status != 'redacted' ${activeScopeCheck}
          `).run(input.now, input.supersedesId, scopeKey, ...(expected === undefined ? [] : [expected, input.now]))
          if (Number(result.changes) !== 1) {
            throw new Error(expected === undefined
              ? 'Superseded long-term memory entry must be in the same scope and eligible for supersession'
              : 'Superseded long-term memory entry changed during consolidation')
          }
          removeFromSearch(input.supersedesId)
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
        vectorCache.delete(id)
        if (previousRow) searchIndex?.remove(id)
        searchIndex?.insert(id, input.content, input.tags ?? [])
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
      return readVisiblePage(filter, false).items
    },

    async getHealth(filter) {
      const rows = visibleRows({ ...filter, includeEmbeddings: false }, ['active'], true)
      return memoryHealth(rows, row => row.scope_key, row => !row.embedding_dimensions)
    },

    async listEntriesPage(filter) {
      return readVisiblePage(filter, true)
    },

    async setEntryStatus(id, options) {
      return runSqliteTransaction(db, () => {
        const scopeKey = serializeUnifiedScopeKey(options.scope)
        const agentId = options.scope.agentId
        assertMemoryDeletionGeneration(db, agentId, options.expectedDeletionGeneration)
        const from = options.status === 'active' ? 'archived' : 'active'
        const row = findEntryById.get(id) as MemoryRow | undefined
        if (!row || row.scope_key !== scopeKey || row.status !== from || row.version !== options.expectedVersion ||
          (row.expires_at !== null && row.expires_at <= options.now)) return null
        const entry = toEntry(row)
        if (isEntryRedactedByRules(entry, readRedactions(agentId))) return null
        db.prepare('UPDATE long_term_memories SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?')
          .run(options.status, options.now, id)
        if (options.status === 'active') searchIndex?.insert(id, entry.content, entry.tags)
        else removeFromSearch(id)
        return { ...entry, status: options.status, updatedAt: options.now, version: entry.version + 1 }
      })
    },

    async hybridSearchPage(query) {
      return searchPage(query)
    },

    async hybridSearch(query) {
      const now = query.now
      const touchAccess = now !== undefined && query.touchAccess !== false
      const { items: hits } = searchPage(query)

      if (!touchAccess || !hits.length) return hits

      const staleIds = new Set<string>()
      for (const { entry } of hits) {
        if (entry.lastAccessedAt === null || now - entry.lastAccessedAt >= accessTouchStaleMs) {
          staleIds.add(entry.id)
        }
      }
      if (!staleIds.size) return hits

      runSqliteTransaction(db, () => {
        const touch = db.prepare(
          'UPDATE long_term_memories SET last_accessed_at = ? WHERE id = ? AND (last_accessed_at IS NULL OR last_accessed_at < ?)',
        )
        for (const id of staleIds) {
          touch.run(now, id, now)
        }
      }, 'immediate')

      return hits.map(hit => (
        staleIds.has(hit.entry.id)
          ? { ...hit, entry: { ...hit.entry, lastAccessedAt: now } }
          : hit
      ))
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
        for (const id of archiveIds) {
          archive.run(now, id)
          removeFromSearch(id)
        }
        for (const id of purgeIds) {
          purge.run(id)
          removeFromSearch(id)
        }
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
          SELECT id, subject_id, provenance_json FROM long_term_memories WHERE agent_id = ?${scopeKey === null ? '' : ` AND (scope_key = ? OR CASE WHEN json_valid(provenance_json)
            THEN json_extract(provenance_json, '$.sourceScopeKey') = ? ELSE 0 END)`}
        `).all(...(scopeKey === null ? [agentId] : [agentId, scopeKey, scopeKey])) as SubjectPurgeRow[]
        const scrub = db.prepare(`
          UPDATE long_term_memories SET status = 'redacted', content = '', embedding_json = NULL, embedding_model = NULL,
            tags_json = '[]', provenance_json = ?, updated_at = ?, version = version + 1 WHERE id = ?
        `)
        let redactedEntries = 0
        for (const row of rows) {
          const { excerpt: _excerpt, ...provenance } = JSON.parse(row.provenance_json) as MemoryProvenance
          if (row.subject_id !== subjectId && provenance.authorId !== subjectId) continue
          redactedEntries += Number(scrub.run(JSON.stringify(provenance), now, row.id).changes)
          removeFromSearch(row.id)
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
        removeFromSearch(id)
        advanceMemoryDeletionGeneration(db, agentId)
        return Number(result.changes) === 1
      })
    },

    async addEntryEmbedding(id, { agentId, expectedVersion, expectedDeletionGeneration, embedding, embeddingModel, now }) {
      if (!embedding.length || !embedding.every(Number.isFinite) || !embeddingModel.trim()) return false
      return runSqliteTransaction(db, () => {
        assertMemoryDeletionGeneration(db, agentId, expectedDeletionGeneration)
        const row = findEntryById.get(id) as MemoryRow | undefined
        if (!row || row.agent_id !== agentId || row.status !== 'active' || row.version !== expectedVersion ||
            (row.expires_at !== null && row.expires_at <= now)) return false
        const entry = toEntry(row)
        if (entry.embedding?.length || isEntryRedactedByRules(entry, readRedactions(agentId))) return false
        const result = db.prepare(`
          UPDATE long_term_memories SET embedding_json = ?, embedding_model = ?, version = version + 1 WHERE id = ?
        `).run(JSON.stringify(embedding), embeddingModel, id)
        vectorCache.delete(id)
        return Number(result.changes) === 1
      })
    },
  }
}
