import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type Owner = { tenantId: string; ownerUserId: string }
type Actor = Owner & { deviceId: string }
type Entry = { entryId: string; deviceId: string; sourceApp: string; text: string; createdAt: number }
type Pull = { cursor: number; more: boolean; auto: boolean; entries: Entry[]; tombstones: string[] }
type Row = { seq: number; entryId: string; deviceId: string; sourceApp: string; text: string | null; createdAt: number }

const ttlMs = 7 * 24 * 60 * 60 * 1000
const dbName = 'clipboard.sqlite'
const maxTextBytes = 256 * 1024
const maxPullBytes = 1024 * 1024
const managerSource = /1password|onepassword|bitwarden|keepass|lastpass|dashlane|nordpass|proton[\s._-]*pass|roboform|enpass|password[\s._-]*(?:manager|safe|vault)|(?:apple|icloud|google|microsoft)[\s._-]*passwords?|^passwords$/iu
const sensitiveText = /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|\b(?:bearer|basic)\s+[a-z0-9+/._=-]{8,}|\b(?:password|passwd|pwd|secret|(?:access|refresh)[ _-]?token|api[ _-]?key)\s*["']?\s*[:=]\s*\S+|[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]+:[^\s/@]+@/iu

export function blockedClipboardContent(sourceApp:string,text:string) {
  return !sourceApp.trim() || Buffer.byteLength(sourceApp)>128 || /[\x00-\x1f\x7f]/u.test(sourceApp) ||
    !text.length || text.includes('\0') || managerSource.test(sourceApp.normalize('NFKC')) || sensitiveText.test(text)
}

function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}

function statIfPresent(filename: string) {
  try {
    return fs.lstatSync(filename)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function checkStoreFiles(root: string) {
  for (const name of [dbName, dbName + '-journal', dbName + '-wal', dbName + '-shm']) {
    const filename = path.join(root, name)
    const stat = statIfPresent(filename)
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      path.relative(filename, fs.realpathSync.native(filename)) !== '')) {
      throw new Error('Unsafe clipboard database path')
    }
  }
}

function prepareRoot(root: string) {
  const base = path.parse(root).root
  const pieces = root.slice(base.length).split(process.platform === 'win32' ? /[\\/]/ : '/')
  if (!path.isAbsolute(root) || pieces.some(piece => !piece || piece === '.' || piece === '..' ||
    /[:\x00-\x1f]/u.test(piece) ||
    (process.platform === 'win32' && /[<>"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(piece))) ||
    (process.platform === 'win32' && !/^[a-z]:[\\/]$/iu.test(base))) {
    throw new Error('Unsafe clipboard directory path')
  }
  let current = base
  for (const piece of pieces) {
    current = path.join(current, piece)
    if (!statIfPresent(current)) fs.mkdirSync(current, { mode: 0o700, recursive: true })
    const stat = fs.lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Unsafe clipboard directory path')
    }
  }
  if (path.relative(current, fs.realpathSync.native(current)) !== '') {
    throw new Error('Unsafe clipboard directory path')
  }
  if (process.platform !== 'win32') fs.chmodSync(current, 0o700)
  checkStoreFiles(current)
  return current
}

export function createClipboardStore(options: { root: string; now: () => number; allowsText: (text: string) => boolean }) {
  const root = prepareRoot(options.root)
  const filename = path.join(root, dbName)
  try {
    fs.closeSync(fs.openSync(filename, 'ax', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  checkStoreFiles(root)
  if (process.platform !== 'win32') fs.chmodSync(filename, 0o600)
  const db = new DatabaseSync(filename)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON; PRAGMA trusted_schema = OFF')
    const { page_size: pageSize } = db.prepare('PRAGMA page_size').get() as { page_size: number }
    db.exec('PRAGMA max_page_count = ' + Math.floor(64 * 1024 * 1024 / pageSize))
    db.exec([
      'CREATE TABLE IF NOT EXISTS owners (tenant TEXT NOT NULL, owner TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tenant, owner)) STRICT;',
      'CREATE TABLE IF NOT EXISTS auto_devices (tenant TEXT NOT NULL, owner TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (tenant, owner, device)) STRICT;',
      'CREATE TABLE IF NOT EXISTS replay_markers (digest TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;',
      'CREATE TABLE IF NOT EXISTS clipboard (tenant TEXT NOT NULL, owner TEXT NOT NULL, entryId TEXT NOT NULL, seq INTEGER NOT NULL,',
      'deviceId TEXT, sourceApp TEXT, text TEXT, bytes INTEGER NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,',
      'PRIMARY KEY (tenant, owner, entryId)) STRICT;',
      'CREATE UNIQUE INDEX IF NOT EXISTS clipboard_cursor ON clipboard (tenant, owner, seq);',
      'CREATE INDEX IF NOT EXISTS clipboard_expiry ON clipboard (expiresAt);',
    ].join('\n'))
  } catch (error) {
    db.close()
    throw error
  }

  const ownerFilter = 'tenant = ? AND owner = ?'
  const entryFilter = ownerFilter + ' AND entryId = ?'
  const ownerSequence = db.prepare('SELECT seq FROM owners WHERE ' + ownerFilter)
  const addOwner = db.prepare('INSERT OR IGNORE INTO owners VALUES (?, ?, 0)')
  const ownerCount = db.prepare('SELECT count(*) AS count FROM owners')
  const nextOwnerSequence = db.prepare('UPDATE owners SET seq = seq + 1 WHERE ' + ownerFilter + ' RETURNING seq')
  const autoDevice = db.prepare('SELECT 1 FROM auto_devices WHERE ' + ownerFilter + ' AND device = ?')
  const autoCount = db.prepare('SELECT count(*) AS count FROM auto_devices')
  const enableAuto = db.prepare('INSERT OR IGNORE INTO auto_devices VALUES (?, ?, ?)')
  const disableAuto = db.prepare('DELETE FROM auto_devices WHERE ' + ownerFilter + ' AND device = ?')
  const disableOwnerAuto = db.prepare('DELETE FROM auto_devices WHERE ' + ownerFilter)
  const find = db.prepare('SELECT seq, entryId, deviceId, sourceApp, text, createdAt FROM clipboard WHERE ' + entryFilter)
  const page = db.prepare('SELECT seq, entryId, deviceId, sourceApp, text, createdAt FROM clipboard WHERE ' +
    ownerFilter + ' AND seq > ? ORDER BY seq LIMIT 13')
  const totalUsage = db.prepare('SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM clipboard')
  const ownerUsage = db.prepare('SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM clipboard WHERE ' + ownerFilter)
  const markerCount = db.prepare('SELECT count(*) AS count FROM replay_markers')
  const findMarker = db.prepare('SELECT 1 FROM replay_markers WHERE digest = ?')
  const insertMarker = db.prepare('INSERT INTO replay_markers VALUES (?)')
  const insert = db.prepare('INSERT INTO clipboard VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const tombstone = db.prepare('UPDATE clipboard SET seq = ?, deviceId = NULL, sourceApp = NULL, text = NULL, ' +
    'bytes = 0, createdAt = ?, expiresAt = ? WHERE ' + entryFilter)
  const purgeExpiredTombstones = db.prepare('DELETE FROM clipboard WHERE expiresAt <= ? AND text IS NULL')
  const expired = db.prepare('SELECT tenant, owner, entryId, expiresAt FROM clipboard WHERE expiresAt <= ? AND text IS NOT NULL')
  const ownerEntries = db.prepare('SELECT entryId FROM clipboard WHERE ' + ownerFilter + ' AND text IS NOT NULL')

  function transaction<T>(fn: () => T): T {
    const stat = fs.lstatSync(root)
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(root, fs.realpathSync.native(root)) !== '') {
      throw new Error('Unsafe clipboard directory path')
    }
    checkStoreFiles(root)
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function ensureOwner(tenant: string, owner: string) {
    if (!ownerSequence.get(tenant, owner)) {
      if (Number(ownerCount.get()?.count) >= 4096) fail(429, 'Clipboard owner capacity reached')
      addOwner.run(tenant, owner)
    }
  }

  function nextSequence(tenant: string, owner: string) {
    return Number(nextOwnerSequence.get(tenant, owner)?.seq)
  }

  function reserveEntry(tenant: string, owner: string, digest: string, bytes: number) {
    const total = totalUsage.get() as { count: number; bytes: number }
    const scoped = ownerUsage.get(tenant, owner) as { count: number; bytes: number }
    if (total.count >= 16384 || total.bytes + bytes > 32 * 1024 * 1024 ||
      scoped.count >= 512 || scoped.bytes + bytes > 4 * 1024 * 1024 ||
      Number(markerCount.get()?.count) >= 131072) {
      fail(429, 'Clipboard capacity reached')
    }
    ensureOwner(tenant, owner)
    insertMarker.run(digest)
  }

  function markDeleted(tenant: string, owner: string, entryId: string, at: number) {
    tombstone.run(nextSequence(tenant, owner), at, at + ttlMs, tenant, owner, entryId)
  }

  function clean(now: number) {
    for (const row of expired.all(now) as { tenant: string; owner: string; entryId: string; expiresAt: number }[]) {
      markDeleted(row.tenant, row.owner, row.entryId, row.expiresAt)
    }
    purgeExpiredTombstones.run(now)
  }

  function pull(tenant: string, owner: string, device: string, cursor: number): Pull {
    const high = Number(ownerSequence.get(tenant, owner)?.seq ?? 0)
    if (cursor > high) fail(409, 'Clipboard cursor is ahead of the store')
    const result: Pull = { cursor, more: false, auto: !!autoDevice.get(tenant, owner, device), entries: [], tombstones: [] }
    let remaining = maxPullBytes - 128
    const rows = page.all(tenant, owner, cursor) as Row[]
    for (const row of rows.slice(0, 12)) {
      const item: Entry | string = row.text === null ? row.entryId : {
        entryId: row.entryId, deviceId: row.deviceId, sourceApp: row.sourceApp, text: row.text, createdAt: row.createdAt,
      }
      remaining -= Buffer.byteLength(JSON.stringify(item)) + 1
      // A single valid 256 KiB item may expand to 1.5 MiB when JSON escapes control characters.
      if (remaining < 0 && (result.entries.length || result.tombstones.length)) break
      if (typeof item === 'string') result.tombstones.push(item)
      else result.entries.push(item)
      result.cursor = row.seq
    }
    result.more = rows.length > result.entries.length + result.tombstones.length
    if (!result.more) result.cursor = high
    return result
  }

  function handle(actor: Actor, body: unknown): Pull | { ok: true } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid clipboard request')
    const request = body as Record<string, unknown>
    const { tenantId: tenant, ownerUserId: owner, deviceId: device } = actor
    return transaction(() => {
      const now = options.now()
      clean(now)
      if (request.action === 'pull') {
        const { cursor } = request
        if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) fail(400, 'Invalid clipboard cursor')
        return pull(tenant, owner, device, cursor)
      }
      if (request.action === 'setAuto') {
        if (typeof request.enabled !== 'boolean') fail(400, 'Invalid clipboard auto setting')
        if (request.enabled) {
          if (!autoDevice.get(tenant, owner, device) && Number(autoCount.get()?.count) >= 4096) {
            fail(429, 'Clipboard device capacity reached')
          }
          enableAuto.run(tenant, owner, device)
        } else {
          disableAuto.run(tenant, owner, device)
        }
        return { ok: true }
      }
      if (request.action !== 'publish' && request.action !== 'delete') fail(400, 'Invalid clipboard action')
      if (typeof request.entryId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(request.entryId)) {
        fail(400, 'Invalid clipboard entry ID')
      }
      const entryId = request.entryId.toLowerCase()
      const digest = createHash('sha256').update(JSON.stringify([tenant, owner, entryId])).digest('hex')
      const existing = find.get(tenant, owner, entryId) as Row | undefined
      const replay = !existing && !!findMarker.get(digest)
      if (request.action === 'delete') {
        if (replay || existing?.text === null) return { ok: true }
        if (existing) markDeleted(tenant, owner, entryId, now)
        else {
          reserveEntry(tenant, owner, digest, 0)
          insert.run(tenant, owner, entryId, nextSequence(tenant, owner), null, null, null, 0, now, now + ttlMs)
        }
        return { ok: true }
      }

      const { sourceApp, text, mode } = request
      if (typeof sourceApp !== 'string' || !sourceApp.trim() || Buffer.byteLength(sourceApp) > 128 ||
        /[\x00-\x1f\x7f]/u.test(sourceApp) || typeof text !== 'string' || !text.length ||
        Buffer.byteLength(text) > maxTextBytes || text.includes('\0') || (mode !== 'manual' && mode !== 'auto')) {
        fail(400, 'Invalid clipboard entry')
      }
      if (replay || existing?.text === null) return { ok: true }
      if (mode === 'auto' && !autoDevice.get(tenant, owner, device)) fail(403, 'Clipboard auto sync is disabled')
      if (blockedClipboardContent(sourceApp,text) || !options.allowsText(text)) {
        fail(403, 'Clipboard content is blocked')
      }
      if (existing) {
        if (existing.deviceId !== device || existing.sourceApp !== sourceApp || existing.text !== text) {
          fail(409, 'Clipboard entry ID is already in use')
        }
        return { ok: true }
      }
      const bytes = Buffer.byteLength(text) + Buffer.byteLength(sourceApp)
      reserveEntry(tenant, owner, digest, bytes)
      insert.run(tenant, owner, entryId, nextSequence(tenant, owner), device, sourceApp, text, bytes, now, now + ttlMs)
      return { ok: true }
    })
  }

  return {
    handle,
    sweep: () => transaction(() => clean(options.now())),
    revoke: (actor: Actor) => transaction(() => { disableAuto.run(actor.tenantId, actor.ownerUserId, actor.deviceId) }),
    clearOwner: ({ tenantId, ownerUserId }: Owner) => transaction(() => {
      const now = options.now()
      for (const row of ownerEntries.all(tenantId, ownerUserId)) {
        markDeleted(tenantId, ownerUserId, String(row.entryId), now)
      }
      disableOwnerAuto.run(tenantId, ownerUserId)
    }),
    close: () => db.close(),
  }
}
