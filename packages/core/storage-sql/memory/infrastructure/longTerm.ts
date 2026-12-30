import { randomUUID } from 'node:crypto'
import type { SqlExecutor } from '../../../contracts/persistence.js'
import type { HybridSearchHit, LongTermMemoryEntry, LongTermMemoryStore, MemoryRedactionRule } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { canScopeReadLongTermEntry, computeRrfScores, isEntryRedactedByRules,
  parseUnifiedScopeKey, scoreBm25Candidates, selectRetentionTargets, tokenizeForSearch } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { isMemoryVectorCandidate, matchLongTermMemory, maxMemoryVectorCandidates, memoryHealth, memoryPageOffset, rankMemoryVectors } from '../../../../plugin-sdk/modules/storage/domain/longTermMemoryMatching.js'
import { digest, limit, postings, scoped, tables, type MemoryContext } from './shared.js'

type Filter = Parameters<LongTermMemoryStore['listEntries']>[0]
interface IndexedEntry { entry: LongTermMemoryEntry; length: number }
interface SearchDocument extends IndexedEntry { dimensions: number }

function searchProjection(dialect: SqlExecutor['dialect']) {
  if (dialect === 'postgres') {
    const vector = "(payload_json::jsonb #> '{entry,embedding}')"
    return {
      payload: "(payload_json::jsonb #- '{entry,embedding}')::text",
      dimensions: `CASE WHEN jsonb_typeof(${vector}) = 'array' THEN jsonb_array_length(${vector}) ELSE 0 END`,
    }
  }
  return {
    payload: dialect === 'mysql'
      ? "CAST(JSON_REMOVE(payload_json, '$.entry.embedding') AS CHAR CHARACTER SET utf8mb4)"
      : "json_remove(payload_json, '$.entry.embedding')",
    dimensions: dialect === 'mysql'
      ? "CASE WHEN JSON_TYPE(JSON_EXTRACT(payload_json, '$.entry.embedding')) = 'ARRAY' THEN JSON_LENGTH(payload_json, '$.entry.embedding') ELSE 0 END"
      : "COALESCE(json_array_length(payload_json, '$.entry.embedding'), 0)",
  }
}

export function createLongTerm(ctx: MemoryContext) {
  const { db, scene, rows, get, put, write, read, remove } = ctx
  const entries = async (sql: SqlExecutor, agentId: string, sceneId?: string) =>
    (await rows<IndexedEntry>(sql, tables.entries, ' AND agent_id = ?' + (sceneId === undefined ? '' : ' AND scene_id = ?'),
      sceneId === undefined ? [digest(agentId)] : [digest(agentId), sceneId])).map(row => row.value)
  const find = async (sql: SqlExecutor, id: string) => (await get<IndexedEntry>(sql, tables.entries, id))?.entry ?? null
  const rules = async (sql: SqlExecutor, agentId: string, subjectId?: string) =>
    (await rows<MemoryRedactionRule>(sql, tables.rules, ' AND agent_id = ?', [digest(agentId)]))
      .map(row => row.value).filter(rule => subjectId === undefined || rule.subjectId === subjectId)
  const removePostings = (sql: SqlExecutor, id: string) =>
    sql.execute('DELETE FROM ' + postings + ' WHERE ' + scoped + ' AND record_id = ?', [...ctx.partition, id])

  async function save(sql: SqlExecutor, entry: LongTermMemoryEntry, reindex = true): Promise<void> {
    let length = 0
    if (reindex) {
      await removePostings(sql, entry.id)
      if (entry.status === 'active') {
        const counts = new Map<string, number>()
        for (const term of tokenizeForSearch(entry.content + ' ' + entry.tags.join(' '))) {
          counts.set(term, (counts.get(term) ?? 0) + 1)
          length++
        }
        const terms = [...counts]
        for (let i = 0; i < terms.length; i += 96) {
          const batch = terms.slice(i, i + 96)
          await sql.execute('INSERT INTO ' + postings +
            ' (tenant_id, owner_user_id, actor_user_id, term_id, record_id, frequency_no) VALUES ' +
            batch.map(() => '(?,?,?,?,?,?)').join(','),
          batch.flatMap(([term, frequency]) => [...ctx.bindings, digest(term), entry.id, frequency]))
        }
      }
    } else {
      length = (await get<IndexedEntry>(sql, tables.entries, entry.id))?.length ?? 0
    }
    await put(sql, tables.entries, entry.id, { entry, length }, {
      agentId: entry.scope.agentId, scopeKey: entry.scopeKey, at: entry.updatedAt, state: entry.status,
    })
  }

  async function visible(sql: SqlExecutor, filter: Filter) {
    const viewer = scene(filter.viewerScope)
    const ownerWide = filter.ownerWide && !filter.exactScopeOnly && viewer.scope.trustDomain === 'owner' && viewer.scope.ownerUserId !== undefined
    const exact = filter.exactScopeOnly || viewer.scope.trustDomain === 'public' || (viewer.scope.ownerUserId !== undefined && !ownerWide)
    const statuses = (filter.statuses ?? ['active']).filter(status => status !== 'redacted')
    if (!statuses.length) return []
    const redactions = await rules(sql, viewer.scope.agentId)
    const { payload, dimensions } = searchProjection(sql.dialect)
    const visibilityArgs = [...ctx.partition, digest(viewer.scope.agentId), ...statuses,
      ...(exact ? [viewer.sceneId] : []), ...(filter.entryId === undefined ? [] : [filter.entryId])]
    const projected = await sql.query<{ payload_json: string; dimensions: number }>(
      `SELECT ${payload} AS payload_json, ${dimensions} AS dimensions FROM ${tables.entries} WHERE ${scoped} AND agent_id = ?
        AND record_state IN (${statuses.map(() => '?').join(',')})` +
        (exact ? ' AND scene_id = ?' : '') + (filter.entryId === undefined ? '' : ' AND record_id = ?'), visibilityArgs)
    return projected.map((row): SearchDocument => {
      const indexed = JSON.parse(row.payload_json) as IndexedEntry
      return { entry: { ...indexed.entry, embedding: null }, length: indexed.length, dimensions: Number(row.dimensions) }
    })
      .filter(({ entry, dimensions }) =>
        entry.status !== 'redacted' && statuses.includes(entry.status)
        && (filter.entryId === undefined || filter.entryId === entry.id)
        && (!filter.missingEmbedding || !dimensions) && (filter.kinds === undefined || filter.kinds.includes(entry.kind))
        && (filter.subjectId === undefined || filter.subjectId === entry.subjectId)
        && (filter.entryTrustDomain === undefined || filter.entryTrustDomain === entry.scope.trustDomain)
        && (filter.entryScopeKind === undefined || filter.entryScopeKind === entry.scope.scopeKind)
        && (filter.now === undefined || entry.expiresAt === null || entry.expiresAt > filter.now ||
          (filter.includeExpiredHistory && entry.status !== 'active'))
        && (ownerWide ? entry.scope.trustDomain === 'owner' && entry.scope.ownerUserId === viewer.scope.ownerUserId
          : canScopeReadLongTermEntry(viewer.scope, { ...entry, status: 'active', expiresAt: null }, filter))
        && (entry.scope.trustDomain !== 'public' || entry.provenance.sourceScopeKey === entry.scopeKey)
        && !isEntryRedactedByRules(entry, redactions))
      .sort((a, b) => b.entry.updatedAt - a.entry.updatedAt || compareId(a.entry.id, b.entry.id))
  }

  async function loadEntries(sql: SqlExecutor, ids: readonly string[]) {
    const result = new Map<string, LongTermMemoryEntry>()
    for (let start = 0; start < ids.length; start += maxMemoryVectorCandidates) {
      const batch = ids.slice(start, start + maxMemoryVectorCandidates)
      const records = await rows<IndexedEntry>(sql, tables.entries, ` AND record_id IN (${batch.map(() => '?').join(',')})`, batch)
      for (const { id, value } of records) result.set(id, value.entry)
    }
    return result
  }

  const scrub = (sql: SqlExecutor, entry: LongTermMemoryEntry, now: number) => {
    const { excerpt: _excerpt, ...provenance } = entry.provenance
    return save(sql, { ...entry, provenance, status: 'redacted', content: '', tags: [], embedding: null,
      embeddingModel: null, updatedAt: now, version: entry.version + 1 })
  }
  async function saveRule(sql: SqlExecutor, rule: MemoryRedactionRule) {
    if (rule.scopeKey !== null) {
      const target = scene(parseUnifiedScopeKey(rule.scopeKey))
      if (target.scope.agentId !== rule.agentId || target.scopeKey !== rule.scopeKey) throw new Error('Invalid redaction scene')
    }
    const id = ctx.ruleId(rule.agentId, rule.subjectId, rule.scopeKey)
    const existing = await get<MemoryRedactionRule>(sql, tables.rules, id)
    const saved = { ...rule, erasedBeforeAt: Math.max(rule.erasedBeforeAt, existing?.erasedBeforeAt ?? 0) }
    await put(sql, tables.rules, id, saved, { agentId: rule.agentId })
    return saved
  }

  async function purge(sql: SqlExecutor, agentId: string, subjectId: string, scopeKey: string | null, now: number, disabled?: boolean) {
    const existing = await get<MemoryRedactionRule>(sql, tables.rules, ctx.ruleId(agentId, subjectId, scopeKey))
    await saveRule(sql, { agentId, subjectId, scopeKey, disabled: disabled ?? existing?.disabled ?? false, erasedBeforeAt: now, updatedAt: now })
    await ctx.advanceGeneration(sql, agentId)
    let redactedEntries = 0
    for (const { entry } of await entries(sql, agentId)) {
      if (entry.status === 'redacted' || (subjectId !== entry.subjectId && subjectId !== entry.provenance.authorId)
        || (scopeKey !== null && entry.scopeKey !== scopeKey && entry.provenance.sourceScopeKey !== scopeKey)) continue
      await scrub(sql, entry, now)
      redactedEntries++
    }
    return { redactedEntries }
  }
  async function hybrid(sql: SqlExecutor, query: Parameters<LongTermMemoryStore['hybridSearch']>[0]) {
    const documents = await visible(sql, { ...query, now: query.now ?? Date.now() })
    if (!documents.length) return { items: [], total: 0 }
    const lengths = new Map(documents.map(({ entry, length }) => [entry.id, length]))
    const average = Math.max(1, documents.reduce((sum, document) => sum + document.length, 0) / documents.length)
    let lexical = new Map<string, number>()
    const tokens = [...new Set(tokenizeForSearch(query.queryText))]
    if (query.statuses?.some(status => status !== 'active')) {
      lexical = scoreBm25Candidates(query.queryText, documents.map(({ entry }) => ({
        id: entry.id, text: entry.content + ' ' + entry.tags.join(' '),
      })))
    } else for (const token of tokens) {
      const matched = (await sql.query<{ record_id: string; frequency_no: number }>('SELECT record_id, frequency_no FROM ' +
        postings + ' WHERE ' + scoped + ' AND term_id = ?', [...ctx.partition, digest(token)]))
        .filter(row => lengths.has(row.record_id))
      const idf = Math.log(1 + (documents.length - matched.length + 0.5) / (matched.length + 0.5))
      for (const row of matched) {
        const frequency = Number(row.frequency_no)
        const score = idf * (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * lengths.get(row.record_id)! / average))
        lexical.set(row.record_id, (lexical.get(row.record_id) ?? 0) + score)
      }
    }
    // Only the most recent compatible visible vectors enter cosine scoring.
    // The independent keyword ranking still covers the full visible corpus.
    const candidateIds: string[] = []
    if (query.queryEmbedding?.length) {
      for (const { entry, dimensions } of documents) {
        if (!isMemoryVectorCandidate(query, dimensions, entry.embeddingModel)) continue
        candidateIds.push(entry.id)
        if (candidateIds.length === maxMemoryVectorCandidates) break
      }
    }
    const candidates = await loadEntries(sql, candidateIds)
    const vector = rankMemoryVectors(candidateIds.map(id => candidates.get(id)!), query)
    const ranking = [...lexical].sort((a, b) => b[1] - a[1]).map(([id]) => id)
    const fusion = computeRrfScores([ranking, [...vector.keys()]])
    const hits: HybridSearchHit[] = []
    for (const { entry } of documents) {
      const rrfScore = fusion.get(entry.id)
      if (rrfScore !== undefined) hits.push({ entry, rrfScore, bm25Score: lexical.get(entry.id) ?? 0, vectorScore: vector.get(entry.id) ?? 0 })
    }
    const offset = memoryPageOffset(query.offset)
    hits.sort((a, b) => b.rrfScore - a.rrfScore || b.entry.importance - a.entry.importance ||
      b.entry.updatedAt - a.entry.updatedAt || compareId(a.entry.id, b.entry.id))
    const page = hits.slice(offset, offset + limit(query.limit, 10))
    const remaining = await loadEntries(sql, page.map(hit => hit.entry.id).filter(id => !candidates.has(id)))
    return { items: page.map(hit => ({ ...hit, entry: candidates.get(hit.entry.id) ?? remaining.get(hit.entry.id)! })), total: hits.length }
  }

  const store: LongTermMemoryStore = {
    getDeletionGeneration: agentId => ctx.generation(db, agentId),
    findExactEntry: input => read(async sql => {
      const { scopeKey } = scene(input.scope)
      const candidates = await visible(sql, { viewerScope: input.scope, exactScopeOnly: true, kinds: [input.kind], now: input.now })
      const exact = matchLongTermMemory(candidates.map(({ entry }) => entry), { ...input, scopeKey }, true)
      return exact ? find(sql, exact.id) : null
    }),
    upsertEntry: input => write(async sql => {
      const { scope, scopeKey } = scene(input.scope)
      const id = input.id ?? randomUUID()
      if (id === input.supersedesId || !input.content.trim() || !Number.isSafeInteger(input.provenance.occurredAt)
        || (input.epistemic === 'observed' && !input.provenance.receiptId?.trim())
        || (input.embedding !== undefined && (!input.embedding.length || !input.embedding.every(Number.isFinite)))) {
        throw new Error('Invalid long-term memory entry')
      }
      if ((scope.trustDomain === 'public' || scope.ownerUserId !== undefined) && input.provenance.sourceScopeKey !== scopeKey) {
        throw new Error('Long-term memory provenance must belong to the same scope')
      }
      await ctx.checkGeneration(sql, scope.agentId, input.expectedDeletionGeneration)
      const previous = await find(sql, id)
      if (previous && previous.scopeKey !== scopeKey) throw new Error('Long-term memory ID belongs to another scope')
      if (input.expectedVersion !== undefined && previous?.version !== input.expectedVersion) throw new Error('memory_version_conflict')
      const entry: LongTermMemoryEntry = {
        id, scope, scopeKey, kind: input.kind, subjectId: input.subjectId ?? null, content: input.content,
        epistemic: input.epistemic, portable: input.portable ?? false, status: 'active',
        confidence: clamp(input.confidence, 0.8), importance: clamp(input.importance, 0.5),
        provenance: input.provenance, supersedesId: input.supersedesId ?? null, tags: input.tags ?? [],
        embedding: input.embedding ?? null, embeddingModel: input.embeddingModel ?? null,
        createdAt: previous?.createdAt ?? input.now, updatedAt: input.now, lastAccessedAt: previous?.lastAccessedAt ?? null,
        expiresAt: input.expiresAt ?? null, version: (previous?.version ?? 0) + 1,
      }
      const redactions = await rules(sql, scope.agentId)
      if (previous?.status === 'redacted' || (previous && isEntryRedactedByRules(previous, redactions))
        || isEntryRedactedByRules(entry, redactions)) throw new Error('Cannot write a redacted long-term memory entry')
      if (input.deduplicate && !previous && !input.supersedesId) {
        const candidates = await visible(sql, { viewerScope: scope, exactScopeOnly: true, kinds: [input.kind], now: input.now })
        const exact = matchLongTermMemory(candidates.map(candidate => candidate.entry), { ...entry, now: input.now }, true)
        const dimensions = entry.embedding?.length
        const semantic = !exact && dimensions && entry.embeddingModel
          ? await loadEntries(sql, candidates.filter(candidate => candidate.entry.subjectId === entry.subjectId &&
              candidate.dimensions === dimensions && candidate.entry.embeddingModel === entry.embeddingModel).map(candidate => candidate.entry.id))
          : undefined
        const duplicate = exact ? await find(sql, exact.id) :
          semantic && matchLongTermMemory(semantic.values(), { ...entry, now: input.now })
        if (duplicate) {
          if (input.deduplicate === 'keep') return duplicate
          const refreshed = { ...duplicate, updatedAt: Math.max(duplicate.updatedAt, input.now), version: duplicate.version + 1 }
          await save(sql, refreshed, false)
          return refreshed
        }
      }
      if (input.supersedesId !== undefined) {
        const target = await find(sql, input.supersedesId)
        if (!target || target.scopeKey !== scopeKey || target.status === 'redacted' ||
          (input.expectedSupersededVersion !== undefined && (target.version !== input.expectedSupersededVersion ||
            target.status !== 'active' || (target.expiresAt !== null && target.expiresAt <= input.now)))) {
          throw new Error('Superseded memory entry changed or belongs to another scope')
        }
        await save(sql, { ...target, status: 'superseded', version: target.version + 1, updatedAt: input.now })
      }
      await save(sql, entry)
      return entry
    }),
    getEntry: id => read(async sql => {
      const entry = await find(sql, id)
      if (entry && entry.status !== 'redacted' && isEntryRedactedByRules(entry, await rules(sql, entry.scope.agentId))) return null
      return entry
    }),
    async listEntries(filter) {
      return (await store.listEntriesPage!(filter)).items
    },
    getHealth: filter => read(async sql => memoryHealth(await visible(sql, { ...filter, statuses: ['active'] }),
      row => row.entry.scopeKey, row => !row.dimensions)),
    listEntriesPage: filter => read(async sql => {
      const entries = await visible(sql, filter)
      const offset = memoryPageOffset(filter.offset)
      const page = entries.slice(offset, offset + limit(filter.limit, 50, 500)).map(({ entry }) => entry)
      const full = filter.includeEmbeddings !== false ? await loadEntries(sql, page.map(entry => entry.id)) : undefined
      const items = full ? page.map(entry => full.get(entry.id)!) : page
      return { items, total: entries.length }
    }),
    hybridSearchPage: query => read(sql => hybrid(sql, query)),
    setEntryStatus: (id, options) => write(async sql => {
      const { scope, scopeKey } = scene(options.scope)
      await ctx.checkGeneration(sql, scope.agentId, options.expectedDeletionGeneration)
      const entry = await find(sql, id)
      const from = options.status === 'active' ? 'archived' : 'active'
      if (!entry || entry.scopeKey !== scopeKey || entry.status !== from || entry.version !== options.expectedVersion ||
        (entry.expiresAt !== null && entry.expiresAt <= options.now) ||
        isEntryRedactedByRules(entry, await rules(sql, scope.agentId))) return null
      const saved = { ...entry, status: options.status, updatedAt: options.now, version: entry.version + 1 }
      await save(sql, saved)
      return saved
    }),
    async hybridSearch(query) {
      if (query.now === undefined || query.touchAccess === false) return (await read(sql => hybrid(sql, query))).items
      const now = query.now
      return write(async sql => {
        const { items: hits } = await hybrid(sql, query)
        for (const [index, hit] of hits.entries()) {
          if (hit.entry.lastAccessedAt !== null && now - hit.entry.lastAccessedAt < 60_000) continue
          const entry = { ...hit.entry, lastAccessedAt: now }
          await save(sql, entry, false)
          hits[index] = { ...hit, entry }
        }
        return hits
      })
    },
    recordRedaction: rule => write(async sql => {
      const saved = await saveRule(sql, rule)
      await ctx.advanceGeneration(sql, rule.agentId)
      for (const { entry } of await entries(sql, rule.agentId)) {
        if (entry.status !== 'redacted' && isEntryRedactedByRules(entry, [saved])) await scrub(sql, entry, rule.updatedAt)
      }
      return saved
    }),
    getRedactions: (agentId, subjectId) => rules(db, agentId, subjectId),
    applyRetention: (input, policy, now) => write(async sql => {
      const { scope, sceneId } = scene(input)
      const matching = (await entries(sql, scope.agentId, sceneId)).map(({ entry }) => entry)
      const { archiveIds, purgeIds } = selectRetentionTargets(matching, policy, now)
      const archive = new Set(archiveIds)
      for (const entry of matching) {
        if (archive.has(entry.id)) await save(sql, { ...entry, status: 'archived', version: entry.version + 1, updatedAt: now })
      }
      for (const id of purgeIds) {
        await removePostings(sql, id)
        await remove(sql, tables.entries, id)
      }
      return { archived: archiveIds.length, purged: purgeIds.length }
    }),
    purgeSubject: (agentId, subjectId, input, now = Date.now()) => write(sql =>
      purge(sql, agentId, subjectId, input ? scene(input).scopeKey : null, now)),
    redactEntry: (id, options) => write(async sql => {
      const entry = await find(sql, id)
      if (!entry || entry.scope.agentId !== options.agentId || entry.status === 'redacted' ||
        (options.expectedVersion !== undefined && entry.version !== options.expectedVersion)) return false
      await scrub(sql, entry, options.now ?? Date.now())
      await ctx.advanceGeneration(sql, options.agentId)
      return true
    }),
    addEntryEmbedding: (id, options) => write(async sql => {
      await ctx.checkGeneration(sql, options.agentId, options.expectedDeletionGeneration)
      const entry = await find(sql, id)
      if (!entry || entry.scope.agentId !== options.agentId || entry.version !== options.expectedVersion ||
        entry.status !== 'active' || entry.embedding?.length || (entry.expiresAt !== null && entry.expiresAt <= options.now) ||
        !options.embedding.length || !options.embedding.every(Number.isFinite) || !options.embeddingModel.trim() ||
        isEntryRedactedByRules(entry, await rules(sql, options.agentId))) return false
      await save(sql, { ...entry, embedding: options.embedding, embeddingModel: options.embeddingModel, version: entry.version + 1 }, false)
      return true
    }),
  }
  return { store, purge, save, find, rules, saveRule }
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
function clamp(value: number | undefined, fallback: number) {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.min(1, value))
}
