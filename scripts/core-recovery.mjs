import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { freezePlatformState, verifyPlatformState } from './lib/platform-recovery.mjs'

const configFile = 'config/agent-config.sqlite'
const stateFile = 'data/jarvis-unified.sqlite'
const platformFile = 'data/shiloh-platform.sqlite'
const keyFile = 'data/.shiloh-model-key'
const redisFile = 'redis-quarantine/dump.rdb'
const manifestFile = 'manifest.json'
const recoveryFiles = new Set(['.shiloh-model-key'])
const stateFiles = new Set([
  'shiloh-platform.sqlite',
  'jarvis-unified.sqlite', 'jarvis-settings.json', 'butler-goals.json', 'butler-briefing-state.json',
  'butler-reflections.json', 'kernel-turn-traces.json', 'console/users.json',
])
const stateDirectories = new Set(['emoji', 'games', 'music-credentials', 'operations', 'token_usage', 'qq-accounts'])
const gameDeadline = /^data\/games\/[a-f0-9]{64}\/turtle-soup\/deadline-origins\.json$/u
const unsafeName = /[<>:"/\\|?*\x00-\x1f\x7f]/u
const digestPattern = /^[a-f0-9]{64}$/u
const systemNames = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu

class RecoveryError extends Error {}
function requireCondition(condition, message) {
  if (!condition) throw new RecoveryError(message)
}
function present(file) {
  try { return fs.lstatSync(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
function assertPath(file, kind, resolve = true) {
  const stat = fs.lstatSync(file)
  requireCondition(!stat.isSymbolicLink() && (kind === 'dir' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1),
    'Unsafe path: expected directory or single-link regular file')
  if (resolve) {
    const resolved = fs.realpathSync.native(file)
    requireCondition(path.relative(resolved, file) === '', 'Unsafe path: linked path component')
  }
  return stat
}
function assertTreeRoot(dir) {
  const { root } = path.parse(dir)
  const parts = path.relative(root, dir).split(path.sep).filter(Boolean)
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    assertPath(current, 'dir', false)
  }
  assertPath(dir, 'dir')
}
function safePart(part) {
  return part.length > 0 && !/[. ]$/u.test(part) && !unsafeName.test(part) && !systemNames.test(part)
}
function temporary(part) {
  return /(?:[.-](?:tmp|temp|part|lock|wal|shm|journal)|~)$/iu.test(part) ||
    /^\..+\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(part)
}
function category(name) {
  if (name === configFile) return 'core-config'
  if (name === redisFile) return 'external-persistent-state'
  if (!name.startsWith('data/')) return undefined
  const relative = name.slice(5)
  const parts = relative.split('/')
  if (parts.some(part => !safePart(part) || temporary(part))) return undefined
  if (recoveryFiles.has(relative)) return 'recovery-material'
  if (stateFiles.has(relative) || parts.length > 1 && (stateDirectories.has(parts[0]) ||
      /^\.agent-bilibili-auth-[a-f0-9]{32}$/u.test(parts[0]))) return 'core-state'
}
function isDirectoryCandidate(relative) {
  const parts = relative.split('/')
  if (parts.some(part => !safePart(part) || temporary(part))) return false
  return parts[0] === 'console' && parts.length === 1 || stateDirectories.has(parts[0]) ||
    /^\.agent-bilibili-auth-[a-f0-9]{32}$/u.test(parts[0])
}
function safeFile(file) {
  const before = assertPath(file, 'file')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const current = fs.fstatSync(fd)
    requireCondition(current.isFile() && current.nlink === 1 && current.dev === before.dev && current.ino === before.ino,
      'Unsafe path: file changed during open')
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}
function describe(file, target) {
  fs.mkdirSync(path.dirname(target), { mode: 0o700, recursive: true })
  const input = safeFile(file)
  try {
    const output = fs.openSync(target, 'wx', 0o600)
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(128 * 1024)
      let size = 0
      for (let length; (length = fs.readSync(input, buffer)) > 0;) {
        const chunk = buffer.subarray(0, length)
        hash.update(chunk)
        size += length
        for (let written = 0; written < length;) written += fs.writeSync(output, chunk, written, length - written)
      }
      fs.fsyncSync(output)
      return { bytes: size, sha256: hash.digest('hex') }
    } finally { fs.closeSync(output) }
  } finally { fs.closeSync(input) }
}
function fileInfo(file) {
  const fd = safeFile(file)
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(128 * 1024)
    let bytes = 0
    for (let length; (length = fs.readSync(fd, buffer)) > 0;) {
      hash.update(buffer.subarray(0, length))
      bytes += length
    }
    return { bytes, sha256: hash.digest('hex') }
  } finally { fs.closeSync(fd) }
}
function withoutSidecars(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    requireCondition(!present(file + suffix), 'SQLite sidecar found. Stop writers and cleanly close SQLite before retrying.')
  }
}
function sqlite(file, work, readOnly = true) {
  withoutSidecars(file)
  assertPath(file, 'file')
  const db = new DatabaseSync(readOnly ? pathToFileURL(file).href + '?immutable=1' : file, { readOnly })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    return work(db)
  } finally { db.close() }
}
function integrity(db) {
  const rows = db.prepare('PRAGMA integrity_check').all()
  requireCondition(rows.length === 1 && rows[0].integrity_check === 'ok', 'SQLite integrity check failed')
  requireCondition(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'SQLite foreign key check failed')
}
function readConfig(db) {
  requireCondition(db.prepare('PRAGMA application_id').get().application_id === 1397246275 &&
    db.prepare('PRAGMA user_version').get().user_version === 1 &&
    db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete', 'Unsupported Core configuration database')
  const row = db.prepare('SELECT * FROM configuration WHERE id = 1').get()
  requireCondition(row && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(row.generation) &&
    digestPattern.test(row.host_version) && digestPattern.test(row.bindings_version) &&
    (row.personas === null ? row.personas_version === 'absent' : digestPattern.test(row.personas_version)),
  'Invalid configuration generation')
  const parse = source => {
    requireCondition(typeof source === 'string' && Buffer.byteLength(source) <= 2 * 1024 * 1024, 'Invalid configuration source')
    const value = JSON.parse(source)
    requireCondition(value && typeof value === 'object' && !Array.isArray(value), 'Invalid configuration source')
    return value
  }
  const host = parse(row.host)
  parse(row.bindings)
  if (row.personas !== null) parse(row.personas)
  requireCondition(host.version === 1 && typeof host.instance === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(host.instance), 'Invalid Core instance')
  return { row, host }
}
function hasModelKey(value) {
  if (!value || typeof value !== 'object') return false
  return Object.hasOwn(value, 'apiKeySealed') || Object.values(value).some(hasModelKey)
}

const freezeStatements = {
  qq_pending_challenges: 'DELETE FROM qq_pending_challenges WHERE ? >= 0',
  notification_attempts: "UPDATE notification_attempts SET state='unknown',updated_at=? WHERE state<>'sent'",
  channel_action_nonces: "DELETE FROM channel_action_nonces WHERE expires_at <= ?",
  notification_preferences: "UPDATE notification_preferences SET alerts=0,morning=0,revision=revision+1 WHERE ? >= 0",
  notification_deliveries: "DELETE FROM notification_deliveries WHERE ? >= 0",
  experience_promotions: "DELETE FROM experience_promotions WHERE ? >= 0",
  experience_drafts: "DELETE FROM experience_drafts WHERE created_at > ?",
  experience_entries: "UPDATE experience_entries SET last_used_at=MIN(last_used_at,?)",
  experience_feedback: "DELETE FROM experience_feedback WHERE created_at > ?",
  experience_occurrences: "DELETE FROM experience_occurrences WHERE occurred_at > ?",
  experience_encounters: "DELETE FROM experience_encounters WHERE occurred_at > ?",
  idle_quota_rules: "DELETE FROM idle_quota_rules WHERE ? >= 0",
  idle_quota_claims: "DELETE FROM idle_quota_claims WHERE created_at > ?",
  account_pool_entries: "UPDATE account_pool_entries SET enabled=0 WHERE ? >= 0",
  account_pool_settings: "DELETE FROM account_pool_settings WHERE ? >= 0",
  workspace_sessions: "UPDATE workspace_sessions SET focus_device_id=NULL,revision=revision+1 WHERE ? >= 0",
  workspace_roles: "UPDATE workspace_roles SET created_at=MIN(created_at,?)",
  direct_devices: "DELETE FROM direct_devices WHERE ? >= 0",
  direct_transfers: "DELETE FROM direct_transfers WHERE ? >= 0",
  ssh_nodes: "UPDATE ssh_nodes SET state='retired',name='',invitation_id=NULL WHERE ? >= 0",
  ssh_operations: "UPDATE ssh_operations SET path=NULL WHERE ? >= 0",
  repair_grants: "UPDATE repair_grants SET closed='restore' WHERE closed IS NULL AND ? >= 0",
  cli_config_sync_reports: 'DELETE FROM cli_config_sync_reports WHERE ? >= 0',
  gate_observations: 'DELETE FROM gate_observations WHERE ? >= 0',
  automation_rules: 'DELETE FROM automation_rules WHERE ? >= 0',
  review_authority: 'UPDATE review_authority SET generation=generation+1 WHERE ? >= 0',
  quota_executions: "UPDATE quota_executions SET state='unknown' WHERE state='reserved' AND ? >= 0",
  device_profile_reports: 'DELETE FROM device_profile_reports WHERE ? >= 0',
  cli_capabilities: 'DELETE FROM cli_capabilities WHERE ? >= 0',
  external_session_consent: 'UPDATE external_session_consent SET generation=generation+1,content=0,model=0,expires_at=0 WHERE ? >= 0',
  external_session_windows: 'UPDATE external_session_windows SET messages=NULL WHERE messages IS NOT NULL AND ? >= 0',
  subscription_cli_execution: "UPDATE subscription_cli_execution SET status='unknown',reason='interrupted_by_restore',updated_at=? WHERE status='running'",
  device_invitations: 'UPDATE device_invitations SET secret_hash=NULL, expires_at=MIN(expires_at, ?)',
  enrolled_devices: "UPDATE enrolled_devices SET status='revoked', token_hash=NULL, verification_code=NULL, decided_at=? WHERE status IN ('approved','pending')",
  execution_leases: 'UPDATE execution_leases SET revoked_at = ? WHERE revoked_at IS NULL',
  executions: "UPDATE executions SET status = 'unknown', finished_at = ? WHERE status IN ('queued','running')",
  execution_approvals: "UPDATE execution_approvals SET status = 'cancelled', decided_at = ? WHERE status = 'pending'",
  execution_artifacts: "DELETE FROM execution_artifacts WHERE backup_policy <> 'include' OR revoked_at IS NOT NULL OR expires_at <= ?",
  event_deliveries: "UPDATE event_deliveries SET result = 'unknown' WHERE result = 'pending' AND ? IS NOT NULL",
  platform_host: 'UPDATE platform_host SET lease_id = NULL, lease_until = 0 WHERE ? IS NOT NULL',
  device_task_leases: 'UPDATE device_task_leases SET revoked_at = ? WHERE revoked_at IS NULL',
  device_registry: 'UPDATE device_registry SET revoked_at = ?, updated_at = MAX(updated_at, ?) WHERE revoked_at IS NULL',
  device_env_snapshots: 'DELETE FROM device_env_snapshots WHERE ? IS NOT NULL',
  unified_commitments: "UPDATE unified_commitments SET status = 'unknown', lease_owner = NULL, lease_until = NULL, failure_reason = 'offline_restore_unconfirmed', version = version + 1, updated_at = MAX(updated_at, ?) WHERE status IN ('pending', 'awaiting_approval', 'claimed', 'executing')",
  cross_device_tasks: "UPDATE cross_device_tasks SET status = 'unknown', result_summary = 'offline_restore_unconfirmed', updated_at = MAX(updated_at, ?) WHERE status IN ('queued', 'running', 'awaiting_approval')",
  device_ota_updates: "UPDATE device_ota_updates SET status = 'unknown', detail = 'offline_restore_unconfirmed', updated_at = MAX(updated_at, ?) WHERE status IN ('queued', 'downloading', 'verifying', 'applying', 'restarting')",
  qq_message_processing: "UPDATE qq_message_processing SET state = 'unknown', updated_at = MAX(updated_at, ?) WHERE state = 'processing'",
  owner_turn_requests: "UPDATE owner_turn_requests SET state = 'unknown', updated_at = MAX(updated_at, ?) WHERE state IN ('processing', 'retryable')",
}
const introduced = {
  qq_pending_challenges: 29, notification_attempts: 30,
  channel_action_nonces: 26,
  notification_preferences: 25, notification_deliveries: 25,
  experience_promotions: 24, experience_drafts: 24, experience_entries: 24, experience_feedback: 24, experience_occurrences: 24, experience_encounters: 24,
  idle_quota_rules: 23, idle_quota_claims: 23,
  account_pool_entries: 22, account_pool_settings: 22,
  workspace_sessions: 21, workspace_roles: 21,
  direct_devices: 20, direct_transfers: 20,
  ssh_nodes: 19, ssh_operations: 19,
  repair_grants: 18, cli_config_sync_reports: 18, gate_observations: 18, automation_rules: 18, review_authority: 17,
  quota_executions: 15, device_profile_reports: 15, cli_capabilities: 15,
  external_session_consent: 14, external_session_windows: 14, subscription_cli_execution: 14,
  device_invitations: 13, enrolled_devices: 13,
  execution_leases: 11, executions: 11, execution_approvals: 11, execution_artifacts: 11, event_deliveries: 11,
  platform_host: 10,
  unified_commitments: 1, cross_device_tasks: 2, device_ota_updates: 2, device_registry: 2,
  qq_message_processing: 4, owner_turn_requests: 5, device_task_leases: 8, device_env_snapshots: 8,
}
// The bootstrap database is independent of the frozen unified history. Schema 27+
// is verified against its own explicit ledger, including every installed physical table.
const lastUnifiedVersion = 30
function stateVersion(db) {
  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all()
  requireCondition(versions.length >= 1 && versions.length <= lastUnifiedVersion &&
    versions.every((row, index) => row.version === index + 1), 'Unsupported unified SQLite migration state')
  for (const [table, version] of Object.entries(introduced)) {
    if (versions.length >= version) db.prepare(freezeStatements[table])
  }
  if (versions.length >= 29) db.prepare('SELECT binding_key, group_id, occurred_at, event_json FROM qq_governance_audit')
  if (versions.length >= 30) {
    db.prepare('SELECT occurrence_at FROM unified_commitments')
    db.prepare('SELECT key_hash FROM commitment_retired_keys')
  }
  return versions.length
}
function recoverState(db) {
  const version = stateVersion(db)
  const at = Date.now()
  const result = {}
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const [table, sql] of Object.entries(freezeStatements)) {
      if (version < introduced[table]) continue
      const times = table === 'device_registry' ? [at, at] : [at]
      result[table] = db.prepare(sql).run(...times).changes
    }
    integrity(db)
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
function captureDatabase(file, target) {
  withoutSidecars(file)
  const entry = describe(file, target)
  withoutSidecars(file)
  return entry
}
function inspectPayload(root, entries) {
  const config = sqlite(path.join(root, configFile), db => {
    integrity(db)
    return readConfig(db)
  })
  const key = entries.find(entry => entry.path === keyFile)
  requireCondition((!key || key.bytes === 32) && (!hasModelKey(config.host) || key), 'Missing or invalid model credential key')
  if (entries.some(entry => entry.path === stateFile)) {
    sqlite(path.join(root, stateFile), db => {
      integrity(db)
      stateVersion(db)
    })
  }
  if (entries.some(entry => entry.path === platformFile)) {
    sqlite(path.join(root, platformFile), db => {
      integrity(db)
      requireCondition(verifyPlatformState(db) >= 27, 'Invalid platform database')
    })
  }
  return config
}
function writeJson(file, value) {
  const fd = fs.openSync(file, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}
function walk(dir, visit, descend = () => true, relative = '') {
  assertPath(dir, 'dir')
  for (const item of fs.readdirSync(dir)) {
    const name = relative ? relative + '/' + item : item
    const file = path.join(dir, item)
    if (descend(name)) {
      const stat = fs.lstatSync(file)
      if (stat.isDirectory()) {
        walk(file, visit, descend, name)
        continue
      }
    }
    visit(file, name)
  }
}
function syncDirectory(dir) {
  if (process.platform === 'win32') return
  const fd = fs.openSync(dir, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
function syncTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) syncTree(path.join(dir, entry.name))
  }
  syncDirectory(dir)
}
function matched(entry, actual) {
  requireCondition(entry.bytes === actual.bytes && entry.sha256 === actual.sha256, 'Snapshot size or digest mismatch')
}
function checkRedis(file, checker) {
  requireCondition(checker, 'An explicit --redis-check-rdb executable is required for Redis RDB validation')
  const fd = safeFile(file)
  try {
    const stat = fs.fstatSync(fd)
    const header = Buffer.alloc(9)
    const checksum = Buffer.alloc(8)
    requireCondition(stat.size >= 18 && fs.readSync(fd, header, 0, header.length, 0) === 9 &&
      /^REDIS[0-9]{4}$/u.test(header.toString('ascii')) &&
      fs.readSync(fd, checksum, 0, checksum.length, stat.size - 8) === 8 && checksum.some(byte => byte !== 0),
    'Invalid Redis RDB header or missing checksum')
  } finally { fs.closeSync(fd) }
  const result = spawnSync(checker, [file], { timeout: 120_000, windowsHide: true, stdio: 'ignore' })
  requireCondition(result.status === 0, 'Redis RDB integrity check failed')
}
function verify(root, checker) {
  assertTreeRoot(root)
  const proof = path.join(root, manifestFile)
  requireCondition(assertPath(proof, 'file').size <= 16 * 1024 * 1024, 'Oversized snapshot manifest')
  const fd = safeFile(proof)
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(fd, 'utf8')) } finally { fs.closeSync(fd) }
  requireCondition(manifest?.version === 1 && ['included', 'external', 'absent'].includes(manifest.redis) &&
    Array.isArray(manifest.files) && Number.isFinite(Date.parse(manifest.createdAt)), 'Invalid snapshot manifest')
  const entries = new Map()
  const names = new Set()
  for (const entry of manifest.files) {
    const type = typeof entry?.path === 'string' && category(entry.path)
    requireCondition(type && entry.category === type && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 &&
      digestPattern.test(entry.sha256) && !names.has(entry.path.toLowerCase()), 'Invalid or duplicate snapshot entry')
    names.add(entry.path.toLowerCase())
    entries.set(entry.path, entry)
  }
  requireCondition(entries.has(configFile) && manifest.unifiedState === (entries.has(stateFile) ? 'included' : 'absent'),
    'Missing configuration or inconsistent state inventory')
  requireCondition((manifest.redis === 'included') === entries.has(redisFile), 'Inconsistent Redis inventory')
  const seen = new Set()
  walk(root, (file, name) => {
    if (name === manifestFile) return
    const entry = entries.get(name)
    requireCondition(entry, 'Unexpected snapshot path')
    matched(entry, fileInfo(file))
    seen.add(name)
  }, name => ['config', 'data', 'redis-quarantine'].includes(name) || name.startsWith('data/') && isDirectoryCandidate(name.slice(5)))
  requireCondition(seen.size === entries.size, 'Missing snapshot file')
  inspectPayload(root, manifest.files)
  if (manifest.redis === 'included') checkRedis(path.join(root, redisFile), checker)
  return manifest
}
function publish(target, work) {
  const parent = path.dirname(target)
  assertTreeRoot(parent)
  requireCondition(!present(target), 'Target must not exist')
  const stage = fs.mkdtempSync(path.join(parent, '.core-recovery-'))
  try {
    const result = work(stage)
    syncTree(stage)
    requireCondition(!present(target), 'Target must not exist')
    fs.renameSync(stage, target)
    syncDirectory(parent)
    return result
  } finally { if (present(stage)) fs.rmSync(stage, { recursive: true, force: true }) }
}
function overlaps(a, b) {
  const sub = (from, to) => {
    const relative = path.relative(from, to)
    return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
  }
  return sub(a, b) || sub(b, a)
}
function backup(source, target, redis, rdb, checker) {
  assertTreeRoot(path.dirname(source))
  const { host, row } = sqlite(source, readConfig)
  const data = path.resolve(path.dirname(source), typeof host.dataDir === 'string' && host.dataDir || 'data/' + host.instance)
  requireCondition(!overlaps(data, target) && !overlaps(source, target), 'Target overlaps source')
  if (rdb) {
    assertTreeRoot(path.dirname(rdb))
    requireCondition(!overlaps(rdb, target), 'Target overlaps Redis source')
  }
  if (present(data)) assertTreeRoot(data)
  const result = publish(target, stage => {
    const files = []
    const captured = []
    const record = (from, name, isDatabase = false) => {
      const copy = isDatabase ? captureDatabase : describe
      const entry = copy(from, path.join(stage, name))
      files.push({ path: name, category: category(name), ...entry })
      captured.push({ from, entry, isDatabase })
    }
    record(source, configFile, true)
    const capturedConfig = sqlite(path.join(stage, configFile), readConfig)
    requireCondition(capturedConfig.row.host === row.host && capturedConfig.row.generation === row.generation,
      'Source configuration changed during backup')
    if (rdb) record(rdb, redisFile)
    if (present(data)) {
      withoutSidecars(path.join(data, 'jarvis-unified.sqlite'))
      withoutSidecars(path.join(data, 'shiloh-platform.sqlite'))
      walk(data, (file, relative) => {
        const name = 'data/' + relative
        if (category(name)) record(file, name, name === stateFile || name === platformFile)
        else if (isDirectoryCandidate(relative)) assertPath(file, 'dir')
      }, isDirectoryCandidate)
    }
    const unified = files.find(entry => entry.path === stateFile)
    if (unified) {
      const file = path.join(stage, stateFile)
      sqlite(file, db => {
        const version = stateVersion(db)
        if (version < 11) return
        // Filter the staged database only. Preserve the original digest for the final consistency check.
        db.exec('PRAGMA secure_delete = ON')
        if (version >= 20) {
          db.prepare(freezeStatements.direct_devices).run(Date.now())
          db.prepare(freezeStatements.direct_transfers).run(Date.now())
        }
        db.prepare(freezeStatements.execution_artifacts).run(Date.now())
        db.exec('VACUUM')
        integrity(db)
      }, false)
      withoutSidecars(file)
      Object.assign(unified, fileInfo(file))
    }
    files.sort((first, second) => first.path.localeCompare(second.path, 'en'))
    const manifest = {
      version: 1, createdAt: new Date().toISOString(), redis,
      unifiedState: files.some(entry => entry.path === stateFile) ? 'included' : 'absent', files,
    }
    writeJson(path.join(stage, manifestFile), manifest)
    verify(stage, checker)
    for (const { from, entry, isDatabase } of captured) {
      if (isDatabase) withoutSidecars(from)
      matched(entry, fileInfo(from))
    }
    return manifest
  })
  return { files: result.files.length, redis: result.redis, unifiedState: result.unifiedState }
}
function restore(snapshot, target, checker) {
  requireCondition(!overlaps(snapshot, target), 'Target overlaps snapshot')
  const manifest = verify(snapshot, checker)
  return publish(target, stage => {
    let quarantinedGameDeadlines = 0
    for (const entry of manifest.files) {
      // A persisted deadline origin reopens background send authority on game startup.
      const quarantine = gameDeadline.test(entry.path)
      const destination = path.join(stage, quarantine ? 'game-quarantine/' + entry.path.slice('data/games/'.length) : entry.path)
      matched(entry, describe(path.join(snapshot, entry.path), destination))
      if (quarantine) quarantinedGameDeadlines += 1
    }
    fs.mkdirSync(path.join(stage, 'data'), { mode: 0o700, recursive: true })
    const state = path.join(stage, stateFile)
    const frozen = present(state) ? sqlite(state, recoverState, false) : {}
    const platform = path.join(stage, platformFile)
    if (present(platform)) frozen.platform = sqlite(platform, db => freezePlatformState(db), false)
    sqlite(path.join(stage, configFile), db => {
      const { host, row } = readConfig(db)
      const generation = randomUUID()
      const next = JSON.stringify({ ...host, dataDir: '../data' })
      const version = createHash('sha256').update(JSON.stringify([row.host_version, 'host', next])).digest('hex')
      db.prepare('UPDATE configuration SET host = ?, host_version = ?, generation = ? WHERE id = 1').run(next, version, generation)
      integrity(db)
    }, false)
    const report = {
      version: 1, config: configFile, data: 'data', snapshotCreatedAt: manifest.createdAt, redis: manifest.redis,
      frozen, quarantinedGameDeadlines,
    }
    writeJson(path.join(stage, 'recovery-report.json'), report)
    return report
  })
}

const commands = {
  backup: { required: ['config', 'snapshot', 'redis', 'offline'], optional: ['redis-rdb', 'redis-check-rdb'] },
  verify: { required: ['snapshot'], optional: ['redis-check-rdb'] },
  restore: { required: ['snapshot', 'root'], optional: ['redis-check-rdb'] },
}
try {
  const [command, ...args] = process.argv.slice(2)
  requireCondition(Object.hasOwn(commands, command), 'Use backup, verify or restore. See docs/delivery/RECOVERY.md.')
  const { required, optional } = commands[command]
  const names = [...required, ...optional]
  const { values } = parseArgs({ args, options: Object.fromEntries(names.map(name => [name, {
    type: name === 'offline' ? 'boolean' : 'string', multiple: true,
  }])) })
  requireCondition(required.every(name => values[name]?.length === 1 && values[name][0]) &&
    optional.every(name => !values[name] || values[name].length === 1 && values[name][0]),
    'Provide each required option once. See docs/delivery/RECOVERY.md.')
  const option = name => values[name]?.[0]
  const snapshot = path.resolve(option('snapshot'))
  const checker = option('redis-check-rdb')
  let result
  if (command === 'backup') {
    const redis = option('redis')
    requireCondition(['included', 'external', 'absent'].includes(redis), '--redis requires included, external or absent')
    requireCondition((redis === 'included') === Boolean(option('redis-rdb')), '--redis-rdb is required only with --redis included')
    const rdb = option('redis-rdb') && path.resolve(option('redis-rdb'))
    result = backup(path.resolve(option('config')), snapshot, redis, rdb, checker)
  } else if (command === 'restore') {
    result = restore(snapshot, path.resolve(option('root')), checker)
  } else {
    const manifest = verify(snapshot, checker)
    result = { files: manifest.files.length, redis: manifest.redis, unifiedState: manifest.unifiedState }
  }
  console.log(JSON.stringify({ ok: true, ...result }))
} catch (error) {
  // SQLite, JSON and filesystem exceptions may include paths or configuration bytes.
  const message = error instanceof RecoveryError ? error.message : 'Invalid or unavailable recovery input'
  console.error(JSON.stringify({ ok: false, error: message }))
  process.exitCode = 1
}
