import { randomUUID } from 'node:crypto'
import type { SqlExecutor } from '../../../contracts/persistence.js'
import type { HybridSearchHit, LongTermMemoryEntry, LongTermMemoryStore, MemoryRedactionRule } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { canScopeReadLongTermEntry, computeRrfScores, cosineSimilarity, isEntryRedactedByRules,
  parseUnifiedScopeKey, selectRetentionTargets, tokenizeForSearch } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { digest, limit, postings, scoped, tables, type MemoryContext } from './shared.js'

type Filter = Parameters<LongTermMemoryStore['listEntries']>[0]
interface IndexedEntry { entry: LongTermMemoryEntry; length: number }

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

  async function visible(sql: SqlExecutor, filter: Filter, statuses = filter.statuses ?? ['active']) {
    const viewer = scene(filter.viewerScope)
    const exact = filter.exactScopeOnly || viewer.scope.trustDomain === 'public' || viewer.scope.ownerUserId !== undefined
    const redactions = await rules(sql, viewer.scope.agentId)
    return (await entries(sql, viewer.scope.agentId, exact ? viewer.sceneId : undefined))
      .filter(({ entry }) =>
        statuses.includes(entry.status) && (filter.kinds === undefined || filter.kinds.includes(entry.kind))
        && (filter.subjectId === undefined || filter.subjectId === entry.subjectId)
        && (filter.entryTrustDomain === undefined || filter.entryTrustDomain === entry.scope.trustDomain)
        && (filter.entryScopeKind === undefined || filter.entryScopeKind === entry.scope.scopeKind)
        && canScopeReadLongTermEntry(viewer.scope, { ...entry, status: 'active' }, filter)
        && (entry.scope.trustDomain !== 'public' || entry.provenance.sourceScopeKey === entry.scopeKey)
        && !isEntryRedactedByRules(entry, redactions))
      .sort((a, b) => b.entry.updatedAt - a.entry.updatedAt || compareId(a.entry.id, b.entry.id))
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
    if (!documents.length) return []
    const lengths = new Map(documents.map(({ entry, length }) => [entry.id, length]))
    const average = Math.max(1, documents.reduce((sum, document) => sum + document.length, 0) / documents.length)
    const lexical = new Map<string, number>()
    const vector = new Map<string, number>()
    const tokens = [...new Set(tokenizeForSearch(query.queryText))]
    for (const token of tokens) {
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
    const threshold = query.minVectorSimilarity ?? 0
    if (query.queryEmbedding?.length) {
      for (const { entry } of documents) {
        if (entry.embedding?.length !== query.queryEmbedding.length
          || (query.embeddingModel !== undefined && entry.embeddingModel !== null && entry.embeddingModel !== query.embeddingModel)) continue
        const score = cosineSimilarity(query.queryEmbedding, entry.embedding)
        if (threshold > 0 ? score >= threshold : score > 0) vector.set(entry.id, score)
      }
    }
    const rank = (scores: Map<string, number>) => documents.filter(({ entry }) => scores.has(entry.id))
      .sort((a, b) => scores.get(b.entry.id)! - scores.get(a.entry.id)!).map(({ entry }) => entry.id)
    const fusion = computeRrfScores([rank(lexical), rank(vector)])
    const hits: HybridSearchHit[] = []
    for (const { entry } of documents) {
      const rrfScore = fusion.get(entry.id)
      if (rrfScore !== undefined) hits.push({ entry, rrfScore, bm25Score: lexical.get(entry.id) ?? 0, vectorScore: vector.get(entry.id) ?? 0 })
    }
    return hits.sort((a, b) => b.rrfScore - a.rrfScore || b.entry.importance - a.entry.importance ||
      b.entry.updatedAt - a.entry.updatedAt || compareId(a.entry.id, b.entry.id)).slice(0, limit(query.limit, 10))
  }

  const store: LongTermMemoryStore = {
    getDeletionGeneration: agentId => ctx.generation(db, agentId),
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
    listEntries: filter => read(async sql => (await visible(sql, filter)).slice(0, limit(filter.limit, 50, 500))
      .map(({ entry }) => filter.includeEmbeddings === false ? { ...entry, embedding: null } : entry)),
    hybridSearch(query) {
      if (query.now === undefined || query.touchAccess === false) return read(sql => hybrid(sql, query))
      const now = query.now
      return write(async sql => {
        const hits = await hybrid(sql, query)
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
