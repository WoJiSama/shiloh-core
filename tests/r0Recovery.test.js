import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../scripts/core-recovery.mjs', import.meta.url))
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'
const { UNIFIED_SQLITE_MIGRATIONS: migrations } = await load('modules/storage/infrastructure/sqliteMigrations.js')
const { createExecutionStore } = await load('modules/storage/infrastructure/sqliteExecutionStore.js')
const { createSqliteArtifactService } = await load('modules/storage/infrastructure/sqliteArtifactService.js')
function run(...args) {
  const result = spawnSync(process.execPath, ['--no-warnings', cli, ...args], { encoding: 'utf8' })
  assert.ifError(result.error)
  return { code: result.status, output: JSON.parse(result.stdout || result.stderr) }
}
function createFixture(t, version) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'core-recovery-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const config = path.join(root, 'agent-config.sqlite')
  const data = path.join(root, 'private-data')
  const snapshot = path.join(root, 'snapshot')
  const restored = path.join(root, 'restored')
  const state = path.join(data, 'jarvis-unified.sqlite')
  const db = new DatabaseSync(config)
  db.exec(`PRAGMA application_id = 1397246275; PRAGMA user_version = 1;
    CREATE TABLE configuration(id INTEGER PRIMARY KEY, generation TEXT, host TEXT, personas TEXT, bindings TEXT,
      host_version TEXT, personas_version TEXT, bindings_version TEXT) STRICT`)
  db.prepare('INSERT INTO configuration VALUES (1, ?, ?, NULL, ?, ?, ?, ?)').run(randomUUID(),
    JSON.stringify({ version: 1, instance: 'recovery', dataDir: data, model: { apiKeySealed: 'fixture' } }), '{}', 'a'.repeat(64), 'absent', 'b'.repeat(64))
  db.close()
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, '.shiloh-model-key'), Buffer.alloc(32, 3))
  fs.writeFileSync(path.join(data, 'jarvis-settings.json'), '{}')
  fs.mkdirSync(path.join(data, '.agent-media-relay-artifacts'))
  fs.writeFileSync(path.join(data, '.agent-media-relay-artifacts', 'upload.mp4'), 'temporary')
  for (const relative of ['objects/temporary.body','objects/temporary.meta','objects/test.thumbnail','objects/test.cache','objects/test.part','clipboard/clipboard.sqlite']) {
    const target=path.join(data,'ephemeral-v2',relative)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.writeFileSync(target,'must-not-enter-core-backup')
  }
  const game = path.join(data, 'games', 'a'.repeat(64), 'turtle-soup')
  fs.mkdirSync(game, { recursive: true })
  fs.writeFileSync(path.join(game, 'deadline-origins.json'), '{}')
  if (version) {
    const db = new DatabaseSync(state)
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)')
    for (const { version: id, name, sql } of migrations.slice(0, version)) {
      db.exec(sql)
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, 0)').run(Number(id), name)
    }
    db.exec(`
      INSERT INTO unified_commitments(id,agent_id,trust_domain,target_scope_key,target_scope_kind,target_scope_id,created_by,kind,risk_tier,title,
        payload_json,idempotency_key,schedule_at,status,lease_owner,lease_until,failure_reason,created_at,updated_at)
      VALUES ('active','agent','owner','scope','owner','owner','owner','reminder','L0_READ','active','{}','one',9,'executing','old',9,NULL,0,0),
        ('queued','agent','owner','scope','owner','owner','owner','reminder','L0_READ','queued','{}','two',9,'pending',NULL,NULL,NULL,0,0),
        ('previous','agent','owner','scope','owner','owner','owner','reminder','L0_READ','unknown','{}','three',9,'unknown',NULL,NULL,'original',0,0),
        ('completed','agent','owner','scope','owner','owner','owner','reminder','L0_READ','completed','{}','four',9,'completed',NULL,NULL,NULL,0,0);
    `)
    if (version >= 29) db.exec("INSERT INTO qq_pending_challenges VALUES ('binding','group','user','id',9999999999999,'{}')")
    if (version >= 30) db.exec("INSERT INTO notification_attempts VALUES ('tenant','owner','day','node','failed',1,1000,0)")
    if (version >= 2) db.exec(`
      INSERT INTO device_registry VALUES ('a','a','windows','owner','hash','1',0,0,0,NULL);
      INSERT INTO cross_device_tasks VALUES ('task','owner','a','a','title','instruction','running',NULL,0,0);
      INSERT INTO device_ota_updates VALUES ('update','a','owner','1','2','release','restarting',NULL,0,0);
    `)
    if (version >= 4) db.exec("INSERT INTO qq_message_processing VALUES ('qq','processing',NULL,0)")
    if (version >= 5) db.exec("INSERT INTO owner_turn_requests VALUES ('turn','digest','retryable',NULL,NULL,NULL,0)")
    if (version >= 11) {
      const run = { tenantId: 'tenant', ownerUserId: 'owner', principalId: 'principal', agentId: 'agent', taskId: 't',
        executionId: 'e', deviceId: 'd', workspaceId: 'ws', correlationId: 'trace', approvalId: 'a' }
      const store = createExecutionStore(db)
      const now = Date.now()
      store.createTask({ ...run, subject: 'op', policyVersion: 'p', now, deadlineMs: now + 120000, budgetUnits: 3, maxAttempts: 1 })
      store.requestApproval({ ...run, expectedAttempt: 1, now })
      store.approveAndDispatch({ ...run, leaseExpiresAt: now + 60000, now })
      store.startExecution({ ...run, now, leaseGeneration: 1 })
      const artifacts = createSqliteArtifactService(db, { authorize: () => true, allowsText: () => true, now: () => now })
      for (const backupPolicy of ['exclude', 'include']) {
        artifacts.put({ ...run, source: 'device', scopeKey: 'owner:agent:owner:root:owner', artifactId: backupPolicy,
          text: 'artifact-content-' + backupPolicy, expiresAt: now + 60000, backupPolicy })
      }
      db.prepare("INSERT INTO event_deliveries VALUES (?, 'pending', 0, NULL, 'pending')").run('b'.repeat(64))
    }
    if (version >= 20) db.exec(`
      INSERT INTO direct_devices VALUES ('tenant','owner','node','pin','[]',1);
      INSERT INTO direct_transfers VALUES ('tenant','owner','t','a','b','file',12,'sha','digest','pin','pin2','issued',0,1,NULL,NULL);
    `)
    if (version >= 19) {
      fs.mkdirSync(path.join(data,'ssh-private-v1'))
      fs.writeFileSync(path.join(data,'ssh-private-v1','test.sealed'),'excluded-ciphertext')
      db.exec("INSERT INTO ssh_nodes VALUES ('ssh1','tenant','owner','agent','principal','dev','pin','binding',NULL,'active',1)")
    }
    if (version >= 13) db.exec(`
      INSERT INTO device_invitations VALUES ('i','tenant','owner',NULL,'Desktop',0,0,9999999999999,1),
        ('unused','tenant','owner','secret','Desktop',0,0,9999999999999,NULL);
      INSERT INTO enrolled_devices VALUES ('new','tenant','owner','i','token','windows','Laptop',NULL,'approved',1,2);
    `)
    if (version >= 10) db.exec("INSERT INTO platform_host VALUES (1,'tenant','owner','agent',1,'active',9999)")
    if (version >= 8) db.exec(`
      INSERT INTO device_task_leases(id, scope_key, owner_user_id, task_id, device_id, working_dir, allowed_tool_kinds_json, constraints_json,
        approval_id, created_at, expires_at, revoked_at) VALUES ('lease','scope','owner','task','a','dir','[]','[]','approval',0,9,NULL);
      INSERT INTO device_env_snapshots VALUES ('a','owner','agent','query','[]',0);
    `)
    db.close()
  }
  return { root, config, data, snapshot, restored, state }
}
function backup(fixture, ...extra) {
  return run('backup', '--offline', '--config', fixture.config, '--snapshot', fixture.snapshot, '--redis', 'absent', ...extra)
}
test('recovers a clean directory from real Core configuration and WAL-mode state at each supported recovery generation', t => {
  for (const version of [1, 9, 10, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]) {
    const fixture = createFixture(t, version)
    const { snapshot, restored, state } = fixture
    assert.equal(backup(fixture).code, 0)
    assert.equal(run('verify', '--snapshot', snapshot).code, 0)
    assert.equal(run('restore', '--snapshot', snapshot, '--root', restored).code, 0)
    assert.equal(run('restore', '--snapshot', snapshot, '--root', restored).code, 1)
    assert.equal(fs.existsSync(path.join(restored, 'data', '.agent-media-relay-artifacts')), false)
    for (const dir of [snapshot,restored]) assert.equal(fs.existsSync(path.join(dir,'data','ephemeral-v2')),false)
    const deadline = path.join('a'.repeat(64), 'turtle-soup', 'deadline-origins.json')
    assert.equal(fs.existsSync(path.join(restored, 'data', 'games', deadline)), false)
    assert.equal(fs.existsSync(path.join(restored, 'game-quarantine', deadline)), true)
    assert.deepEqual(fs.readFileSync(path.join(restored, 'data', '.shiloh-model-key')), Buffer.alloc(32, 3))
    const db = new DatabaseSync(path.join(restored, 'data', path.basename(state)))
    if (version >= 29) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qq_pending_challenges').get().n, 0)
    if (version >= 30) assert.equal(db.prepare('SELECT state FROM notification_attempts').get().state, 'unknown')
    assert.deepEqual(db.prepare('SELECT id, status, failure_reason AS reason, lease_owner AS lease FROM unified_commitments ORDER BY id')
      .all().map(row => [row.id, row.status, row.reason, row.lease]), [
      ['active', 'unknown', 'offline_restore_unconfirmed', null], ['completed', 'completed', null, null],
      ['previous', 'unknown', 'original', null], ['queued', 'unknown', 'offline_restore_unconfirmed', null],
    ])
    if (version >= 11) {
      assert.equal(db.prepare('SELECT status FROM executions').get().status, 'unknown')
      assert.ok(db.prepare('SELECT revoked_at FROM execution_leases').get().revoked_at > 0)
      assert.equal(db.prepare('SELECT result FROM event_deliveries').get().result, 'unknown')
      assert.deepEqual(db.prepare('SELECT artifact_id FROM execution_artifacts').all().map(r => r.artifact_id), ['include'])
      assert.equal(fs.readFileSync(path.join(snapshot, 'data', path.basename(state))).includes('artifact-content-exclude'), false)
      assert.equal(fs.readFileSync(state).includes('artifact-content-exclude'), true)
    }
    if (version >= 20) {
      for (const table of ['direct_devices','direct_transfers']) {
        assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0)
        const staged = new DatabaseSync(path.join(snapshot,'data',path.basename(state)),{readOnly:true})
        try { assert.equal(staged.prepare('SELECT count(*) n FROM '+table).get().n,0) } finally { staged.close() }
      }
    }
    if (version >= 19) {
      for (const dir of [snapshot,restored]) assert.equal(fs.existsSync(path.join(dir,'data','ssh-private-v1')),false)
      assert.equal(db.prepare('SELECT state FROM ssh_nodes').get().state,'retired')
    }
    if (version >= 13) {
      assert.equal(db.prepare("SELECT count(*) AS n FROM device_invitations WHERE secret_hash IS NOT NULL").get().n,0)
      assert.equal(db.prepare("SELECT count(*) AS n FROM enrolled_devices WHERE status='revoked' AND token_hash IS NULL").get().n,1)
    }
    if (version >= 10) assert.equal(db.prepare('SELECT lease_id FROM platform_host').get().lease_id, null)
    if (version >= 9) {
      for (const table of ['device_task_leases', 'device_registry']) assert.ok(db.prepare('SELECT revoked_at FROM ' + table).get().revoked_at > 0)
      for (const table of ['cross_device_tasks', 'device_ota_updates']) assert.equal(db.prepare('SELECT status FROM ' + table).get().status, 'unknown')
      for (const table of ['qq_message_processing', 'owner_turn_requests']) assert.equal(db.prepare('SELECT state FROM ' + table).get().state, 'unknown')
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM device_env_snapshots').get().count, 0)
    }
    db.close()
    const config = new DatabaseSync(path.join(restored, 'config', 'agent-config.sqlite'), { readOnly: true })
    assert.equal(JSON.parse(config.prepare('SELECT host FROM configuration').get().host).dataDir, '../data')
    config.close()
    assert.equal(fs.existsSync(state + '-wal'), false)
  }
})

test('rejects live WAL sidecars and detects content tampering without publishing a recovery target', t => {
  const fixture = createFixture(t, 9)
  const db = new DatabaseSync(fixture.state)
  try {
    db.exec("UPDATE unified_commitments SET title = 'changed'")
    assert.match(backup(fixture).output.error, /SQLite sidecar/)
    assert.equal(fs.existsSync(fixture.snapshot), false)
  } finally { db.close() }
  assert.equal(backup(fixture).code, 0)
  fs.appendFileSync(path.join(fixture.snapshot, 'data', 'jarvis-settings.json'), 'modified')
  assert.match(run('verify', '--snapshot', fixture.snapshot).output.error, /digest mismatch/)
  assert.equal(run('restore', '--snapshot', fixture.snapshot, '--root', fixture.restored).code, 1)
  assert.equal(fs.existsSync(fixture.restored), false)
})

test('rejects hard links, traversal entries, and unexpected payload', t => {
  const fixture = createFixture(t, null)
  const settings = path.join(fixture.data, 'jarvis-settings.json')
  fs.linkSync(settings, path.join(fixture.root, 'hardlink'))
  assert.match(backup(fixture).output.error, /single-link/)
  fs.unlinkSync(path.join(fixture.root, 'hardlink'))
  const outside = path.join(fixture.root, 'outside')
  const linked = path.join(fixture.data, 'emoji')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, linked, 'junction')
  assert.match(backup(fixture).output.error, /Unsafe path/)
  fs.unlinkSync(linked)
  assert.equal(backup(fixture).output.unifiedState, 'absent')
  const manifest = path.join(fixture.snapshot, 'manifest.json')
  const clean = fs.readFileSync(manifest, 'utf8')
  const poisoned = JSON.parse(clean)
  poisoned.files[0].path = 'data/games/../../outside'
  fs.writeFileSync(manifest, JSON.stringify(poisoned))
  assert.match(run('verify', '--snapshot', fixture.snapshot).output.error, /snapshot entry/)
  fs.writeFileSync(manifest, clean)
  fs.writeFileSync(path.join(fixture.snapshot, 'extra'), 'absent from manifest')
  assert.match(run('verify', '--snapshot', fixture.snapshot).output.error, /Unexpected snapshot path/)
})

const redisChecker = process.env.SHILOH_RECOVERY_TEST_REDIS_CHECK_RDB
test('validates a supplied real Redis RDB and keeps it quarantined', {
  skip: !redisChecker && 'Set SHILOH_RECOVERY_TEST_REDIS_CHECK_RDB to a compatible local redis-check-rdb',
}, t => {
  const fixture = createFixture(t, null)
  // Redis RDB v9 containing just the EOF opcode, with the native CRC-64/Jones trailer.
  const payload = Buffer.from('REDIS0009\xff', 'latin1')
  let crc = 0n
  for (const byte of payload) {
    crc ^= BigInt(byte)
    for (let bit = 0; bit < 8; bit++) crc = (crc >> 1n) ^ ((crc & 1n) ? 0x95ac9329ac4bc9b5n : 0n)
  }
  const trailer = Buffer.alloc(8)
  trailer.writeBigUInt64LE(crc)
  const rdb = path.join(fixture.root, 'dump.rdb')
  fs.writeFileSync(rdb, Buffer.concat([payload, trailer]))
  const checker = ['--redis-check-rdb', redisChecker]
  assert.equal(run('backup', '--offline', '--config', fixture.config, '--snapshot', fixture.snapshot,
    '--redis', 'included', '--redis-rdb', rdb, ...checker).output.redis, 'included')
  assert.equal(run('verify', '--snapshot', fixture.snapshot).code, 1)
  assert.equal(run('restore', '--snapshot', fixture.snapshot, '--root', fixture.restored, ...checker).code, 0)
  assert.deepEqual(fs.readFileSync(path.join(fixture.restored, 'redis-quarantine', 'dump.rdb')), fs.readFileSync(rdb))
  assert.equal(fs.existsSync(path.join(fixture.restored, 'data', 'dump.rdb')), false)
  const bad = Buffer.concat([payload, trailer])
  bad[bad.length - 1] ^= 1
  fs.writeFileSync(rdb, bad)
  assert.match(run('backup', '--offline', '--config', fixture.config, '--snapshot', path.join(fixture.root, 'bad'),
    '--redis', 'included', '--redis-rdb', rdb, ...checker).output.error, /RDB integrity/)
})
