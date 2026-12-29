import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export interface SqliteOpenOptions {
  /** File path or `:memory:` for in-memory test databases. */
  readonly filename: string
  readonly readOnly?: boolean
  /** Synchronous pragma (`NORMAL` recommended with WAL; `FULL`/`EXTRA` for strict durability). */
  readonly synchronous?: 'NORMAL' | 'FULL' | 'EXTRA'
  readonly busyTimeoutMs?: number
}

export function openUnifiedSqliteDatabase(options: SqliteOpenOptions): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (!sqlite || major! < 22 || major === 22 && minor! < 15) {
    throw new Error('Unified SQLite storage requires Node.js >= 22.15 with built-in node:sqlite')
  }
  const isMemory = options.filename === ':memory:'
  if (!isMemory && !options.readOnly) {
    fs.mkdirSync(path.dirname(options.filename), { recursive: true })
  }
  const db = new sqlite.DatabaseSync(options.filename, { readOnly: options.readOnly === true })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    db.exec('PRAGMA foreign_keys = ON')
    const busyMs = Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))
    db.exec(`PRAGMA busy_timeout = ${busyMs}`)
    if (!options.readOnly) {
      if (!isMemory) db.exec('PRAGMA journal_mode = WAL')
      const syncMode = options.synchronous ?? 'NORMAL'
      db.exec(`PRAGMA synchronous = ${syncMode}`)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function runSqliteTransaction<T>(db: DatabaseSync, fn: () => T, mode: 'deferred' | 'immediate' = 'immediate'): T {
  if (Object.prototype.toString.call(fn) === '[object AsyncFunction]') {
    throw new TypeError('Async callback requires TransactionRunner.transaction')
  }
  db.exec(mode === 'immediate' ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = fn()
    if (result != null && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).catch(() => undefined)
      throw new TypeError('Promise returned from synchronous SQLite transaction')
    }
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* ignore rollback error after failed statement */ }
    throw error
  }
}
