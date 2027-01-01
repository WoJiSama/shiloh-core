import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { Pool } from 'pg'
import { createPool } from 'mysql2/promise'
import type { DataScope, SqlDatabase, SqlDialect, SqlExecutor, SqlValue, TransactionOptions } from '../../../contracts/persistence.js'
export type { DataScope, SqlDatabase, SqlDialect, SqlExecutor, SqlValue }

type Result = { rows: object[]; changes: number }
type Connection = {
  run(text: string, values: readonly SqlValue[], read: boolean): Promise<Result>
  release(discard: boolean): void
}
const active = new AsyncLocalStorage<Set<Database>>()

function executor(dialect: SqlDialect, run: Connection['run']): SqlExecutor {
  return {
    dialect, forUpdate: dialect === 'sqlite' ? '' : ' FOR UPDATE',
    async query<Row extends object>(text: string, values: readonly SqlValue[] = []) {
      return (await run(text, values, true)).rows as Row[]
    },
    async one<Row extends object>(text: string, values: readonly SqlValue[] = []) {
      return (await run(text, values, true)).rows[0] as Row | undefined
    },
    async execute(text, values = []) { return (await run(text, values, false)).changes },
  }
}

export abstract class Database implements SqlDatabase {
  readonly query: SqlExecutor['query']
  readonly one: SqlExecutor['one']
  readonly execute: SqlExecutor['execute']
  readonly forUpdate: string
  protected closed = false
  constructor(readonly dialect: SqlDialect) {
    const root = executor(dialect, (sql, values, read) => this.exclusive(tx =>
      read ? tx.query(sql, values).then(rows => ({ rows, changes: 0 }))
        : tx.execute(sql, values).then(changes => ({ rows: [], changes }))))
    this.query = root.query
    this.one = root.one
    this.execute = root.execute
    this.forUpdate = root.forUpdate
  }
  protected abstract acquire(): Promise<Connection>
  abstract close(): Promise<void>

  /** Pin the session for schema locks. Business code only receives SqlDatabase. */
  async exclusive<T>(work: (session: SqlExecutor) => Promise<T>, options: TransactionOptions = {}, atomic = false): Promise<T> {
    if (active.getStore()?.has(this)) throw new Error('Nested database access: use the supplied transaction executor')
    if (this.closed) throw new Error('Database closed')
    const end = Date.now() + (options.deadlineMs ?? 30000)
    const check = () => {
      options.signal?.throwIfAborted()
      if (Date.now() >= end) throw new Error('SQL deadline exceeded')
    }
    check()
    const connection = await this.acquire()
    let live = true, began = false, discard = false
    const raw = (text: string) => connection.run(text, [], false)
    const pending = new Set<Promise<Result>>()
    const tx = executor(this.dialect, async (text, values, read) => {
      if (!live) throw new Error('Expired transaction executor')
      check()
      if (values.some(v => typeof v === 'number' && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))) {
        throw new RangeError('SQL numbers must be finite and exact')
      }
      const result = connection.run(text, values, read)
      pending.add(result)
      try { return await result } finally { pending.delete(result) }
    })
    try {
      check()
      if (atomic) {
        await raw(this.dialect === 'sqlite' && options.mode !== 'read' ? 'BEGIN IMMEDIATE' : 'BEGIN')
        began = true
      }
      const result = await active.run(new Set(active.getStore()).add(this), () => work(tx))
      live = false
      if (pending.size) throw new Error('Unawaited SQL operation')
      check()
      if (atomic) await raw('COMMIT')
      return result
    } catch (error) {
      live = false
      await Promise.allSettled(pending)
      if (began) {
        try { await raw('ROLLBACK') } catch { discard = true }
      } else if (this.dialect !== 'sqlite') discard = true
      throw error
    } finally {
      live = false
      connection.release(discard)
    }
  }
  transaction<T>(work: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions) {
    return this.exclusive(work, options, true)
  }
}

/** All operations (including nontransactional reads) share the same FIFO permit. */
export class SerializedSqliteTransactionRunner extends Database {
  private readonly handle: DatabaseSync
  private tail = Promise.resolve()
  private readonly lag = monitorEventLoopDelay({ resolution: 20 })
  private depth = 0
  private completed = 0
  private broken = false
  constructor(filename: string, busyTimeoutMs = 250) {
    super('sqlite')
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 1 || busyTimeoutMs > 5000) throw new RangeError('Invalid busy timeout')
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
    this.handle = new DatabaseSync(filename)
    try {
      this.handle.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=' + busyTimeoutMs +
        '; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      if (filename !== ':memory:' && this.handle.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
        throw new Error('SQLite WAL unavailable')
      }
      this.lag.enable()
    } catch (error) { this.handle.close(); throw error }
  }
  heartbeat() { return { waiting: this.depth, completed: this.completed, lagP99Ms: this.lag.percentile(99) / 1e6 } }
  protected async acquire(): Promise<Connection> {
    if (this.depth >= 2048) throw new Error('SQLite queue full')
    const before = this.tail
    let next!: () => void
    this.tail = new Promise<void>(resolve => { next = resolve })
    this.depth++
    await before
    this.depth--
    if (this.broken) { next(); throw new Error('SQLite connection unusable') }
    return {
      run: async (sql, values, read) => {
        const statement = this.handle.prepare(sql)
        if (!read) return { rows: [], changes: Number(statement.run(...values).changes) }
        statement.setReadBigInts(true)
        const rows = statement.all(...values)
        for (const row of rows) for (const [key, v] of Object.entries(row)) {
          if (typeof v === 'bigint') row[key] = Number.isSafeInteger(Number(v)) ? Number(v) : String(v)
        }
        return { rows, changes: 0 }
      },
      release: bad => {
        this.completed++
        this.broken = bad
        // SQLITE_CONSTRAINT_ROLLBACK can end the transaction itself. Never
        // reuse a handle with an open transaction or an unreadable database.
        if (bad) {
          try {
            if (this.handle.isTransaction === false && this.handle.prepare('PRAGMA schema_version').get()) this.broken = false
          } catch { /* keep failed handles quarantined */ }
        }
        // Resolving a saturated FIFO exclusively via microtasks drains the
        // entire backlog before timers and sockets run. Hand off only after
        // commit/rollback. Keep the queued permit in place while yielding.
        if (this.depth > 0 && !this.broken) setImmediate(next)
        else next()
      },
    }
  }
  async close() {
    if (active.getStore()?.has(this)) throw new Error('Cannot close inside a transaction')
    if (this.closed) return
    this.closed = true
    await this.tail
    this.lag.disable()
    this.handle.close()
  }
}

export interface PoolSettings {
  max: number; idleMs: number; lifetimeSeconds: number; connectMs: number
  mysqlPublicKeyFile?: string; mysqlCaFile?: string
}
export function poolSettings(env: NodeJS.ProcessEnv): PoolSettings {
  function integer(key: string, fallback: number, limit: number) {
    const n = Number(env[key] ?? fallback)
    if (!Number.isSafeInteger(n) || n < 1 || n > limit) throw new Error('Invalid ' + key)
    return n
  }
  return { max: integer('SQL_POOL_MAX', 8, 256), idleMs: integer('SQL_POOL_IDLE_MS', 30000, 3600000),
    ...(env.SQL_MYSQL_PUBLIC_KEY_FILE ? {mysqlPublicKeyFile:env.SQL_MYSQL_PUBLIC_KEY_FILE} : {}),
    ...(env.SQL_MYSQL_CA_FILE ? {mysqlCaFile:env.SQL_MYSQL_CA_FILE} : {}),
    lifetimeSeconds: integer('SQL_POOL_LIFETIME_SECONDS', 1800, 86400), connectMs: integer('SQL_CONNECT_MS', 5000, 60000) }
}

function postgresSql(text: string, count: number) {
  let i = 0
  const sql = text.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?/g, token => token === '?' ? '$' + (++i) : token)
  if (i !== count) throw new Error('SQL bind count mismatch')
  return sql
}

class PostgresDatabase extends Database {
  private readonly pool: Pool
  constructor(url: string, settings: PoolSettings) {
    super('postgres')
    this.pool = new Pool({ connectionString: url, max: settings.max, idleTimeoutMillis: settings.idleMs,
      maxLifetimeSeconds: settings.lifetimeSeconds, connectionTimeoutMillis: settings.connectMs, statement_timeout: 30000,
      idle_in_transaction_session_timeout: 30000, options: '-c timezone=UTC' })
    this.pool.on('error', () => { /* pg discards disconnected idle clients */ })
  }
  protected async acquire(): Promise<Connection> {
    const client = await this.pool.connect()
    return {
      run: async (sql, values) => {
        const result = await client.query(postgresSql(sql, values.length), [...values])
        return { rows: result.rows, changes: result.rowCount ?? 0 }
      },
      release: bad => client.release(bad),
    }
  }
  async close() { if (!this.closed) { this.closed = true; await this.pool.end() } }
}

// mysql2/promise returns a new facade for each checkout, but .connection
// identifies the physical pooled session, even when thread IDs get recycled.
export class MysqlSessions {
  private readonly initialized = new WeakMap<object, number>()
  async prepare(client: { connection: object; query(sql: string): Promise<unknown> }) {
    const born = this.initialized.get(client.connection)
    if (born !== undefined) return born
    const now = Date.now()
    await client.query("SET time_zone = '+00:00', innodb_lock_wait_timeout = 10, foreign_key_checks = 1")
    await client.query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin')
    this.initialized.set(client.connection, now)
    return now
  }
}

class MysqlDatabase extends Database {
  private readonly pool
  private readonly sessions = new MysqlSessions()
  constructor(url: string, private readonly settings: PoolSettings) {
    super('mysql')
    const endpoint = new URL(url)
    if (endpoint.search || !endpoint.pathname.slice(1)) throw new Error('MySQL requires a database and explicit pool configuration')
    this.pool = createPool({ uri: url, charset: 'UTF8MB4_BIN', timezone: 'Z', supportBigNumbers: true,
      ...(settings.mysqlCaFile ? {ssl:{ca:readFileSync(settings.mysqlCaFile),rejectUnauthorized:true,verifyIdentity:true}} : {}),
      ...(settings.mysqlPublicKeyFile ? {serverPublicKey:readFileSync(settings.mysqlPublicKeyFile)} : {}),
      allowPublicKeyRetrieval: false,
      bigNumberStrings: true, multipleStatements: false, connectionLimit: settings.max, maxIdle: settings.max - 1,
      idleTimeout: settings.idleMs, connectTimeout: settings.connectMs, queueLimit: settings.max * 8 })
  }
  protected async acquire(): Promise<Connection> {
    const request = this.pool.getConnection()
    let timer: NodeJS.Timeout | undefined
    const client = await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void request.then(c => c.release(), () => undefined)
        reject(new Error('SQL pool timeout'))
      }, this.settings.connectMs)
    })]).finally(() => clearTimeout(timer))
    let born: number
    try { born = await this.sessions.prepare(client) }
    catch (error) { client.destroy(); throw error }
    return {
      run: async (sql, values) => {
        const query = { sql, timeout: 30000 }
        const [data] = values.length
          ? await client.execute(query, values.map(v => typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v) : v))
          : await client.query(query)
        return Array.isArray(data) ? { rows: data, changes: 0 } : { rows: [], changes: data.affectedRows }
      },
      release: bad => {
        if (bad || Date.now() - born >= this.settings.lifetimeSeconds * 1000) {
          client.destroy()
        } else client.release()
      },
    }
  }
  async close() { if (!this.closed) { this.closed = true; await this.pool.end() } }
}

export function databaseUrl(env: NodeJS.ProcessEnv) {
  const first = env.DATABASE_URL?.trim(), second = env.SQL_DSN?.trim()
  if (first && second && first !== second) throw new Error('Conflicting DATABASE_URL and SQL_DSN')
  return first || second
}

export async function checkMysql(tx: SqlExecutor) {
  const info = await tx.one<{ engine_version: string; charset_name: string }>(
    'SELECT VERSION() AS engine_version, @@character_set_database AS charset_name')
  if (!info || !/^(8\.(?:[4-9]|[1-9]\d+)|9\.\d+|[1-9]\d+\.\d+)\./.test(info.engine_version) ||
    /MariaDB/i.test(info.engine_version)) throw new Error('MySQL 8.4+ required')
  if (info.charset_name !== 'utf8mb4' ||
    await tx.one("SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE' AND (table_collation NOT LIKE 'utf8mb4%' OR engine<>'InnoDB')") ||
    await tx.one("SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND character_set_name<>'utf8mb4'")) {
    throw new Error('MySQL requires InnoDB and utf8mb4 for schema, tables and columns')
  }
  await tx.execute('CREATE TEMPORARY TABLE shiloh_unicode_probe (probe_text VARCHAR(16)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4')
  try {
    await tx.execute('BEGIN')
    try {
      await tx.execute('INSERT INTO shiloh_unicode_probe VALUES (?)', ['中文🪷'])
      if ((await tx.one('SELECT probe_text FROM shiloh_unicode_probe'))?.probe_text !== '中文🪷') throw new Error('MySQL Unicode round trip failed')
    } finally { await tx.execute('ROLLBACK') }
    if (await tx.one('SELECT * FROM shiloh_unicode_probe')) throw new Error('MySQL transactional rollback failed')
  } finally { await tx.execute('DROP TEMPORARY TABLE shiloh_unicode_probe') }
}

export async function openDatabase(filename: string, url?: string, settings = poolSettings({})): Promise<Database> {
  if (!url) return new SerializedSqliteTransactionRunner(filename)
  if (url.startsWith('sqlite:')) {
    const local = url.slice(7).replace(/^\/\/\/(?=[A-Za-z]:)/, '').replace(/^\/\//, '')
    if (!local) throw new Error('Missing SQLite file')
    return new SerializedSqliteTransactionRunner(local)
  }
  const postgres = /^postgres(?:ql)?:\/\//.test(url)
  if (!postgres && !/^mysql:\/\//.test(url)) throw new Error('Unsupported database URL')
  let opened: Database | undefined
  try {
    const db = postgres ? new PostgresDatabase(url, settings) : new MysqlDatabase(url, settings)
    opened = db
    await db.exclusive(async tx => {
      if (db.dialect === 'mysql') return checkMysql(tx)
      if (Number((await tx.one('SHOW server_version_num'))?.server_version_num) < 160000 ||
        (await tx.one('SHOW server_encoding'))?.server_encoding !== 'UTF8') throw new Error('PostgreSQL 16+ UTF8 required')
    })
    return db
  } catch (error) {
    await opened?.close().catch(() => undefined)
    // Driver exceptions can contain the full DSN. Retain only known diagnostics.
    const codes = new Set(['ECONNREFUSED','ETIMEDOUT','ENOTFOUND','ECONNRESET','EAI_AGAIN','ENOENT','EACCES',
      'ERR_INVALID_URL','ER_ACCESS_DENIED_ERROR','ER_BAD_DB_ERROR','ER_DBACCESS_DENIED_ERROR',
      '28P01','28000','3D000','42501','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN'])
    const raw = (error as { code?: string } | null)?.code
    const message = error instanceof Error ? error.message : ''
    const code = raw && codes.has(raw) ? raw : message.startsWith('MySQL requires a database') ? 'MYSQL_CONFIG'
      : /^(MySQL 8\.4|PostgreSQL 16)/.test(message) ? 'SQL_VERSION_OR_ENCODING'
      : /^MySQL (requires|Unicode|transactional)/.test(message) ? 'MYSQL_SCHEMA_OR_ENCODING' : 'SQL_UNAVAILABLE'
    throw new Error('Remote SQL startup failed (' + code + '). Check version, availability, Unicode and database permissions.', { cause: { code } })
  }
}
