import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  GroupGovernanceAuditEvent, GroupGovernanceBinding, GroupGovernanceChallenge, GroupGovernancePersistencePort,
} from '../../../../plugin-sdk/contracts/butlerAutonomy.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const AUDIT_LIMIT = 100
const key = (binding: GroupGovernanceBinding) =>
  JSON.stringify([binding.accountId, binding.agentId, binding.ownerUserId, binding.bindingId])

export function createSqliteGroupGovernanceStore(db: DatabaseSync): GroupGovernancePersistencePort {
  const save = db.prepare(`
    INSERT INTO qq_pending_challenges (binding_key, group_id, user_id, challenge_id, expires_at, challenge_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(binding_key, group_id, user_id) DO UPDATE SET
      challenge_id = excluded.challenge_id, expires_at = excluded.expires_at, challenge_json = excluded.challenge_json
    WHERE CAST(json_extract(qq_pending_challenges.challenge_json, '$.occurredAt') AS INTEGER)
      < CAST(json_extract(excluded.challenge_json, '$.occurredAt') AS INTEGER)
  `)
  const list = db.prepare('SELECT challenge_json FROM qq_pending_challenges WHERE binding_key = ? AND group_id = ?')
  const find = db.prepare('SELECT challenge_json FROM qq_pending_challenges WHERE binding_key = ? AND group_id = ? AND user_id = ?')
  const consume = db.prepare('DELETE FROM qq_pending_challenges WHERE binding_key = ? AND group_id = ? AND user_id = ? AND challenge_id = ?')
  const pruneAudit = db.prepare('DELETE FROM qq_governance_audit WHERE occurred_at < ?')
  const insertAudit = db.prepare('INSERT INTO qq_governance_audit (binding_key, group_id, occurred_at, event_json) VALUES (?, ?, ?, ?)')
  const ownedPending = db.prepare(`
    SELECT binding_key, challenge_json FROM qq_pending_challenges
    WHERE json_extract(binding_key, '$[2]') = ?
  `)
  const listAudit = db.prepare(`
    SELECT event_json FROM qq_governance_audit WHERE binding_key = ? AND group_id = ?
    ORDER BY occurred_at DESC, id DESC LIMIT ?
  `)

  function recordAudit(binding: GroupGovernanceBinding, event: GroupGovernanceAuditEvent, now: number) {
    pruneAudit.run(now - AUDIT_RETENTION_MS)
    if (event.occurredAt >= now - AUDIT_RETENTION_MS) {
      insertAudit.run(key(binding), event.groupId, event.occurredAt, JSON.stringify(event))
    }
  }
  return {
    revokeDetached(ownerUserId, active, now) {
      const allowed = new Set(active.map(({ groupId, binding }) => JSON.stringify([key(binding), groupId])))
      runSqliteTransaction(db, () => {
        pruneAudit.run(now - AUDIT_RETENTION_MS)
        for (const row of ownedPending.all(ownerUserId) as { binding_key: string; challenge_json: string }[]) {
          const { groupId, userId, userName, challengeId, dryRun } = JSON.parse(row.challenge_json) as GroupGovernanceChallenge
          if (allowed.has(JSON.stringify([row.binding_key, groupId]))) continue
          if (!consume.run(row.binding_key, groupId, userId, challengeId).changes) continue
          const event: GroupGovernanceAuditEvent = {
            id: randomUUID(), groupId, userId, ...(userName === undefined ? {} : { userName }),
            trigger: 'join_resolved', outcome: 'cancelled', dryRun, occurredAt: now,
            detail: 'Verification binding or rule changed',
          }
          insertAudit.run(row.binding_key, groupId, now, JSON.stringify(event))
        }
      })
    },
    getPending(binding, groupId, userId) {
      const row = find.get(key(binding), groupId, userId) as { challenge_json: string } | undefined
      return row && JSON.parse(row.challenge_json) as GroupGovernanceChallenge
    },
    listPending(binding, groupId) {
      return (list.all(key(binding), groupId) as { challenge_json: string }[])
        .map(row => JSON.parse(row.challenge_json) as GroupGovernanceChallenge)
    },
    savePending(binding, challenge) {
      return save.run(key(binding), challenge.groupId, challenge.userId, challenge.challengeId,
        challenge.expiresAt, JSON.stringify(challenge)).changes > 0
    },
    consumePending(binding, challenge, event) {
      return runSqliteTransaction(db, () => {
        if (!consume.run(key(binding), challenge.groupId, challenge.userId, challenge.challengeId).changes) return false
        if (event) recordAudit(binding, event, event.occurredAt)
        return true
      })
    },
    recordAudit,
    listAudit(binding, groupId, now) {
      pruneAudit.run(now - AUDIT_RETENTION_MS)
      return (listAudit.all(key(binding), groupId, AUDIT_LIMIT) as { event_json: string }[])
        .map(row => JSON.parse(row.event_json) as GroupGovernanceAuditEvent)
    },
  }
}
