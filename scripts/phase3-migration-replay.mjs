import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, lstatSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { digest, legacyBackend } from './lib/legacy-backend.mjs'
import { runPlatformRecovery } from './recover-platform.mjs'
import { legacyVolumeFixture } from '../tests/helpers/p3MigrationFixture.mjs'

// Only explicitly provisioned, throwaway CI databases may receive the synthetic volume.
function serviceTarget() {
  if (process.argv.length === 2) return
  if (process.argv.length !== 3 || process.argv[2] !== '--service') throw new Error('Expected --service or no arguments')
  let url
  try { url = new URL(process.env.DATABASE_URL) } catch { throw new Error('Missing service contract endpoint') }
  if (!['mysql:', 'postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
    url.pathname !== '/shiloh_phase3_contract_import' || url.search || url.hash ||
    process.env.SQL_DSN && process.env.SQL_DSN !== process.env.DATABASE_URL) {
    throw new Error('Expected the dedicated loopback import contract database')
  }
  return url
}
const service = serviceTarget()
const workspace = fileURLToPath(new URL('../', import.meta.url))
const temp = process.platform === 'win32' ? path.join(workspace, 'reports') : os.tmpdir()
if (process.platform === 'win32') {
  if (!existsSync(temp)) mkdirSync(temp)
  if (lstatSync(temp).isSymbolicLink() || path.relative(temp, realpathSync.native(temp))) throw new Error('Unsafe temporary parent')
}
const root = mkdtempSync(path.join(temp, 'shiloh-phase3-replay-'))
const source = path.join(root, 'source')
const expected = { sessions: 28, messages: 23504, entries: 2648, redactions: 0, commitments: 28,
  openLoops: 153, journals: 4, vibes: 0, innerStates: 1 }
const env = { ...process.env, DATABASE_URL: service?.href ?? '', SQL_DSN: '', LOG_DATABASE_URL: '', REDIS_URL: '' }
const dialect = service ? service.protocol === 'mysql:' ? 'mysql' : 'postgres' : 'sqlite'
try {
  const backend = await legacyBackend()
  const start = performance.now()
  const fixture = legacyVolumeFixture(source, backend)
  const files = [fixture.file, path.join(fixture.dir, 'jarvis-unified.sqlite'), path.join(fixture.dir, '.shiloh-model-key')]
  const fingerprints = files.map(file => digest(readFileSync(file)))
  const results = { fixtureMs: Math.round(performance.now() - start), operations: [], recovery: [] }
  const replay = async (instance, keyMode) => {
    const target = path.join(root, instance)
    for (const operation of ['dry-run', 'apply', 'verify']) {
      const at = performance.now()
      const result = spawnSync(process.execPath, [path.join(workspace, 'scripts', 'migrate-legacy-to-standard.mjs'),
        '--source-dir', source, '--target-dir', target, '--tenant-id', 'shiloh',
        '--owner-user-id', 'legacy-owner', '--offline', '--rehearsal',
        ...(keyMode === 're-seal' ? ['--target-instance', instance, '--re-seal'] : []),
        '--' + operation], { cwd: workspace, env, encoding: 'utf8' })
      if (result.status !== 0) {
        const line = result.stderr?.split(/\r?\n/u).find(item => item.startsWith('{"ok":false'))
        const code = line ? JSON.parse(line).code : 'unexpected_exit'
        throw new Error(operation + ' failed after ' + Math.round(performance.now() - at) + ' ms (' + code + ')')
      }
      for (const secret of fixture.secrets) assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret))
      const report = JSON.parse(result.stdout)
      assert.equal(report.targetDialect, dialect)
      assert.equal(report.keyMode, keyMode)
      assert.equal(report.sealedSlots, 12)
      assert.equal(report.unresolvedCount, 0)
      if (operation !== 'dry-run') assert.ok(report.verifiedPostings > 0)
      assert.equal(report.personas, 4)
      assert.equal(report.archived.devices, 3)
      assert.equal(report.excluded.qq_message_processing, 10394)
      assert.deepEqual(report.rows, expected)
      assert.equal(existsSync(target), operation !== 'dry-run')
      results.operations.push({ elapsedMs: Math.round(performance.now() - at), ...report })
    }
    assert.deepEqual(files.map(file => digest(readFileSync(file))), fingerprints)
    const database = path.join(target, 'data', 'production', 'shiloh-platform.sqlite')
    assert.equal(existsSync(database), !service)
    const archive = path.join(root, instance + '.backup.json')
    const backup = await runPlatformRecovery(['backup', '--offline', '--snapshot', archive,
      ...(!service ? ['--file', database] : [])], { env })
    assert.equal(backend.migrations.platformMigrations.filter(row => row.version <= 30).flatMap(row => row.tables).length, 47)
    assert.equal(backup.schemaVersion, 34)
    assert.equal(backup.tables, 65)
    assert.ok(backup.rows >= expected.entries + expected.messages + results.operations.at(-1).verifiedPostings)
    assert.deepEqual(await runPlatformRecovery(['verify', '--snapshot', archive], { env }), backup)
    const restoredFile = path.join(root, instance + '.restored.sqlite')
    const restoredEnv = { ...env, DATABASE_URL: service ? new URL('/shiloh_phase3_contract_restore', service).href : '' }
    const restored = await runPlatformRecovery(['restore', '--offline', '--snapshot', archive,
      ...(!service ? ['--file', restoredFile] : [])], { env: restoredEnv })
    assert.equal(restored.tables, backup.tables)
    const restoredDb = await backend.database.openDatabase(restoredFile, restoredEnv.DATABASE_URL || undefined,
      backend.database.poolSettings(restoredEnv))
    try {
      assert.equal(restoredDb.dialect, dialect)
      await backend.migrations.migratePlatform(restoredDb, 'verify')
      const totals = { sessions: expected.sessions, messages: expected.messages, entries: expected.entries,
        postings: results.operations.at(-1).verifiedPostings, commitments: expected.commitments }
      for (const [table, count] of Object.entries(totals)) {
        const row = await restoredDb.one('SELECT COUNT(*) AS total_no FROM p3_memory_' + table)
        assert.equal(Number(row.total_no), count)
      }
      results.recovery.push({ dialect, keyMode, ...backup, restored: totals })
    } finally { await restoredDb.close() }
    for (const file of [path.join(target, 'config', 'agent-config.sqlite'), archive, ...(!service ? [database, restoredFile] : [])]) {
      const data = readFileSync(file)
      for (const secret of fixture.secrets) assert.ok(!data.includes(secret))
    }
    const settings = backend.hostConfig.readStandardConfig(path.join(target, 'config', 'agent-config.sqlite'), {})
    assert.equal(settings.console.host, '127.0.0.1')
    assert.equal(settings.console.port, 38787)
    assert.equal(settings.instance, instance)
  }
  await replay('shiloh-production', 're-seal')
  if (!service) await replay('qq-production', 'preserve-key')
  console.log(JSON.stringify(results, null, 2))
} catch (error) {
  // Drivers and assertions can include parameters. Only emit the failing stage class.
  console.error('Phase 3 synthetic replay failed (' + dialect + ', ' +
    (error?.code === 'ERR_ASSERTION' ? 'inventory mismatch' : 'migration or restore') + ')')
  process.exitCode = 1
} finally { rmSync(root, { recursive: true, force: true }) }
