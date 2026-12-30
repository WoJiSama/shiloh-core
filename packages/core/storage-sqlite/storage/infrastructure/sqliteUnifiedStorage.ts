import type { DatabaseSync } from 'node:sqlite'
import type {
  MemoryProvenance,
  RemoteOpsStore,
  SubjectRedactionResult,
  UnifiedStorageHealth,
  UnifiedStoragePort,
} from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { assertValidUnifiedScopeKey, serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteCommitmentStore, redactCommitments } from './sqliteCommitmentStore.js'
import { openUnifiedSqliteDatabase, runSqliteTransaction, type SqliteOpenOptions } from './sqliteDatabase.js'
import { createSqliteEventDeliveryStore } from './sqliteEventDeliveryStore.js'
import { createSqliteLivingMemoryStore } from './sqliteLivingMemoryStore.js'
import { createSqliteLongTermMemoryStore } from './sqliteLongTermMemoryStore.js'
import { applyUnifiedSqliteMigrations, getUnifiedSqliteSchemaVersion } from './sqliteMigrations.js'
import { createSqliteOwnerTurnRequestStore } from './sqliteOwnerTurnRequestStore.js'
import { createSqliteQqMessageProcessingStore } from './sqliteQqMessageProcessingStore.js'
import { createSqliteRemoteOpsStore } from './sqliteRemoteOpsStore.js'
import { clearSubjectWorkingSummaries, createSqliteWorkingMemoryStore } from './sqliteWorkingMemoryStore.js'

export interface SqliteUnifiedStorageOptions extends Omit<SqliteOpenOptions, 'filename'> {
  /** Invalidates in-process persona caches when a sample or its source changes. */
  readonly onVibeSamplesInvalidated?: () => void
  readonly afterGlobalErasure?: (agentId:string,subjectId:string) => void
  readonly filename?: string
  readonly now?: number
}

export interface SqliteUnifiedStorage extends UnifiedStoragePort {
  readonly database: DatabaseSync
  readonly remoteOps: RemoteOpsStore
  getDatabase(): DatabaseSync
}

function readCount(row: Record<string, unknown> | undefined): number {
  return Number(row?.count ?? 0)
}

/** Runs inside the global redaction transaction while job intent ownership is still available. */
function revokeSubjectExecutions(db: DatabaseSync, agentId: string, subjectId: string, at: number): void {
  const tree = `
    WITH RECURSIVE affected(tenant_id, owner_user_id, task_id) AS (
      SELECT t.tenant_id, t.owner_user_id, t.task_id
      FROM execution_tasks t
      LEFT JOIN job_intents j USING (tenant_id, owner_user_id, task_id)
      WHERE ? IN (t.owner_user_id, t.principal_id)
        AND (t.agent_id = ? OR CASE WHEN json_valid(j.request_json)
          THEN json_extract(j.request_json, '$.initiatingAgentId') = ? END)
      UNION
      SELECT child.tenant_id, child.owner_user_id, child.task_id
      FROM execution_tasks child
      JOIN affected parent ON child.tenant_id = parent.tenant_id
        AND child.owner_user_id = parent.owner_user_id AND child.parent_task_id = parent.task_id
      WHERE ? IN (child.owner_user_id, child.principal_id)
    )
  `
  const args = [subjectId, agentId, agentId, subjectId] as const
  const affectedTask = '(tenant_id, owner_user_id, task_id) IN (SELECT * FROM affected)'
  const activeExecutions = `
    SELECT tenant_id, owner_user_id, execution_id FROM executions
    WHERE ${affectedTask} AND status IN ('queued', 'running')
  `

  db.prepare(`${tree}
    UPDATE execution_tasks AS task SET cancelled_at = max(?, created_at)
    WHERE ${affectedTask} AND cancelled_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM executions e
        WHERE e.tenant_id = task.tenant_id AND e.owner_user_id = task.owner_user_id AND e.task_id = task.task_id
          AND (e.status IN ('succeeded', 'cancelled') OR (e.status = 'failed' AND e.attempt = task.max_attempts))
      )
  `).run(...args, at)
  db.prepare(`${tree}
    UPDATE execution_approvals SET status = 'cancelled', decided_at = max(?, requested_at)
    WHERE ${affectedTask} AND status = 'pending'
  `).run(...args, at)
  // Keep locks for dispatched work whose side effects are still uncertain.
  db.prepare(`${tree}
    DELETE FROM writer_locks WHERE domain = 'session'
      AND (tenant_id, owner_user_id, execution_id) IN (
        ${activeExecutions} AND status = 'queued' AND started_at IS NULL
      )
  `).run(...args)
  db.prepare(`${tree}
    UPDATE execution_leases SET revoked_at = ?
    WHERE revoked_at IS NULL AND (tenant_id, owner_user_id, execution_id) IN (${activeExecutions})
  `).run(...args, at)
  db.prepare(`${tree}
    UPDATE executions
    SET status = CASE WHEN status = 'queued' AND started_at IS NULL THEN 'cancelled' ELSE 'unknown' END,
        finished_at = max(?, coalesce(started_at, queued_at))
    WHERE ${affectedTask} AND status IN ('queued', 'running')
  `).run(...args, at)
  db.prepare(`${tree}
    UPDATE repair_grants SET closed = 'revoked' WHERE ${affectedTask} AND closed IS NULL
  `).run(...args)
  db.prepare(`${tree} DELETE FROM job_intents WHERE ${affectedTask}`).run(...args)
}

/**
 * Creates a ready-to-use 3-layer UnifiedStoragePort backed by embedded SQLite (`node:sqlite`).
 * Opens the database in WAL mode with strict foreign keys, applies pending relational migrations,
 * and binds Working Memory, Long-Term Memory, and Unified Commitments to the same database handle.
 */
export function createSqliteUnifiedStorage(options: SqliteUnifiedStorageOptions = {}): SqliteUnifiedStorage {
  const { now, afterGlobalErasure, onVibeSamplesInvalidated, filename = ':memory:', ...openOptions } = options
  const db = openUnifiedSqliteDatabase({ ...openOptions, filename })
  try {
    if (!openOptions.readOnly) {
      applyUnifiedSqliteMigrations(db, now)
    }
  } catch (error) {
    db.close()
    throw error
  }
  const working = createSqliteWorkingMemoryStore(db)
  const longTerm = createSqliteLongTermMemoryStore(db)
  const commitments = createSqliteCommitmentStore(db)
  const living = createSqliteLivingMemoryStore(db)
  if (onVibeSamplesInvalidated) {
    const invalidate = onVibeSamplesInvalidated
    function changed<A extends unknown[], T>(method: (...args: A) => Promise<T>, affected: (value: T) => boolean = () => true) {
      return async (...args: A) => {
        const value = await method(...args)
        if (affected(value)) invalidate()
        return value
      }
    }
    working.markRecalled = changed(working.markRecalled, Boolean)
    working.pruneExpired = changed(working.pruneExpired, result => result.deletedMessages > 0)
    working.purgeScope = changed(working.purgeScope)
    working.purgeSubject = changed(working.purgeSubject)
    longTerm.recordRedaction = changed(longTerm.recordRedaction)
    longTerm.purgeSubject = changed(longTerm.purgeSubject)
    living.saveVibeSample = changed(living.saveVibeSample)
    living.setVibeSampleEnabled = changed(living.setVibeSampleEnabled, Boolean)
    living.deleteVibeSample = changed(living.deleteVibeSample, Boolean)
  }
  let closed = false

  return {
    dialect: 'sqlite',
    database: db,
    getDatabase: () => db,
    working,
    deliveries: createSqliteEventDeliveryStore(db),
    ownerRequests: createSqliteOwnerTurnRequestStore(db),
    qq: createSqliteQqMessageProcessingStore(db, working.appendInTransaction),
    longTerm,
    commitments,
    living,
    remoteOps: createSqliteRemoteOpsStore(db),
    async redactSubject({ agentId, subjectId, scope, disabled = true, now: at }): Promise<SubjectRedactionResult> {
      const validScope = scope ? assertValidUnifiedScopeKey(scope) : null
      if (validScope && validScope.agentId !== agentId) {
        throw new Error('Redaction scope must belong to the requested agent')
      }
      const scopeKey = validScope ? serializeUnifiedScopeKey(validScope) : null
      const redactionScopeKey = scopeKey ?? ''

      const result = runSqliteTransaction(db, () => {
        // 1. Upsert memory_redactions rule (empty string scope_key denotes global rule in SQLite schema).
        const previous = db.prepare(`
          SELECT disabled, erased_before_at, updated_at
          FROM memory_redactions
          WHERE agent_id = ? AND subject_id = ? AND scope_key = ?
        `).get(agentId, subjectId, redactionScopeKey) as
          | { disabled: number; erased_before_at: number; updated_at: number }
          | undefined
        const nextDisabled = disabled ? 1 : 0
        const nextErasedBeforeAt = Math.max(at, previous?.erased_before_at ?? at)
        const nextUpdatedAt = Math.max(at, previous?.updated_at ?? at)
        if (previous) {
          db.prepare(`
            UPDATE memory_redactions
            SET disabled = ?, erased_before_at = ?, updated_at = ?
            WHERE agent_id = ? AND subject_id = ? AND scope_key = ?
          `).run(nextDisabled, nextErasedBeforeAt, nextUpdatedAt, agentId, subjectId, redactionScopeKey)
        } else {
          db.prepare(`
            INSERT INTO memory_redactions (agent_id, subject_id, scope_key, disabled, erased_before_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(agentId, subjectId, redactionScopeKey, nextDisabled, nextErasedBeforeAt, nextUpdatedAt)
        }

        db.prepare(`DELETE FROM execution_artifacts WHERE agent_id = ?
          AND (principal_id = ? OR owner_user_id = ?) AND (? IS NULL OR scope_key = ?)`)
          .run(agentId, subjectId, subjectId, scopeKey, scopeKey)
        if (scopeKey === null) {
          db.prepare(`DELETE FROM cli_config_sync_reports WHERE json_extract(scope,'$[2]')=? AND
            (json_extract(scope,'$[1]')=? OR EXISTS (SELECT 1 FROM review_authority a
            WHERE a.tenant_id=json_extract(scope,'$[0]') AND a.owner_id=json_extract(scope,'$[1]')
            AND a.agent_id=json_extract(scope,'$[2]') AND a.principal_id=?))`).run(agentId,subjectId,subjectId)
          db.prepare(`DELETE FROM automation_rules WHERE agent_id=? AND (owner_user_id=? OR EXISTS (
            SELECT 1 FROM review_authority a WHERE a.tenant_id=automation_rules.tenant_id AND a.owner_id=automation_rules.owner_user_id
            AND a.agent_id=automation_rules.agent_id AND a.principal_id=?))`).run(agentId,subjectId,subjectId)
          db.prepare(`UPDATE automation_deliveries SET request=NULL WHERE EXISTS(
            SELECT 1 FROM execution_tasks t WHERE t.tenant_id=automation_deliveries.tenant_id AND
            t.owner_user_id=automation_deliveries.owner_user_id AND t.task_id=automation_deliveries.task_id
            AND t.agent_id=? AND (t.principal_id=? OR t.owner_user_id=?))`).run(agentId,subjectId,subjectId)
          for (const table of ['workspace_review_threads','workspace_review_snapshots']) {
            db.prepare(`DELETE FROM ${table} WHERE agent_id=? AND (owner_id=? OR EXISTS (
              SELECT 1 FROM review_authority a WHERE a.tenant_id=${table}.tenant_id AND a.owner_id=${table}.owner_id
              AND a.agent_id=${table}.agent_id AND a.principal_id=?))`).run(agentId,subjectId,subjectId)
          }
          db.prepare('UPDATE review_authority SET generation=generation+1 WHERE agent_id=? AND (owner_id=? OR principal_id=?)')
            .run(agentId,subjectId,subjectId)
          for(const table of ['direct_transfers','direct_devices']){
            db.prepare(`DELETE FROM ${table} WHERE EXISTS(SELECT 1 FROM ephemeral_owner_cleanup o
              WHERE o.tenant_id=${table}.tenant_id AND o.owner_user_id=${table}.owner_user_id
              AND o.agent_id=? AND (o.owner_user_id=? OR o.principal_id=?))`).run(agentId,subjectId,subjectId)
          }
          db.prepare("UPDATE ssh_nodes SET state='erasing',name='' WHERE state='active' AND agent_id=? AND (principal_id=? OR owner_user_id=?)")
            .run(agentId,subjectId,subjectId)
          db.prepare("UPDATE ssh_operations SET path=NULL WHERE device_id IN (SELECT device_id FROM ssh_nodes WHERE state='erasing')").run()
          db.prepare("UPDATE device_invitations SET secret_hash=NULL WHERE id IN (SELECT invitation_id FROM ssh_nodes WHERE state='erasing')").run()
          db.prepare("UPDATE enrolled_devices SET status='revoked',token_hash=NULL,decided_at=? WHERE device_id IN (SELECT device_id FROM ssh_nodes WHERE state='erasing')").run(at)
          // External sessions are owner-level projections. Keep the non-body
          // execution ledger and generation tombstones when the owner forgets.
          const subject = "(json_extract(authority,'$[1]')=? OR json_extract(authority,'$[2]')=?)"
          db.prepare('UPDATE external_session_consent SET generation=generation+1,content=0,model=0,expires_at=0 WHERE '+subject)
            .run(subjectId,subjectId)
          db.prepare('DELETE FROM external_sessions WHERE '+subject).run(subjectId,subjectId)
          db.prepare(`DELETE FROM session_cursors WHERE owner_user_id=? OR EXISTS (
            SELECT 1 FROM execution_tasks t WHERE t.tenant_id=session_cursors.tenant_id AND
              t.owner_user_id=session_cursors.owner_user_id AND t.principal_id=? AND t.agent_id=?)`).run(subjectId,subjectId,agentId)
          revokeSubjectExecutions(db, agentId, subjectId, at)
        }
        // 2. Scrub long_term_memories + long_term_memories_fts for matching subject or provenance author.
        const hasFts = Boolean(
          db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'long_term_memories_fts'").get(),
        )
        const ltmRows = db.prepare(`
          SELECT id, subject_id, provenance_json
          FROM long_term_memories
          WHERE agent_id = ?${scopeKey === null ? '' : ` AND (scope_key = ? OR CASE WHEN json_valid(provenance_json)
            THEN json_extract(provenance_json, '$.sourceScopeKey') = ? ELSE 0 END)`}
        `).all(...(scopeKey === null ? [agentId] : [agentId, scopeKey, scopeKey])) as Array<{
          id: string
          subject_id: string | null
          provenance_json: string
        }>
        const scrubLtm = db.prepare(`
          UPDATE long_term_memories
          SET status = 'redacted', content = '[REDACTED]', provenance_json = '{}', tags_json = '[]',
              embedding_json = NULL, embedding_model = NULL, search_token_count = NULL,
              updated_at = ?, version = version + 1
          WHERE id = ? AND status != 'redacted'
        `)
        const deleteFts = hasFts
          ? db.prepare('DELETE FROM long_term_memories_fts WHERE entry_id = ?')
          : null
        let longTermRedacted = 0
        for (const row of ltmRows) {
          let authorId: string | undefined
          try {
            authorId = (JSON.parse(row.provenance_json) as Partial<MemoryProvenance>).authorId
          } catch {
            authorId = undefined
          }
          if (row.subject_id !== subjectId && authorId !== subjectId) continue
          longTermRedacted += Number(scrubLtm.run(at, row.id).changes)
          deleteFts?.run(row.id)
        }

        // 3. Open loops table removed in schema v28; keep contract field at 0.
        const openLoopsDeleted = 0

        db.prepare(`
          DELETE FROM vibe_feedback_samples
          WHERE agent_id = ? AND source_message_id IN (
            SELECT id FROM working_messages
            WHERE agent_id = ? AND sender_id = ?${scopeKey === null ? '' : ' AND scope_key = ?'}
          )
        `).run(agentId, agentId, subjectId, ...(scopeKey === null ? [] : [scopeKey]))

        // 4. Purge matching working_messages rows (same semantics as sqliteWorkingMemoryStore.purgeSubject).
        clearSubjectWorkingSummaries(db, agentId, subjectId, scopeKey ?? undefined)
        const workingResult = scopeKey !== null
          ? db.prepare('DELETE FROM working_messages WHERE agent_id = ? AND sender_id = ? AND scope_key = ?')
              .run(agentId, subjectId, scopeKey)
          : db.prepare('DELETE FROM working_messages WHERE agent_id = ? AND sender_id = ?')
              .run(agentId, subjectId)
        const workingPurged = Number(workingResult.changes)

        // Revoke only the affected authority and retain non-body evidence of possible side effects.
        const commitmentsCancelled = redactCommitments(db, agentId, subjectId, scopeKey, at)
        db.prepare(`UPDATE device_task_leases SET revoked_at = ? WHERE owner_user_id = ? AND revoked_at IS NULL
          AND ${scopeKey === null ? 'instr(scope_key, ?) = 1' : 'scope_key = ?'}`)
          .run(at, subjectId, scopeKey ?? `owner:${encodeURIComponent(agentId)}:`)

        return { longTermRedacted, openLoopsDeleted, workingPurged, commitmentsCancelled }
      })
      onVibeSamplesInvalidated?.()
      if (scopeKey===null) afterGlobalErasure?.(agentId,subjectId)
      return result
    },
    async health(): Promise<UnifiedStorageHealth> {
      const schemaVersion = getUnifiedSqliteSchemaVersion(db)
      const workingMessages = readCount(db.prepare('SELECT COUNT(*) AS count FROM working_messages').get())
      const longTermActiveEntries = readCount(
        db.prepare("SELECT COUNT(*) AS count FROM long_term_memories WHERE status = 'active'").get(),
      )
      const pendingCommitments = readCount(
        db.prepare("SELECT COUNT(*) AS count FROM unified_commitments WHERE status = 'pending'").get(),
      )
      const unknownCommitments = readCount(
        db.prepare("SELECT COUNT(*) AS count FROM unified_commitments WHERE status = 'unknown'").get(),
      )
      return {
        ok: !closed && schemaVersion > 0,
        dialect: 'sqlite',
        schemaVersion,
        workingMessages,
        longTermActiveEntries,
        pendingCommitments,
        unknownCommitments,
      }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
