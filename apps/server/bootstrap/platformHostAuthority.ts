import path from 'node:path'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import { openUnifiedSqliteDatabase, runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'

const leaseMs = 45_000
/** Bind one data directory to a single tenant and principal before starting transports or timers. */
export function acquirePlatformHost(input: {
  dataDir: string
  identity: PlatformIdentity
  assembly: string
  onLost(): void
}) {
  const id = randomUUID()
  const root = path.resolve(input.dataDir)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const canonical = realpathSync.native(root)
  if (process.platform === 'win32' ? canonical.toLowerCase() !== root.toLowerCase() : canonical !== root) {
    throw new Error('宿主数据目录不可重定向')
  }
  const filename = path.join(root, 'jarvis-unified.sqlite')
  for (const suffix of ['', '-shm', '-wal', '-journal']) {
    const file = lstatSync(filename + suffix, { throwIfNoEntry: false })
    if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1)) throw new Error('宿主状态文件无效')
  }
  const db = openUnifiedSqliteDatabase({ filename, synchronous: 'FULL' })
  const { tenantId, agentId, ownerUserId } = input.identity
  let deadline = performance.now() + leaseMs
  let closed = false
  let lost = false
  try {
    applyUnifiedSqliteMigrations(db)
    const scopedOwner = runSqliteTransaction(db, () => {
      db.prepare(`INSERT OR IGNORE INTO platform_host(slot,tenant_id,owner_user_id,agent_id,scoped_owner)
        VALUES(1,?,?,?,?)`).run(tenantId, ownerUserId, agentId, input.assembly === 'standard' ? 1 : 0)
      const row = db.prepare('SELECT * FROM platform_host WHERE slot = 1').get()
      if (!row || row.tenant_id !== tenantId || row.owner_user_id !== ownerUserId || row.agent_id !== agentId) {
        throw new Error('数据目录已绑定其他身份，请恢复原 identity 或使用独立目录')
      }
      const at = Date.now()
      const updated = db.prepare(`UPDATE platform_host SET lease_id = ?, lease_until = ?
        WHERE slot = 1 AND (lease_id IS NULL OR lease_until <= ?)`).run(id, at + leaseMs, at)
      if (updated.changes !== 1) throw new Error('实例已有运行中的宿主')
      return row.scoped_owner === 1
    })
    const lose = () => {
      if (!closed && !lost) {
        lost = true
        input.onLost()
      }
      return false
    }
    const isCurrent = () => {
      if (closed || lost) return false
      if (performance.now() >= deadline) return lose()
      try {
        return !!db.prepare('SELECT 1 FROM platform_host WHERE slot=1 AND lease_id=? AND lease_until>?').get(id, Date.now()) || lose()
      } catch { return lose() }
    }
    const interval = setInterval(() => {
      if (!isCurrent()) return
      try {
        const localDeadline = performance.now() + leaseMs
        const at = Date.now()
        if (db.prepare('UPDATE platform_host SET lease_until=? WHERE slot=1 AND lease_id=? AND lease_until>?')
          .run(at + leaseMs, id, at).changes !== 1) lose()
        else deadline = localDeadline
      } catch { lose() }
    }, 10_000)
    interval.unref()
    return { isCurrent, scopedOwner, close() {
      if (closed) return
      closed = true
      clearInterval(interval)
      try { db.prepare('UPDATE platform_host SET lease_id=NULL,lease_until=0 WHERE slot=1 AND lease_id=?').run(id) }
      finally { db.close() }
    } }
  } catch (error) {
    db.close()
    throw error
  }
}
