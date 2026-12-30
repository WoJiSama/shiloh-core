import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { legacyBackend } from '../scripts/lib/legacy-backend.mjs'
import { legacyFixture } from './helpers/p3MigrationFixture.mjs'

const backendDirectory = process.env.SHILOH_MIGRATION_TEST_BACKEND
const backend = await legacyBackend(backendDirectory)
const getFiles = directory => readdirSync(directory).flatMap(name => {
  const file = path.join(directory, name)
  return statSync(file).isDirectory() ? getFiles(file) : [file]
})
function setup(t, editHost, extra = [], configureSource) {
  const base = process.env.SHILOH_TEST_PRIVATE_ROOT || path.join(process.cwd(), 'reports', 'p3-migration-tmp')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(path.join(base, '.shiloh-v8-test-'))
  const source = path.join(root, 'source')
  const target = path.join(root, 'target')
  const fixture = legacyFixture(source, backend, editHost)
  configureSource?.(fixture)
  const sourceBytes = new Map(getFiles(source).map(file => [file, readFileSync(file)]))
  t.after(() => {
    try {
      assert.deepEqual(getFiles(source), [...sourceBytes.keys()])
      for (const [file, before] of sourceBytes) assert.deepEqual(readFileSync(file), before)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  function cli(operation, keyMode, targetInstance) {
    const argv = ['--source-dir', source, '--target-dir', target, '--target-instance', targetInstance,
      '--tenant-id', 'test-tenant', '--owner-user-id', 'legacy-owner', '--' + operation, '--' + keyMode, ...extra]
    const command = backendDirectory ? ['--input-type=module', '--eval',
      'import {runLegacyMigration} from "./scripts/migrate-legacy-to-standard.mjs"; const v=await runLegacyMigration(process.argv.slice(1),{env:{},backendDirectory:process.env.SHILOH_MIGRATION_TEST_BACKEND}); console.log(JSON.stringify(v));',
      '--', ...argv] : ['scripts/migrate-legacy-to-standard.mjs', ...argv]
    return spawnSync(process.execPath, command, {
      encoding: 'utf8', env: { ...process.env, DATABASE_URL: '', SQL_DSN: '', FIXTURE_OLD_MODEL_ENV: 'fixture-unused-env-secret' },
    })
  }
  return { root, target, source, fixture, cli }
}
for (const keyMode of ['preserve-key', 're-seal']) {
  test('v8 snapshot migrates through dry-run, apply and verify with ' + keyMode, async t => {
    const { root, target, fixture, cli } = setup(t, host => {
      // A source snapshot cannot authorize a new channel to read earlier private conversations.
      host.channelHistoryLinks = [{ nodeId: 'legacy-node', accountId: 'account', senderId: 'unconfirmed-sender',
        conversationId: 'direct', personaId: 'default', scopeKey: 'owner:daily:legacy-owner:owner:web:owner' }]
      delete host.vision.apiKeySealed
      host.vision.apiKeyEnv = '$FIXTURE_OLD_MODEL_ENV'
      delete host.model.alternates[0].apiKeySealed
      host.model.alternates[0].apiKeyEnv = 'SHILOH_MODEL_FIXTURE_KEEP'
    }, keyMode === 're-seal' ? ['--offline', '--rehearsal'] : [])
    const instance = keyMode === 'preserve-key' ? 'qq-production' : 'shiloh-production'
    for (const operation of ['dry-run', 'apply', 'verify']) {
      const result = cli(operation, keyMode, instance)
      assert.equal(result.status, 0, operation + ' ' + result.stderr)
      const report = JSON.parse(result.stdout)
      assert.equal(report.unresolvedCount, 0)
      assert.equal(report.frozenCommitments, 1)
      assert.equal(report.personas, 4)
      assert.equal(report.sealedSlots, 10)
      assert.equal(report.generatedEnvironmentCount, 1)
      assert.deepEqual(report.generatedEnvironment, [{ slot: 'vision', index: 0, name: 'SHILOH_MODEL_V8_VISION_0' }])
      assert.equal(report.rows.messages, 2)
      if (operation === 'dry-run') assert.equal(report.verifiedPostings, undefined)
      else assert.ok(report.verifiedPostings > 0)
      assert.equal(report.excluded.qq_message_processing, 1)
      for (const secret of fixture.secrets) assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret))
      assert.equal(existsSync(target), operation !== 'dry-run')
      if (operation === 'dry-run') assert.deepEqual(readdirSync(root), ['source'])
      assert.doesNotMatch(result.stdout + result.stderr, /FIXTURE_OLD_MODEL_ENV|fixture-unused-env-secret|SHILOH_MODEL_FIXTURE_KEEP/u)
    }
    const beforeRepeat = new Map(getFiles(target).map(file => [file, readFileSync(file)]))
    const repeated = cli('apply', keyMode, instance)
    assert.equal(repeated.status, 1)
    assert.match(repeated.stderr, /target_directory_exists/u)
    for (const [file, bytes] of beforeRepeat) assert.deepEqual(readFileSync(file), bytes)
    const data = path.join(target, 'data', 'production')
    const key = readFileSync(path.join(data, '.shiloh-model-key'))
    assert.equal(key.equals(readFileSync(path.join(fixture.dir, '.shiloh-model-key'))), keyMode === 'preserve-key')
    const file = path.join(target, 'config', 'agent-config.sqlite')
    const host = backend.hostConfig.readStandardConfig(file, {})
    assert.equal(host.instance, instance)
    const config = backend.config.openStandaloneConfigDatabase(file, true)
    try {
      const document = JSON.parse(backend.config.readStandaloneConfigDatabase(config).sources.host)
      assert.equal(document.assembly, 'standard')
      const bindings = JSON.parse(backend.config.readStandaloneConfigDatabase(config).sources.bindings)
      assert.deepEqual(bindings, { version: 1, agents: [{ id: 'daily', personaId: 'default' }], connections: [], bindings: [] })
      assert.equal(Object.hasOwn(document, 'channelHistoryLinks'), false)
      assert.equal(document.vision.apiKeyEnv, 'SHILOH_MODEL_V8_VISION_0')
      assert.equal(document.model.alternates[0].apiKeyEnv, 'SHILOH_MODEL_FIXTURE_KEEP')
      const model = document.tools.images.generation[1]
      assert.equal(backend.credentials.openModelKey({ directory: data, instance, slot: 'tools.images.generation', baseUrl: model.baseUrl },
        model.apiKeySealed, true), 'synthetic-secret-tools.images.generation-1')
    } finally { config.close() }
    for (const file of getFiles(target)) {
      const bytes = readFileSync(file)
      for (const secret of fixture.secrets) assert.ok(!bytes.includes(secret))
      assert.ok(!bytes.includes('legacy-device-credential'))
      assert.ok(!bytes.includes('unconfirmed-sender'))
      assert.ok(!bytes.includes('FIXTURE_OLD_MODEL_ENV') && !bytes.includes('fixture-unused-env-secret'))
    }
    const db = await backend.database.openDatabase(path.join(data, 'shiloh-platform.sqlite'))
    try {
      const memory = backend.memory.createSqlMemoryStorage(db, { tenantId: 'test-tenant', ownerUserId: 'legacy-owner', actorUserId: 'legacy-owner' })
      const owner = { trustDomain: 'owner', agentId: 'daily', ownerUserId: 'legacy-owner', scopeKind: 'owner', scopeId: 'web:owner' }
      const publicScene = { trustDomain: 'public', agentId: 'daily', scopeKind: 'group', scopeId: '10001' }
      assert.equal((await memory.working.listRecentMessages(owner))[0].text, 'owner conversation')
      assert.equal((await memory.working.listRecentMessages(publicScene))[0].text, 'public conversation')
      assert.equal((await memory.longTerm.hybridSearch({ viewerScope: publicScene, queryText: '北京' }))[0].entry.id, 'memory')
      assert.equal((await memory.commitments.get('danger')).status, 'unknown')
      assert.deepEqual(await memory.commitments.claimDue({ now: 100, leaseOwner: 'test', leaseDurationMs: 5 }), [])
    } finally { await db.close() }
  })
}

test('the migrated standard host exposes the four roles and preserves the verified route inventory after shutdown', async t => {
  const { cli, target } = setup(t, undefined, ['--offline', '--rehearsal'])
  const execute = mode => cli(mode, 're-seal', 'shiloh-production')
  assert.equal(execute('apply').status, 0)
  const file = path.join(target, 'config', 'agent-config.sqlite')
  const config = backend.hostConfig.readStandardConfig(file, {})
  config.console = { ...config.console, port: 0 }
  const controller = new AbortController()
  const host = await backend.hostConfig.openStandardHost(config, { signal: controller.signal, onLost: () => controller.abort() })
  try {
    assert.equal((await host.runtime.platform.conversation.personaLibrary()).personas.length, 4)
    assert.equal(host.runtime.platform.models.endpointRefs.length, 12)
    assert.equal(host.runtime.platform.dialect, 'sqlite')
    assert.equal(host.runtime.platform.current(), true)
  } finally { await host.close() }
  const verified = execute('verify')
  assert.equal(verified.status, 0, verified.stderr)
})

test('verify rejects a corrupt inverted index and unexpected extra records without printing content', async t => {
  const { cli, target } = setup(t)
  const execute = mode => cli(mode, 'preserve-key', 'qq-production')
  assert.equal(execute('apply').status, 0)
  const file = path.join(target, 'data', 'production', 'shiloh-platform.sqlite')
  const mutate = async sql => {
    const db = await backend.database.openDatabase(file)
    try { assert.ok(await db.execute(sql) > 0) } finally { await db.close() }
  }
  await mutate('UPDATE p3_memory_postings SET frequency_no = frequency_no + 1')
  const damaged = execute('verify')
  assert.equal(damaged.status, 1)
  assert.match(damaged.stderr, /target_search_index_mismatch/u)
  assert.doesNotMatch(damaged.stderr, /北京|conversation/u)
  await mutate('UPDATE p3_memory_postings SET frequency_no = frequency_no - 1')
  assert.equal(execute('verify').status, 0)
  await mutate("INSERT INTO p3_memory_entries SELECT tenant_id,owner_user_id,actor_user_id,'orphan',agent_id,scene_id,event_ms,record_state,payload_json FROM p3_memory_entries LIMIT 1")
  const extra = execute('verify')
  assert.equal(extra.status, 1)
  assert.match(extra.stderr, /target_memory_count_mismatch/u)
})

test('WAL-mode config is rejected without SQLite creating sidecars beside an offline source', t => {
  const { cli, target } = setup(t, undefined, [], ({ file }) => {
    const bytes = readFileSync(file)
    bytes[18] = bytes[19] = 2
    writeFileSync(file, bytes)
  })
  const result = cli('dry-run', 'preserve-key', 'qq-production')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid_snapshot_config_journal/u)
  assert.equal(existsSync(target), false)
})

test('non-rehearsal production migration succeeds when host.console declares tokenEnv', t => {
  const { target, cli } = setup(t, host => {
    host.console = { enabled: true, host: '0.0.0.0', port: 8787, tokenEnv: 'SHILOH_AGENT_CONSOLE_TOKEN', allowSetup: false }
  }, ['--offline'])
  for (const op of ['dry-run', 'apply', 'verify']) {
    const res = cli(op, 're-seal', 'shiloh-production')
    assert.equal(res.status, 0, op + ' ' + res.stderr)
    assert.equal(JSON.parse(res.stdout).unresolvedCount, 0)
  }
  const parsed = backend.hostConfig.readStandardConfig(path.join(target, 'config', 'agent-config.sqlite'), {
    SHILOH_AGENT_CONSOLE_TOKEN: 'test-production-console-token-1234',
  })
  assert.equal(parsed.console.host, '0.0.0.0')
  assert.equal(parsed.console.port, 8787)
  assert.equal(parsed.console.tokenEnv, 'SHILOH_AGENT_CONSOLE_TOKEN')
})

test('retired legacy QQ-era tool env slots are cleanly stripped while sealed keys inside them still block fail-closed', t => {
  const { target, cli } = setup(t, host => {
    host.tools.deltaForce = { enabled: true, apiKeyEnv: 'LEGACY_DELTA_FORCE_KEY' }
    host.tools.modrinth = { enabled: true, translation: { apiKeyEnv: 'LEGACY_MODRINTH_KEY' } }
    host.tools.localEmoji = {
      enabled: true,
      analysis: { apiKeyEnv: 'LEGACY_EMOJI_ANALYSIS_KEY' },
      embedding: { apiKeyEnv: 'LEGACY_EMOJI_EMBED_KEY' },
      tools: { apiKeyEnv: 'LEGACY_EMOJI_TOOLS_KEY' },
    }
  }, ['--offline', '--rehearsal'])
  for (const op of ['dry-run', 'apply', 'verify']) {
    const res = cli(op, 're-seal', 'shiloh-production')
    assert.equal(res.status, 0, op + ' ' + res.stderr)
    const report = JSON.parse(res.stdout)
    assert.equal(report.unresolvedCount, 0)
    assert.doesNotMatch(res.stdout + res.stderr, /LEGACY_DELTA_FORCE_KEY|LEGACY_MODRINTH_KEY|LEGACY_EMOJI_/u)
  }
  const config = backend.config.openStandaloneConfigDatabase(path.join(target, 'config', 'agent-config.sqlite'), true)
  try {
    const doc = JSON.parse(backend.config.readStandaloneConfigDatabase(config).sources.host)
    assert.equal(Object.hasOwn(doc.tools, 'deltaForce'), false)
    assert.equal(Object.hasOwn(doc.tools, 'modrinth'), false)
    assert.equal(Object.hasOwn(doc.tools, 'localEmoji'), false)
  } finally { config.close() }

  const blocked = setup(t, host => {
    host.tools.localEmoji = { enabled: true, analysis: { apiKeySealed: 'synthetic-unknown-retired-sealed' } }
  })
  const failRes = blocked.cli('dry-run', 're-seal', 'shiloh-production')
  assert.equal(failRes.status, 1)
  assert.ok(failRes.stderr.includes('unresolved_configuration_slots'))
  assert.ok(!failRes.stderr.includes('synthetic-unknown-retired-sealed'))
})

test('recursive sealed inventory blocks unknown slots and publishes nothing', t => {
  const { target, cli } = setup(t, host => { host.nested = { layers: [{ apiKeySealed: 'synthetic-unknown-slot' }] } })
  const result = cli('dry-run', 're-seal', 'shiloh-production')
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes('unresolved_configuration_slots'))
  assert.ok(!result.stderr.includes('synthetic-unknown-slot'))
  assert.equal(existsSync(target), false)
})

for (const [reference, code] of [
  ['SHILOH_MODEL_CALL_BUDGET', 'invalid_model_environment_reference'],
  ['SHILOH_MODEL_V8_VISION_0', 'model_environment_reference_collision'],
]) {
  test('migration rejects an unsafe environment reference without publishing', t => {
    const { root, cli } = setup(t, host => {
      delete host.vision.apiKeySealed
      host.vision.apiKeyEnv = 'FIXTURE_OLD_MODEL_ENV'
      delete host.model.apiKeySealed
      host.model.apiKeyEnv = reference
    })
    const result = cli('dry-run', 're-seal', 'shiloh-production')
    assert.equal(result.status, 1)
    assert.equal(JSON.parse(result.stderr.split(/\r?\n/u).find(line => line.startsWith('{'))).code, code)
    assert.ok(!result.stderr.includes(reference))
    assert.deepEqual(readdirSync(root), ['source'])
  })
}
