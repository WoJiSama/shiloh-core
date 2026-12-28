import type { DatabaseSync } from 'node:sqlite'

import type { QqMessageProcessingRecord, QqMessageProcessingStore, UnifiedScopeKey, WorkingMessageInput } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

export function createSqliteQqMessageProcessingStore(db: DatabaseSync,
  appendInTransaction: (input: WorkingMessageInput) => unknown): QqMessageProcessingStore {
  function noteReply(scope: UnifiedScopeKey, accountId: string, now: number): void {
    db.prepare(`
      INSERT INTO qq_reply_cooldowns (scope_key, account_id, replied_at) VALUES (?, ?, ?)
      ON CONFLICT (scope_key, account_id) DO UPDATE SET replied_at = MAX(replied_at, excluded.replied_at)
    `).run(serializeUnifiedScopeKey(scope), accountId, now)
  }

  return {
    configureLegacyOwner(candidate) {
      db.prepare('INSERT OR IGNORE INTO qq_legacy_scope_owner VALUES (1, ?, ?)')
        .run(candidate?.accountId ?? null, candidate?.agentId ?? null)
    },
    isLegacyOwner(accountId, agentId) {
      return db.prepare('SELECT 1 FROM qq_legacy_scope_owner WHERE id = 1 AND account_id = ? AND agent_id = ?')
        .get(accountId, agentId) !== undefined
    },
    claim({ key, scope, platformMessageId, legacyScope, now }) {
      return runSqliteTransaction(db, () => {
        const existing = db.prepare('SELECT state, reply_message_id AS messageId FROM qq_message_processing WHERE message_key = ?')
          .get(key) as { state: QqMessageProcessingRecord['state']; messageId: string | null } | undefined
        if (existing) return { state: existing.state, ...(existing.messageId === null ? {} : { messageId: existing.messageId }) }
        // Older histories record input before running tools. A matching old input proves admission,
        // but the absence of an old receipt leaves completion uncertain.
        const legacy = legacyScope && db.prepare(`
          SELECT 1 FROM working_messages WHERE scope_key = ? AND role = 'user' AND platform_message_id = ?
        `).get(serializeUnifiedScopeKey(scope), platformMessageId)
        const state = legacy ? 'unknown' : 'processing'
        db.prepare('INSERT INTO qq_message_processing (message_key, state, updated_at) VALUES (?, ?, ?)').run(key, state, now)
        return legacy ? { state } : null
      })
    },
    finish({ key, state, messageId, now, assistant, cooldown }) {
      runSqliteTransaction(db, () => {
        const updated = db.prepare(`
          UPDATE qq_message_processing SET state = ?, reply_message_id = ?, updated_at = ?
          WHERE message_key = ? AND state = 'processing'
        `).run(state, messageId ?? null, now, key)
        if (updated.changes && state === 'sent') {
          if (assistant) appendInTransaction(assistant)
          if (cooldown) noteReply(cooldown.scope, cooldown.accountId, now)
        }
      })
    },
    lastReplyAt(scope, accountId) {
      const row = db.prepare('SELECT replied_at FROM qq_reply_cooldowns WHERE scope_key = ? AND account_id = ?')
        .get(serializeUnifiedScopeKey(scope), accountId)
      return typeof row?.replied_at === 'number' ? row.replied_at : undefined
    },
    noteReply,
  }
}
