import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

import type {
  WorkingMemoryStore,
  WorkingMessageInput,
  WorkingMessageRecord,
  WorkingSessionRecord,
  WorkingWebSessionRecord,
} from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  parseUnifiedScopeKey,
  serializeUnifiedScopeKey,
} from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'
import { advanceMemoryDeletionGeneration, readMemoryDeletionGeneration } from './sqliteMemoryDeletion.js'

type WorkingSessionRow = Omit<WorkingSessionRecord, 'scope'>
type WorkingMessageRow = Omit<WorkingMessageRecord, 'scope'>
type WorkingWebSessionRow = Omit<WorkingWebSessionRecord, 'scope'>

const selectSession = `
  SELECT scope_key AS "scopeKey", active_summary AS "activeSummary",
         summary_through_seq AS "summaryThroughSeq", last_seq AS "lastSeq",
         metadata_json AS "metadataJson", version, created_at AS "createdAt", updated_at AS "updatedAt"
  FROM working_sessions WHERE scope_key = ?
`

const selectMessages = `
  SELECT id, scope_key AS "scopeKey", seq, sender_id AS "senderId", sender_name AS "senderName",
         role, text, attachments_json AS "attachmentsJson", platform_message_id AS "platformMessageId",
         reply_to_message_id AS "replyToMessageId", created_at AS "createdAt", recalled_at AS "recalledAt",
         expires_at AS "expiresAt"
  FROM working_messages
`

function toMessageRecord(row: WorkingMessageRow): WorkingMessageRecord {
  return { ...row, scope: parseUnifiedScopeKey(row.scopeKey) }
}

function restrictOwnerSessions(conditions: string[], params: SQLInputValue[], ownerUserId?: string): void {
  if (ownerUserId === undefined) {
    conditions.push("length(scope_key) - length(replace(scope_key, ':', '')) = 3")
  } else {
    const ownerSuffix = ':' + encodeURIComponent(ownerUserId)
    conditions.push("length(scope_key) - length(replace(scope_key, ':', '')) = 4 AND substr(scope_key, -length(?)) = ?")
    params.push(ownerSuffix, ownerSuffix)
  }
}

export function clearSubjectWorkingSummaries(db: DatabaseSync, agentId: string, senderId: string, scopeKey?: string): void {
  db.prepare(`
    UPDATE working_sessions SET active_summary = '', summary_through_seq = 0,
      metadata_json = CASE WHEN json_valid(metadata_json) THEN json_remove(metadata_json, '$.factsThroughSeq') ELSE '{}' END,
      version = version + 1
    WHERE agent_id = ? AND scope_key IN (
      SELECT scope_key FROM working_messages WHERE agent_id = ? AND sender_id = ?${scopeKey === undefined ? '' : ' AND scope_key = ?'}
    )
  `).run(agentId, agentId, senderId, ...(scopeKey === undefined ? [] : [scopeKey]))
}

export function createSqliteWorkingMemoryStore(db: DatabaseSync): WorkingMemoryStore & {
  appendInTransaction(input: WorkingMessageInput): { record: WorkingMessageRecord; inserted: boolean }
} {
  function readSession(scopeKey: string): WorkingSessionRecord | null {
    const row = db.prepare(selectSession).get(scopeKey) as WorkingSessionRow | undefined
    return row ? { ...row, scope: parseUnifiedScopeKey(row.scopeKey) } : null
  }

  function appendInTransaction(input: WorkingMessageInput) {
    const scope = assertValidUnifiedScopeKey(input.scope)
    const scopeKey = serializeUnifiedScopeKey(scope)

    if (input.platformMessageId !== undefined) {
      const existing = db.prepare(`
        ${selectMessages} WHERE scope_key = ? AND platform_message_id = ?
      `).get(scopeKey, input.platformMessageId) as WorkingMessageRow | undefined
      if (existing) return { record: toMessageRecord(existing), inserted: false }
    }

    const updated = db.prepare(`
      UPDATE working_sessions SET last_seq = last_seq + 1, updated_at = ? WHERE scope_key = ?
    `).run(input.createdAt, scopeKey)
    if (!updated.changes) {
      db.prepare(`
        INSERT INTO working_sessions (
          scope_key, trust_domain, agent_id, scope_kind, scope_id, last_seq, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      `).run(scopeKey, scope.trustDomain, scope.agentId, scope.scopeKind, scope.scopeId, input.createdAt, input.createdAt)
    }

    const session = readSession(scopeKey)
    if (!session) throw new Error('Working memory session missing after sequence allocation')
    const id = input.id ?? randomUUID()
    db.prepare(`
      INSERT INTO working_messages (
        id, scope_key, trust_domain, agent_id, scope_kind, scope_id, seq,
        sender_id, sender_name, role, text, attachments_json, platform_message_id,
        reply_to_message_id, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, scopeKey, scope.trustDomain, scope.agentId, scope.scopeKind, scope.scopeId, session.lastSeq,
      input.senderId, input.senderName, input.role, input.text, input.attachmentsJson ?? null,
      input.platformMessageId ?? null, input.replyToMessageId ?? null, input.createdAt, input.expiresAt ?? null,
    )
    const row = db.prepare(`${selectMessages} WHERE id = ?`).get(id) as WorkingMessageRow | undefined
    if (!row) throw new Error('Working memory message missing after insert')
    return { record: toMessageRecord(row), inserted: true }
  }

  return {
    appendInTransaction,
    async appendMessage(input) {
      return runSqliteTransaction(db, () => appendInTransaction(input))
    },

    async markRecalled(scope, platformMessageId, recalledAt) {
      const result = db.prepare(`
        UPDATE working_messages SET recalled_at = COALESCE(recalled_at, ?)
        WHERE scope_key = ? AND platform_message_id = ? AND recalled_at IS NULL
      `).run(recalledAt, serializeUnifiedScopeKey(scope), platformMessageId)
      return result.changes > 0
    },

    async listRecentMessages(scope, options = {}) {
      const conditions = ['scope_key = ?']
      const params: SQLInputValue[] = [serializeUnifiedScopeKey(scope)]
      if (options.beforeSeq !== undefined) {
        conditions.push('seq < ?')
        params.push(options.beforeSeq)
      }
      if (options.afterSeq !== undefined) {
        conditions.push('seq > ?')
        params.push(options.afterSeq)
      }
      if (options.roles !== undefined) {
        if (!options.roles.length) return []
        conditions.push('role IN (' + options.roles.map(() => '?').join(', ') + ')')
        params.push(...options.roles)
      }
      if (!options.includeRecalled) conditions.push('recalled_at IS NULL')
      if (options.now !== undefined) {
        conditions.push('(expires_at IS NULL OR expires_at > ?)')
        params.push(options.now)
      }

      const requestedLimit = options.limit ?? 30
      const limit = Number.isNaN(requestedLimit) ? 30 : Math.max(1, Math.min(500, Math.trunc(requestedLimit)))
      const ascending = options.afterSeq !== undefined && options.beforeSeq === undefined
      const rows = db.prepare(`
        ${selectMessages}
        WHERE ${conditions.join(' AND ')}
        ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT ?
      `).all(...params, limit) as WorkingMessageRow[]
      return (ascending ? rows : rows.reverse()).map(toMessageRecord)
    },

    async getSession(scope) {
      return readSession(serializeUnifiedScopeKey(scope))
    },

    async listSessions(filter) {
      const conditions = ['trust_domain = ?', 'agent_id = ?']
      const params: SQLInputValue[] = [filter.trustDomain, filter.agentId]
      if (filter.trustDomain === 'owner') restrictOwnerSessions(conditions, params, filter.ownerUserId)
      if (filter.scopeKind !== undefined) {
        conditions.push('scope_kind = ?')
        params.push(filter.scopeKind)
      }
      if (filter.after) {
        conditions.push('(updated_at < ? OR (updated_at = ? AND scope_key > ?))')
        params.push(filter.after.updatedAt, filter.after.updatedAt, filter.after.scopeKey)
      }
      const requestedLimit = filter.limit ?? 50
      const limit = Number.isNaN(requestedLimit) ? 50 : Math.max(1, Math.min(200, Math.trunc(requestedLimit)))
      const rows = db.prepare(`
        SELECT scope_key AS "scopeKey", active_summary AS "activeSummary",
               summary_through_seq AS "summaryThroughSeq", last_seq AS "lastSeq",
               metadata_json AS "metadataJson", version, created_at AS "createdAt", updated_at AS "updatedAt"
        FROM working_sessions
        WHERE ${conditions.join(' AND ')}
        ORDER BY updated_at DESC, scope_key LIMIT ?
      `).all(...params, limit) as WorkingSessionRow[]
      return rows.map(row => ({ ...row, scope: parseUnifiedScopeKey(row.scopeKey) }))
    },

    async listWebSessions(filter) {
      const conditions = ["trust_domain = 'owner'", 'agent_id = ?', "scope_kind = 'owner'",
        "scope_id GLOB 'web:[A-Za-z0-9]*'", "substr(scope_id, 5) NOT GLOB '*[^A-Za-z0-9._-]*'", 'length(scope_id) <= 132']
      const params: SQLInputValue[] = [filter.now, filter.now, filter.agentId]
      restrictOwnerSessions(conditions, params, filter.ownerUserId)
      if (filter.scopeId !== undefined) {
        conditions.push('scope_id = ?')
        params.push(filter.scopeId)
      }
      if (filter.after) {
        conditions.push('(updated_at < ? OR (updated_at = ? AND scope_id > ?))')
        params.push(filter.after.updatedAt, filter.after.updatedAt, filter.after.scopeId)
      }
      const search = filter.query
      const query = search ? `
        WHERE instr(lower(scopeId), lower(?)) > 0 OR
          instr(lower(CASE WHEN json_valid(metadataJson) THEN coalesce(json_extract(metadataJson, '$.webTitle'), '') ELSE '' END), lower(?)) > 0 OR
          instr(lower(firstUserText), lower(?)) > 0 OR instr(lower(previewText), lower(?)) > 0
      ` : ''
      if (search) params.push(search, search, search, search)
      const rows = db.prepare(`
        WITH sessions AS (
          SELECT scope_key AS "scopeKey", scope_id AS "scopeId", active_summary AS "activeSummary",
            summary_through_seq AS "summaryThroughSeq", last_seq AS "lastSeq",
            metadata_json AS "metadataJson", version, created_at AS "createdAt", updated_at AS "updatedAt",
            coalesce((SELECT substr(text, 1, 320) FROM working_messages
              WHERE scope_key = s.scope_key AND role = 'user' AND trim(text) <> ''
                AND recalled_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
              ORDER BY seq LIMIT 1), '') AS "firstUserText",
            coalesce((SELECT substr(text, 1, 320) FROM working_messages
              WHERE scope_key = s.scope_key AND role IN ('user', 'assistant')
                AND recalled_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
              ORDER BY seq DESC LIMIT 1), '') AS "previewText"
          FROM working_sessions s WHERE ${conditions.join(' AND ')}
        )
        SELECT scopeKey, activeSummary, summaryThroughSeq, lastSeq, metadataJson, version,
          createdAt, updatedAt, firstUserText, previewText
        FROM sessions ${query} ORDER BY updatedAt DESC, scopeId LIMIT ?
      `).all(...params, filter.limit) as WorkingWebSessionRow[]
      return rows.map(row => ({ ...row, scope: parseUnifiedScopeKey(row.scopeKey) }))
    },

    async renameWebSession(scope, title) {
      const normalized = assertValidUnifiedScopeKey(scope)
      if (normalized.trustDomain !== 'owner' || normalized.scopeKind !== 'owner' || !normalized.scopeId.startsWith('web:')) return false
      const result = db.prepare(`
        UPDATE working_sessions
        SET metadata_json = json_set(CASE WHEN json_valid(metadata_json)
          THEN CASE WHEN json_type(metadata_json) = 'object' THEN metadata_json ELSE '{}' END
          ELSE '{}' END, '$.webTitle', ?),
          version = version + 1
        WHERE scope_key = ?
      `).run(title, serializeUnifiedScopeKey(normalized))
      return result.changes > 0
    },

    async updateMessageAttachments(scope, id, attachmentsJson, ifAttachmentsJson) {
      const scopeKey = serializeUnifiedScopeKey(scope)
      runSqliteTransaction(db, () => {
        const session = readSession(scopeKey)
        if (!session) return
        const expectedClause = ifAttachmentsJson === undefined ? '' : ' AND attachments_json IS ?'
        const revision = session.version + 1
        const result = db.prepare(`
          UPDATE working_messages SET attachments_json = json_set(?, '$.webRevision', ?)
          WHERE scope_key = ? AND id = ?${expectedClause}
        `).run(attachmentsJson, revision, scopeKey, id, ...(ifAttachmentsJson === undefined ? [] : [ifAttachmentsJson]))
        if (result.changes) db.prepare('UPDATE working_sessions SET version = ? WHERE scope_key = ?').run(revision, scopeKey)
      })
    },

    async listWebMessageChanges(scope, { afterRevision, throughRevision, now, limit }) {
      const rows = db.prepare(`
        SELECT *, CASE WHEN json_valid(attachmentsJson) THEN json_extract(attachmentsJson, '$.webRevision') END AS revision
        FROM (${selectMessages} WHERE scope_key = ? AND recalled_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
          AND role IN ('user', 'assistant') AND json_valid(attachments_json))
        WHERE revision > ? AND revision <= ?
        ORDER BY revision LIMIT ?
      `).all(serializeUnifiedScopeKey(scope), now, afterRevision, throughRevision, limit) as
        (WorkingMessageRow & { revision: number })[]
      return rows.map(({ revision, ...row }) => ({ revision, record: toMessageRecord(row) }))
    },

    async saveSummary(input) {
      const scope = assertValidUnifiedScopeKey(input.scope)
      const scopeKey = serializeUnifiedScopeKey(scope)
      const versionConflict = { ok: false, reason: 'version_conflict' } as const

      return runSqliteTransaction(db, () => {
        if (input.expectedDeletionGeneration !== undefined &&
            input.expectedDeletionGeneration !== readMemoryDeletionGeneration(db, scope.agentId)) return versionConflict
        if (input.expectedVersion === 0) {
          if (readSession(scopeKey)) return versionConflict
          db.prepare(`
            INSERT INTO working_sessions (
              scope_key, trust_domain, agent_id, scope_kind, scope_id,
              active_summary, summary_through_seq, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            scopeKey, scope.trustDomain, scope.agentId, scope.scopeKind, scope.scopeId,
            input.activeSummary, input.summaryThroughSeq, input.metadataJson ?? '{}', input.now, input.now,
          )
        } else {
          // Background maintenance must not move a chat in the activity list or reset its idle timer.
          const result = db.prepare(`
            UPDATE working_sessions
            SET active_summary = ?, summary_through_seq = ?, metadata_json = COALESCE(?, metadata_json),
                version = version + 1
            WHERE scope_key = ? AND version = ?
          `).run(
            input.activeSummary, input.summaryThroughSeq, input.metadataJson ?? null,
            scopeKey, input.expectedVersion,
          )
          if (!result.changes) return versionConflict
        }
        const session = readSession(scopeKey)
        if (!session) throw new Error('Working memory session missing after summary update')
        return { ok: true, session }
      })
    },

    async pruneExpired(now) {
      const result = db.prepare('DELETE FROM working_messages WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now)
      return { deletedMessages: Number(result.changes) }
    },

    async purgeScope(scope) {
      const scopeKey = serializeUnifiedScopeKey(scope)
      return runSqliteTransaction(db, () => {
        const messages = db.prepare('DELETE FROM working_messages WHERE scope_key = ?').run(scopeKey)
        const sessions = db.prepare('DELETE FROM working_sessions WHERE scope_key = ?').run(scopeKey)
        advanceMemoryDeletionGeneration(db, scope.agentId)
        return { deletedMessages: Number(messages.changes), deletedSessions: Number(sessions.changes) }
      })
    },

    async purgeSubject(agentId, senderId, scope) {
      const scopeKey = scope === undefined ? undefined : serializeUnifiedScopeKey(scope)
      return runSqliteTransaction(db, () => {
        clearSubjectWorkingSummaries(db, agentId, senderId, scopeKey)
        const result = db.prepare(`
          DELETE FROM working_messages WHERE agent_id = ? AND sender_id = ?${scopeKey === undefined ? '' : ' AND scope_key = ?'}
        `).run(agentId, senderId, ...(scopeKey === undefined ? [] : [scopeKey]))
        advanceMemoryDeletionGeneration(db, agentId)
        return { deletedMessages: Number(result.changes) }
      })
    },
  }
}
