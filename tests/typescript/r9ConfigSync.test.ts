import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createCliConfigSync, isInertConfigText } from '../../apps/server/bootstrap/cliConfigSync.js'
import { AgentConsoleError } from '../../packages/core/contracts/agentConsole.js'
import { CONFIG_SYNC_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteConfigSyncSchema.js'

const identity = { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent', deviceId: 'hub-1', principalId: 'owner' }
const deviceId = 'node-1'
const token = 'A'.repeat(43)
const items = [
  { kind: 'prompt', id: 'welcome', text: 'Say hello.' },
  { kind: 'skill', id: 'bulletin', text: 'Summarize the bulletin.\nKeep it brief.' },
  { kind: 'mcp', id: 'catalog', reference: 'approved_catalog' },
]
const cursor = { source: identity.deviceId, deviceId, generation: 0, version: 0, digest: '', state: 'uninitialized' }

function request(authorization = 'Bearer ' + token, suppliedDevice = deviceId, duplicate = false): IncomingMessage {
  const headers = { 'x-shiloh-device': suppliedDevice, authorization }
  return {
    headers,
    headersDistinct: {
      'x-shiloh-device': [suppliedDevice],
      authorization: duplicate ? [authorization, authorization] : [authorization],
    },
  } as unknown as IncomingMessage
}

function blocked(code: AgentConsoleError['code']) {
  return (error: unknown) => error instanceof AgentConsoleError && error.code === code
}

function fixture(t: { after(fn: () => void): void }) {
  const db = new DatabaseSync(':memory:')
  db.exec(CONFIG_SYNC_SCHEMA_SQL)
  t.after(() => db.close())
  const env: Record<string, string> = {}
  const controller = new AbortController()
  const make = () => createCliConfigSync({
    db, identity, env, now: () => 1234, signal: controller.signal,
    allowsText: text => !text.includes('sensitive-fixture'),
    authenticate: (id, value) => id === deviceId && value === token,
  })
  const set = (manifest: Record<string, unknown> = {}) => {
    env.SHILOH_CLI_CONFIG_SYNC = JSON.stringify({ generation: 1, version: 2, items, deviceIds: [deviceId], ...manifest })
  }
  return { db, env, controller, make, set }
}

test('CLI config sync requires both bearer enrollment and explicitly allowlisted device', t => {
  const f = fixture(t)
  assert.throws(() => f.make().receive(request(), cursor), blocked('forbidden'))
  f.set()
  const sync = f.make()
  assert.throws(() => sync.receive(request(''), cursor), blocked('forbidden'))
  assert.throws(() => sync.receive(request('Bearer ' + 'B'.repeat(43)), cursor), blocked('forbidden'))
  assert.throws(() => sync.receive(request(undefined, 'node-2'), cursor), blocked('forbidden'))
  assert.throws(() => sync.receive(request(undefined, undefined, true), cursor), blocked('forbidden'))
  assert.throws(() => sync.receive(request(), { ...cursor, source: 'hub-other' }), blocked('conflict'))
  assert.throws(() => sync.receive(request(), { ...cursor, deviceId: 'node-2' }), blocked('invalid_request'))
  assert.throws(() => sync.receive(request(), { ...cursor, install: true }), blocked('invalid_request'))
  assert.throws(() => sync.receive(request(), { ...cursor, state: 'managed' }), blocked('invalid_request'))
  f.set({ generation: 2, deviceIds: [] })
  const revoked = f.make()
  assert.throws(() => revoked.receive(request(), cursor), blocked('forbidden'))
  f.set()
  assert.throws(() => f.make().receive(request(), cursor), blocked('unavailable'))
})

test('CLI config sync returns only inert allowlisted forms and verifies generations and digests', t => {
  const f = fixture(t)
  f.set()
  const sync = f.make()
  const digest = createHash('sha256').update(JSON.stringify([identity.deviceId, 1, 2, [
    ['prompt', 'welcome', 'Say hello.'],
    ['skill', 'bulletin', 'Summarize the bulletin.\nKeep it brief.'],
    ['mcp', 'catalog', 'approved_catalog'],
  ]])).digest('hex')
  const expected = { protocol: 1, source: identity.deviceId, generation: 1, version: 2, digest, items }
  assert.deepEqual(sync.receive(request(), cursor), expected)
  const managed = { ...cursor, generation: 1, version: 2, digest, state: 'managed' }
  assert.deepEqual(sync.receive(request(), managed), expected)
  assert.deepEqual(sync.diagnostics(), {
    status: 'ready', source: identity.deviceId, generation: 1, version: 2,
    devices: [{ deviceId, generation: 1, version: 2, state: 'managed', reportedAt: 1234, drift: 'in_sync' }],
  })
  assert.throws(() => sync.receive(request(), { ...managed, digest: '0'.repeat(64) }), blocked('conflict'))
  assert.match(JSON.stringify(sync.diagnostics()), /diverged/)
  assert.throws(() => sync.receive(request(), { ...managed, version: 3 }), blocked('conflict'))
  assert.match(JSON.stringify(sync.diagnostics()), /ahead/)
  sync.receive(request(), { ...managed, state: 'drifted' })
  assert.match(JSON.stringify(sync.diagnostics()), /local_drift/)
  f.set({ items: [] })
  assert.throws(() => f.make().receive(request(), managed), blocked('unavailable'))
  f.set({ generation: 2, version: 1, items: [] })
  const clearedDigest = createHash('sha256').update(JSON.stringify([identity.deviceId, 2, 1, []])).digest('hex')
  assert.deepEqual(f.make().receive(request(), managed), {
    protocol: 1, source: identity.deviceId, generation: 2, version: 1, digest: clearedDigest, items: [],
  })
  assert.match(JSON.stringify(sync.diagnostics()), /behind/)
  delete f.env.SHILOH_CLI_CONFIG_SYNC
  assert.throws(() => sync.receive(request(), managed), blocked('forbidden'))
  assert.match(JSON.stringify(sync.diagnostics()), /revoked/)
  f.set()
  assert.throws(() => f.make().receive(request(), cursor), blocked('unavailable'))
  const schema = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name LIKE 'cli_config_sync_%'").all()
  const rows = f.db.prepare('SELECT * FROM cli_config_sync_reports').all()
  assert.doesNotMatch(JSON.stringify([schema, rows]), /Say hello|approved_catalog|AAAAAAA/)
})

test('a stale exclusion cannot revoke a device or corrupt its diagnostics', t => {
  const f = fixture(t)
  f.set({ generation: 2 })
  f.make().receive(request(), cursor)
  for (const generation of [1, 2]) {
    f.set({ generation, deviceIds: [] })
    const stale = f.make()
    assert.throws(() => stale.receive(request(), cursor), blocked('unavailable'))
    assert.match(JSON.stringify(stale.diagnostics()), /"drift":"unavailable"/)
  }
  f.set({ generation: 2 })
  assert.doesNotThrow(() => f.make().receive(request(), cursor))
  assert.equal(isInertConfigText('Review task-related notes. Record metadata: concise.'), true)
  for (const value of ['data:text/plain,unsafe', 'use sk-example', 'use child_process', 'eval(1)', 'access_token = a']) {
    assert.equal(isInertConfigText(value), false)
  }
})

test('CLI config sync fails closed on prohibited material and outbound policy failures', t => {
  const f = fixture(t)
  const invalid = [
    { kind: 'script', id: 'x', text: 'echo unsafe' },
    { kind: 'mcp', id: 'x', command: 'node', args: ['script.js'], transport: 'stdio' },
    { kind: 'mcp', id: 'x', reference: 'https://example.invalid' },
    { kind: 'mcp', id: 'x', reference: 'approved', env: {} },
    { kind: 'skill', id: 'x', text: 'Script body', files: [{ path: 'helper.py' }] },
    { kind: 'skill', id: 'x', text: 'npm install fixture' },
    { kind: 'skill', id: 'x', text: '~~~python\nprint("code")\n~~~' },
    { kind: 'prompt', id: 'x', text: 'Use {{expression}}' },
    { kind: 'prompt', id: 'x', text: 'token: local-example' },
    { kind: 'prompt', id: 'x', text: 'binary\u0000payload' },
    { kind: 'prompt', id: 'x', text: 'sensitive-fixture' },
    { kind: 'prompt', id: 'x', text: 'a'.repeat(8193) },
    { kind: 'prompt', id: 'welcome', text: 'Duplicate' },
  ]
  for (const item of invalid) {
    f.set({ items: [...items, item] })
    const sync = f.make()
    assert.throws(() => sync.receive(request(), cursor), blocked('unavailable'), item.kind)
    assert.match(JSON.stringify(sync.diagnostics()), /invalid/)
  }
  f.env.SHILOH_CLI_CONFIG_SYNC = '{"items":'
  assert.throws(() => f.make().receive(request(), cursor), blocked('unavailable'))
  f.set()
  const sync = f.make()
  f.controller.abort()
  assert.throws(() => sync.receive(request(), cursor), blocked('unavailable'))
})
