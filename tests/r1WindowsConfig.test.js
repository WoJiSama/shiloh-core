import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'
import { agentHostModuleUrl } from './helpers/bilibiliQualitySource.mjs'

const config = await import(agentHostModuleUrl('bootstrap/standaloneAgentConfigSources.js').href)
const database = await import(agentHostModuleUrl('bootstrap/standaloneAgentConfigDatabase.js').href)

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(fileURLToPath(new URL('../', import.meta.url))), '.build-win-config-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'agent-config.sqlite')
  const input = { format: 'json', host: '{"version":1,"instance":"windows-test"}', personas: undefined, bindings: '{}' }
  const publish = () => config.publishStandaloneAgentConfigDatabase(file, database.nextStandaloneConfigDatabaseContent(input), () => {})
  return { root, file, input, publish }
}

test('Windows SQLite config publishes, reloads and fences a committed revision', { skip: process.platform !== 'win32' }, async t => {
  const { file, input, publish } = fixture(t)
  assert.equal(config.checkStandaloneAgentConfigDatabaseDestination(file), file)
  publish()
  assert.equal(fs.lstatSync(file).nlink, 1)
  assert.throws(() => config.checkStandaloneAgentConfigDatabaseDestination(file))
  assert.throws(publish)
  const initial = config.readStandaloneAgentSourceSnapshot(file)
  assert.deepEqual(initial.sources, input)
  assert.deepEqual(config.inspectStandaloneAgentConfigTransaction(file), { phase: 'clean' })
  assert.equal(config.isStandaloneAgentSourceSnapshotCurrent(initial, 'execution'), true)

  const lock = await config.acquireStandaloneAgentConfigLock(initial, {
    ensureCurrent() {}, signal: new AbortController().signal,
  })
  const next = '{"version":1,"instance":"windows-updated"}'
  const hooks = { ensureActorCurrent() {}, onFenced() {}, onCommitPublished() {} }
  let updated
  try {
    updated = lock.commitSources({ ...input, host: next }, initial, hooks).snapshot
    assert.equal(updated.sources.host, next)
    assert.notEqual(updated.revision, initial.revision)
    assert.throws(() => lock.commitSources(input, initial, hooks))
  } finally {
    lock.release()
  }
  assert.equal(config.isStandaloneAgentSourceSnapshotCurrent(initial, 'execution'), false)
  assert.equal(config.inspectStandaloneAgentSourceSnapshot(initial).revision, updated.revision)
  assert.equal(config.readStandaloneAgentSourceSnapshot(file).revision, updated.revision)
})

test('Windows SQLite config rejects hard links, junctions, alternate streams and unsafe sidecars', { skip: process.platform !== 'win32' }, t => {
  const { root, file, publish } = fixture(t)
  publish()
  const initial = config.readStandaloneAgentSourceSnapshot(file)
  const alias = path.join(root, 'alias.sqlite')
  fs.linkSync(file, alias)
  assert.throws(() => config.readStandaloneAgentSourceSnapshot(file))
  assert.throws(() => config.readStandaloneAgentSourceSnapshot(alias))
  assert.equal(config.isStandaloneAgentSourceSnapshotCurrent(initial), false)
  fs.unlinkSync(alias)
  const journal = file + '-journal'
  fs.linkSync(file, journal)
  assert.deepEqual(config.inspectStandaloneAgentConfigTransaction(file), { phase: 'blocked', reason: 'invalid-state' })
  fs.unlinkSync(journal)

  const real = path.join(root, 'private')
  fs.mkdirSync(real)
  const junction = path.join(root, 'junction')
  fs.symlinkSync(real, junction, 'junction')
  assert.throws(() => config.checkStandaloneAgentConfigDatabaseDestination(path.join(junction, 'config.sqlite')))
  assert.throws(() => config.checkStandaloneAgentConfigDatabaseDestination(file + ':alternate.sqlite'))
  assert.deepEqual(config.inspectStandaloneAgentConfigTransaction(path.join(junction, 'config.sqlite')), {
    phase: 'blocked', reason: 'invalid-state',
  })

  const movedRoot = root + '-moved'
  fs.renameSync(root, movedRoot)
  try {
    fs.symlinkSync(movedRoot, root, 'junction')
    assert.equal(config.isStandaloneAgentSourceSnapshotCurrent(initial), false)
    fs.unlinkSync(root)
  } finally {
    fs.renameSync(movedRoot, root)
  }
})
