import { randomUUID } from 'node:crypto'
import type { SqlExecutor } from '../../../contracts/persistence.js'
import type { WorkingMemoryStore, WorkingMessageRecord, WorkingSessionRecord } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import type { VibeFeedbackSample } from '../../../../plugin-sdk/contracts/livingMemory.js'
import { digest, limit, tables, validateId, type MemoryContext } from './shared.js'

type Scene = ReturnType<MemoryContext['scene']>
const webScene = /^web:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
function metadata(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* Older metadata may not contain valid JSON. */ }
  return {}
}
const alive = (record: WorkingMessageRecord, now?: number) => record.recalledAt === null
  && (now === undefined || record.expiresAt === null || record.expiresAt > now)

export function createWorking(ctx: MemoryContext) {
  const { db, scene, rows, get, put, remove, write, read } = ctx
  const messages = async (sql: SqlExecutor, scope: Scene) =>
    (await rows<WorkingMessageRecord>(sql, tables.messages, ' AND agent_id = ? AND scene_id = ?', [scope.agentId, scope.sceneId]))
      .map(row => row.value)
  // Walk only the two edges of the existing (agent, scene, sequence) index.
  // Continue past recalled/expired rows without loading the whole conversation.
  async function preview(sql: SqlExecutor, scope: Scene, first: boolean, now?: number): Promise<string> {
    let cursor: number | undefined
    const batch = 8
    for (;;) {
      const page: { value: WorkingMessageRecord }[] = await rows<WorkingMessageRecord>(sql, tables.messages,
        ' AND agent_id=? AND scene_id=? AND record_state ' + (first ? "= 'user'" : "IN ('user','assistant')") +
        (cursor === undefined ? '' : ' AND event_ms' + (first ? '>' : '<') + '?') +
        ' ORDER BY event_ms ' + (first ? 'ASC' : 'DESC') + ' LIMIT ' + batch,
        [scope.agentId, scope.sceneId, ...(cursor === undefined ? [] : [cursor])])
      for (const { value } of page) if (alive(value, now) && (!first || value.text.trim())) return value.text.slice(0, 320)
      if (page.length < batch) return ''
      const next = page.at(-1)!.value.seq
      if (cursor !== undefined && (first ? next <= cursor : next >= cursor)) throw new Error('Inconsistent message sequence')
      cursor = next
    }
  }
  const saveSession = (sql: SqlExecutor, value: WorkingSessionRecord) => put(sql, tables.sessions, digest(value.scopeKey), value,
    { agentId: value.scope.agentId, scopeKey: value.scopeKey, at: value.updatedAt })
  const saveMessage = (sql: SqlExecutor, value: WorkingMessageRecord) => put(sql, tables.messages, value.id, value,
    { agentId: value.scope.agentId, scopeKey: value.scopeKey, at: value.seq, state: value.role })
  const defaultSession = (target: Scene, now: number): WorkingSessionRecord => ({
    scope: target.scope, scopeKey: target.scopeKey, activeSummary: '', summaryThroughSeq: 0, lastSeq: 0,
    metadataJson: '{}', version: 1, createdAt: now, updatedAt: now,
  })
  async function purge(sql: SqlExecutor, agentId: string, senderId: string, scopeKey: string | null) {
    const matching = await rows<WorkingMessageRecord>(sql, tables.messages, ' AND agent_id = ?', [digest(agentId)])
    let deletedMessages = 0
    const affected = new Set<string>()
    for (const { value } of matching) {
      if (value.senderId !== senderId || (scopeKey !== null && scopeKey !== value.scopeKey)) continue
      deletedMessages += await remove(sql, tables.messages, value.id)
      affected.add(value.scopeKey)
    }
    // A summary may outlive its source messages after expiry or pruning.
    const sessions = await rows<WorkingSessionRecord>(sql, tables.sessions, ' AND agent_id = ?', [digest(agentId)])
    for (const { value } of sessions) {
      if ((scopeKey === null || value.scopeKey === scopeKey) && (value.activeSummary || value.summaryThroughSeq || affected.has(value.scopeKey))) {
        await saveSession(sql, { ...value, activeSummary: '', summaryThroughSeq: 0, version: value.version + 1 })
      }
    }
    return { deletedMessages }
  }
  function ownerMatches(value: WorkingSessionRecord, owner?: string) {
    return value.scope.trustDomain === 'public' || value.scope.ownerUserId === owner
  }
  const byActivity = (a: WorkingSessionRecord, b: WorkingSessionRecord) => b.updatedAt - a.updatedAt ||
    (a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0)
  const getSessions = async (sql: SqlExecutor, agent: string) =>
    (await rows<WorkingSessionRecord>(sql, tables.sessions, ' AND agent_id = ?', [digest(agent)])).map(row => row.value)
  const store: WorkingMemoryStore = {
    appendMessage: input => write(async sql => {
      const target = scene(input.scope)
      const id = input.id ?? randomUUID()
      if (input.platformMessageId !== undefined) {
        const duplicate = (await messages(sql, target)).find(record => record.platformMessageId === input.platformMessageId)
        if (duplicate) return { record: duplicate, inserted: false }
      }
      const duplicate = await get<WorkingMessageRecord>(sql, tables.messages, id)
      if (duplicate) {
        if (duplicate.scopeKey !== target.scopeKey) throw new Error('Working message ID belongs to another scope')
        return { record: duplicate, inserted: false }
      }
      const session = await get<WorkingSessionRecord>(sql, tables.sessions, target.sceneId) ?? defaultSession(target, input.createdAt)
      const record: WorkingMessageRecord = {
        id, scope: target.scope, scopeKey: target.scopeKey, seq: session.lastSeq + 1,
        senderId: input.senderId, senderName: input.senderName, role: input.role, text: input.text,
        attachmentsJson: input.attachmentsJson ?? null, platformMessageId: input.platformMessageId ?? null,
        replyToMessageId: input.replyToMessageId ?? null, createdAt: input.createdAt, recalledAt: null, expiresAt: input.expiresAt ?? null,
      }
      await saveSession(sql, { ...session, lastSeq: record.seq, updatedAt: input.createdAt })
      await saveMessage(sql, record)
      return { record, inserted: true }
    }),
    markRecalled: (input, platformMessageId, recalledAt) => write(async sql => {
      const record = (await messages(sql, scene(input))).find(value => value.platformMessageId === platformMessageId)
      if (!record || record.recalledAt !== null) return false
      await saveMessage(sql, { ...record, recalledAt })
      for (const { value } of await rows<VibeFeedbackSample>(sql, tables.vibes, ' AND agent_id = ?', [digest(record.scope.agentId)])) {
        if (value.sourceMessageId === record.id) await remove(sql, tables.vibes, value.id)
      }
      return true
    }),
    async listRecentMessages(input, options = {}) {
      const maximum = limit(options.limit, 30, 500)
      if (maximum === 0 || options.roles?.length === 0) return []
      const { agentId, sceneId } = scene(input)
      const forward = options.afterSeq !== undefined && options.beforeSeq === undefined
      const roles = [...new Set(options.roles)]
      const result: WorkingMessageRecord[] = []
      const batch = Math.max(32, maximum)
      let low = options.afterSeq ?? 0
      let high = options.beforeSeq
      while (result.length < maximum) {
        const args: (string | number)[] = [agentId, sceneId, low]
        let filter = ' AND agent_id=? AND scene_id=? AND event_ms>?'
        if (high !== undefined) {
          filter += ' AND event_ms<?'
          args.push(high)
        }
        if (roles.length) {
          filter += ' AND record_state IN (' + roles.map(() => '?').join(',') + ')'
          args.push(...roles)
        }
        const page = await rows<WorkingMessageRecord>(db, tables.messages,
          filter + ' ORDER BY event_ms ' + (forward ? 'ASC' : 'DESC') + ' LIMIT ' + batch, args)
        for (const { value } of page) {
          if (!options.includeRecalled && value.recalledAt !== null) continue
          if (options.now !== undefined && value.expiresAt !== null && value.expiresAt <= options.now) continue
          result.push(value)
          if (result.length === maximum) break
        }
        if (page.length < batch) break
        const cursor = page.at(-1)!.value.seq
        if (cursor <= low || (high !== undefined && cursor >= high)) throw new Error('Inconsistent message sequence')
        if (forward) low = cursor
        else high = cursor
      }
      return forward ? result : result.reverse()
    },
    getSession: input => get(db, tables.sessions, scene(input).sceneId),
    async listSessions(filter) {
      if (filter.ownerUserId !== undefined && filter.ownerUserId !== ctx.partition[1]) return []
      const after = filter.after
      return (await getSessions(db, filter.agentId)).filter(value => value.scope.trustDomain === filter.trustDomain &&
        ownerMatches(value, filter.ownerUserId) && (filter.scopeKind === undefined || value.scope.scopeKind === filter.scopeKind) &&
        (!after || value.updatedAt < after.updatedAt || (value.updatedAt === after.updatedAt && value.scopeKey > after.scopeKey)))
        .sort(byActivity).slice(0, limit(filter.limit, 50, 200))
    },
    listWebSessions: filter => read(async sql => {
      if (filter.ownerUserId !== undefined && filter.ownerUserId !== ctx.partition[1]) return []
      const after = filter.after
      const maximum = limit(filter.limit, 50, 200)
      if (!maximum) return []
      const result = []
      const byScope = new Map((await getSessions(sql, filter.agentId)).filter(value => value.scope.trustDomain === 'owner' &&
        ownerMatches(value, filter.ownerUserId) && value.scope.scopeKind === 'owner').map(value => [value.scope.scopeId, value]))
      const candidates = new Map([...byScope.values()].filter(value => webScene.test(value.scope.scopeId))
        .map(value => [value.scope.scopeId, { value, title: undefined as string | undefined }]))
      for (const [id, binding] of filter.boundScopes ?? []) {
        candidates.set('web:' + id, { value: byScope.get(binding.scope.scopeId) ??
          defaultSession(scene(binding.scope), binding.createdAt), title: binding.title })
      }
      const ordered = [...candidates].filter(([id, { value }]) =>
        (filter.scopeId === undefined || filter.scopeId === id) &&
        (!after || value.updatedAt < after.updatedAt || (value.updatedAt === after.updatedAt && id > after.scopeId)))
        .sort(([a, { value: first }], [b, { value: second }]) => second.updatedAt - first.updatedAt || (a < b ? -1 : 1))
      const search = filter.query?.toLowerCase()
      for (const [id, { value, title }] of ordered) {
        const target = scene(value.scope)
        const firstUserText = value.lastSeq ? await preview(sql, target, true, filter.now) : ''
        const previewText = value.lastSeq ? await preview(sql, target, false, filter.now) : ''
        if (search && ![id, title ?? metadata(value.metadataJson).webTitle, firstUserText, previewText].some(text =>
          typeof text === 'string' && text.toLowerCase().includes(search))) continue
        result.push({ ...value, firstUserText, previewText, ...(filter.boundScopes ? { webSessionId: id.slice(4) } : {}) })
        if (result.length >= maximum) break
      }
      return result
    }),
    renameWebSession: (input, title) => write(async sql => {
      const target = scene(input)
      if (target.scope.trustDomain !== 'owner' || target.scope.scopeKind !== 'owner' || !webScene.test(target.scope.scopeId)) return false
      const previous = await get<WorkingSessionRecord>(sql, tables.sessions, target.sceneId)
      if (!previous) return false
      await saveSession(sql, { ...previous, version: previous.version + 1, metadataJson: JSON.stringify({ ...metadata(previous.metadataJson), webTitle: title }) })
      return true
    }),
    updateMessageAttachments: (input, id, attachmentsJson, expected) => write(async sql => {
      const target = scene(input)
      const session = await get<WorkingSessionRecord>(sql, tables.sessions, target.sceneId)
      const record = await get<WorkingMessageRecord>(sql, tables.messages, id)
      if (!session || !record || record.scopeKey !== target.scopeKey || (expected !== undefined && expected !== record.attachmentsJson)) return
      const revision = session.version + 1
      await saveMessage(sql, { ...record, attachmentsJson: JSON.stringify({ ...metadata(attachmentsJson), webRevision: revision }) })
      await saveSession(sql, { ...session, version: revision })
    }),
    async listWebMessageChanges(input, options) {
      return (await messages(db, scene(input))).filter(record => alive(record, options.now) && (record.role === 'user' || record.role === 'assistant'))
        .map(record => ({ record, revision: metadata(record.attachmentsJson ?? '').webRevision }))
        .filter((value): value is { record: WorkingMessageRecord; revision: number } =>
          typeof value.revision === 'number' && value.revision > options.afterRevision && value.revision <= options.throughRevision)
        .sort((a, b) => a.revision - b.revision).slice(0, limit(options.limit, 100, 500))
    },
    saveSummary: input => write(async sql => {
      const target = scene(input.scope)
      const previous = await get<WorkingSessionRecord>(sql, tables.sessions, target.sceneId)
      if ((previous?.version ?? 0) !== input.expectedVersion || (input.expectedDeletionGeneration !== undefined &&
        input.expectedDeletionGeneration !== await ctx.generation(sql, target.scope.agentId))) return { ok: false, reason: 'version_conflict' }
      const session: WorkingSessionRecord = {
        ...(previous ?? defaultSession(target, input.now)), activeSummary: input.activeSummary,
        summaryThroughSeq: input.summaryThroughSeq, version: (previous?.version ?? 0) + 1,
        metadataJson: input.metadataJson ?? previous?.metadataJson ?? '{}',
      }
      await saveSession(sql, session)
      return { ok: true, session }
    }),
    pruneExpired: now => write(async sql => {
      let deletedMessages = 0
      for (const { value } of await rows<WorkingMessageRecord>(sql, tables.messages)) {
        if (value.expiresAt !== null && value.expiresAt <= now) deletedMessages += await remove(sql, tables.messages, value.id)
      }
      return { deletedMessages }
    }),
    purgeScope: input => write(async sql => {
      const target = scene(input)
      let deletedMessages = 0
      for (const message of await messages(sql, target)) deletedMessages += await remove(sql, tables.messages, message.id)
      const deletedSessions = await remove(sql, tables.sessions, target.sceneId)
      await ctx.advanceGeneration(sql, target.scope.agentId)
      return { deletedMessages, deletedSessions }
    }),
    purgeSubject: (agentId, senderId, input) => write(async sql => {
      const target = input ? scene(input) : undefined
      if (target && target.scope.agentId !== agentId) throw new Error('Purge scope belongs to another agent')
      const result = await purge(sql, agentId, senderId, target?.scopeKey ?? null)
      await ctx.advanceGeneration(sql, agentId)
      return result
    }),
  }
  // The import transaction already owns the partition guard. Use insert-only
  // batches so duplicate record IDs always abort the complete snapshot.
  async function insertMessages(sql: SqlExecutor, messages: readonly WorkingMessageRecord[]) {
    let args: (string | number)[] = []
    let size = 0
    const flush = async () => {
      if (!args.length) return
      await sql.execute('INSERT INTO ' + tables.messages +
        ' (tenant_id,owner_user_id,actor_user_id,record_id,agent_id,scene_id,event_ms,record_state,payload_json) VALUES ' +
        Array(args.length / 9).fill('(?,?,?,?,?,?,?,?,?)').join(','), args)
      args = []
      size = 0
    }
    for (const record of messages) {
      validateId(record.id)
      const json = JSON.stringify(record)
      const bytes = Buffer.byteLength(json)
      if (args.length >= 64 * 9 || bytes + size > 256 * 1024) await flush()
      args.push(...ctx.bindings, record.id, digest(record.scope.agentId), digest(record.scopeKey), record.seq, record.role, json)
      size += bytes
    }
    await flush()
  }
  return { store, purge, saveSession, saveMessage, insertMessages }
}
