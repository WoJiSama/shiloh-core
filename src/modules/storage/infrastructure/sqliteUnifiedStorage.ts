import type { UnifiedStorageHealth, UnifiedStoragePort } from '../../../contracts/unifiedStorage.js'
import { createSqliteCommitmentStore } from './sqliteCommitmentStore.js'
import { openUnifiedSqliteDatabase, type SqliteOpenOptions } from './sqliteDatabase.js'
import { createSqliteLivingMemoryStore } from './sqliteLivingMemoryStore.js'
import { createSqliteLongTermMemoryStore } from './sqliteLongTermMemoryStore.js'
import { applyUnifiedSqliteMigrations, getUnifiedSqliteSchemaVersion } from './sqliteMigrations.js'
import { createSqliteOwnerTurnRequestStore } from './sqliteOwnerTurnRequestStore.js'
import { createSqliteQqMessageProcessingStore } from './sqliteQqMessageProcessingStore.js'
import { createSqliteWorkingMemoryStore } from './sqliteWorkingMemoryStore.js'

export interface SqliteUnifiedStorageOptions extends Omit<SqliteOpenOptions, 'filename'> {
  readonly filename?: string
  readonly now?: number
}

function readCount(row: Record<string, unknown> | undefined): number {
  return Number(row?.count ?? 0)
}

/**
 * Creates a ready-to-use 3-layer UnifiedStoragePort backed by embedded SQLite (`node:sqlite`).
 * Opens the database in WAL mode with strict foreign keys, applies pending relational migrations,
 * and binds Working Memory, Long-Term Memory, and Unified Commitments to the same database handle.
 */
export function createSqliteUnifiedStorage(options: SqliteUnifiedStorageOptions = {}): UnifiedStoragePort {
  const { now, filename = ':memory:', ...openOptions } = options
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
  let closed = false

  return {
    dialect: 'sqlite',
    working,
    ownerRequests: createSqliteOwnerTurnRequestStore(db),
    qq: createSqliteQqMessageProcessingStore(db, working.appendInTransaction),
    longTerm,
    commitments,
    living,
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
