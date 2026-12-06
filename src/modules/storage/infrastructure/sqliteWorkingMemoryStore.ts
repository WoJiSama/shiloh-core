import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

import type {
  WorkingMemoryStore,
  WorkingMessageRecord,
  WorkingSessionRecord,
} from '../../../contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  parseUnifiedScopeKey,
  serializeUnifiedScopeKey,
} from '../domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

type WorkingSessionRow = Omit<WorkingSessionRecord, 'scope'>
type WorkingMessageRow = Omit<WorkingMessageRecord, 'scope'>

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

export function createSqliteWorkingMemoryStore(db: DatabaseSync): WorkingMemoryStore {
  function readSession(scopeKey: string): WorkingSessionRecord | null {
    const row = db.prepare(selectSession).get(scopeKey) as WorkingSessionRow | undefined
    return row ? { ...row, scope: parseUnifiedScopeKey(row.scopeKey) } : null
  }

  return {
    async appendMessage(input) {
      const scope = assertValidUnifiedScopeKey(input.scope)
      const scopeKey = serializeUnifiedScopeKey(scope)

      return runSqliteTransaction(db, () => {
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
      })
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
      if (filter.scopeKind !== undefined) {
        conditions.push('scope_kind = ?')
        params.push(filter.scopeKind)
      }
      const requestedLimit = filter.limit ?? 50
      const limit = Number.isNaN(requestedLimit) ? 50 : Math.max(1, Math.min(200, Math.trunc(requestedLimit)))
      const rows = db.prepare(`
        SELECT scope_key AS "scopeKey", active_summary AS "activeSummary",
               summary_through_seq AS "summaryThroughSeq", last_seq AS "lastSeq",
               metadata_json AS "metadataJson", version, created_at AS "createdAt", updated_at AS "updatedAt"
        FROM working_sessions
        WHERE ${conditions.join(' AND ')}
        ORDER BY updated_at DESC LIMIT ?
      `).all(...params, limit) as WorkingSessionRow[]
      return rows.map(row => ({ ...row, scope: parseUnifiedScopeKey(row.scopeKey) }))
    },

    async saveSummary(input) {
      const scope = assertValidUnifiedScopeKey(input.scope)
      const scopeKey = serializeUnifiedScopeKey(scope)
      const versionConflict = { ok: false, reason: 'version_conflict' } as const

      return runSqliteTransaction(db, () => {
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
          const result = db.prepare(`
            UPDATE working_sessions
            SET active_summary = ?, summary_through_seq = ?, metadata_json = COALESCE(?, metadata_json),
                version = version + 1, updated_at = ?
            WHERE scope_key = ? AND version = ?
          `).run(
            input.activeSummary, input.summaryThroughSeq, input.metadataJson ?? null,
            input.now, scopeKey, input.expectedVersion,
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
        return { deletedMessages: Number(messages.changes), deletedSessions: Number(sessions.changes) }
      })
    },

    async purgeSubject(agentId, senderId, scope) {
      const params = [agentId, senderId]
      if (scope !== undefined) params.push(serializeUnifiedScopeKey(scope))
      const result = db.prepare(`
        DELETE FROM working_messages WHERE agent_id = ? AND sender_id = ?${scope === undefined ? '' : ' AND scope_key = ?'}
      `).run(...params)
      return { deletedMessages: Number(result.changes) }
    },
  }
}
