import type { DatabaseSync } from 'node:sqlite'
import type { OwnerTurnRequestStore } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

interface RequestRow {
  input_digest: string
  state: 'processing' | 'completed' | 'retryable' | 'unknown'
  user_id: string | null
  assistant_id: string | null
  approval_ids_json: string | null
}

export function createSqliteOwnerTurnRequestStore(db: DatabaseSync): OwnerTurnRequestStore {
  return {
    claim({ key, digest, scope, senderId, clientTurnId, platformMessageId, allowRetry, now }) {
      const scopeKey = serializeUnifiedScopeKey(scope)
      return runSqliteTransaction(db, () => {
        const row = db.prepare('SELECT * FROM owner_turn_requests WHERE request_key = ?').get(key) as RequestRow | undefined
        if (!row) {
          // Pre-v5 history proves admission but cannot establish whether a write already ran.
          const oldInput = platformMessageId
            ? db.prepare('SELECT 1 FROM working_messages WHERE scope_key = ? AND platform_message_id = ?').get(scopeKey, platformMessageId)
            : clientTurnId && db.prepare(`
                SELECT 1 FROM working_messages WHERE scope_key = ? AND sender_id = ? AND role = 'user'
                AND CASE WHEN json_valid(attachments_json) THEN json_extract(attachments_json, '$.clientTurnId') END = ?
                LIMIT 1
              `).get(scopeKey, senderId, clientTurnId)
          const state = oldInput ? 'unknown' : 'processing'
          db.prepare('INSERT INTO owner_turn_requests (request_key, input_digest, state, updated_at) VALUES (?, ?, ?, ?)')
            .run(key, digest, state, now)
          return { state: oldInput ? 'unknown' : 'claimed' }
        }
        if (row.input_digest !== digest) return { state: 'conflict' }
        if (row.state === 'processing' || row.state === 'unknown') return { state: row.state }

        const visible = db.prepare(`
          SELECT text FROM working_messages WHERE id = ? AND scope_key = ? AND sender_id = ? AND role = ?
          AND recalled_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
        `)
        if (row.user_id && !visible.get(row.user_id, scopeKey, senderId, 'user', now)) return { state: 'unavailable' }
        if (row.state === 'retryable') {
          if (!allowRetry) return { state: 'retryable' }
          db.prepare("UPDATE owner_turn_requests SET state = 'processing', updated_at = ? WHERE request_key = ?").run(now, key)
          return { state: 'claimed' }
        }
        if (!row.user_id) return { state: 'unavailable' }
        const reply = row.assistant_id ? visible.get(row.assistant_id, scopeKey, scope.agentId, 'assistant', now) : undefined
        if (row.assistant_id && !reply) return { state: 'unavailable' }
        const approvalIds: string[] = row.approval_ids_json ? JSON.parse(row.approval_ids_json) : []
        return { state: 'completed', replyText: String(reply?.text ?? ''), approvalIds }
      })
    },
    finish({ key, state, userId, assistantId, approvalIds, now }) {
      const result = db.prepare(`
        UPDATE owner_turn_requests SET state = ?, user_id = coalesce(?, user_id), assistant_id = ?,
          approval_ids_json = ?, updated_at = ? WHERE request_key = ? AND state = 'processing'
      `).run(state, userId ?? null, assistantId ?? null, approvalIds?.length ? JSON.stringify(approvalIds) : null, now, key)
      if (result.changes !== 1) throw new Error('Owner request is no longer processing')
    },
  }
}
