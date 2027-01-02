import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { PlatformUsers } from '../../apps/server/bootstrap/platformUsers.js'
import { maxConsoleSessions, openStandaloneAgentConsoleAuth, type StoredConsoleSession } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'
import { readStandaloneAgentConsoleConfig } from '../../apps/server/bootstrap/standaloneAgentConsoleConfig.js'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../../apps/server/bootstrap/standaloneStandardHost.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const guard = { signal: new AbortController().signal, isCurrent: () => true, ensureCurrent() {} }
const empty = { cookie: '', token: '' }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const root = process.env.SHILOH_TEST_PRIVATE_ROOT ?? process.cwd()
const credentials = (cookie: string) => ({ ...empty, cookie: cookie.split(';')[0]! })
const query = "SELECT document_id,actor_user_id,payload_json FROM platform_documents WHERE document_kind='console_session'"
type Row = { document_id: string; actor_user_id: string; payload_json: string }

test('standard host reopens a browser cookie without a restart ticket and rejects the retired epoch', async t => {
  const dir = await mkdtemp(path.join(root, '.build-session-http-'))
  const file = path.join(dir, 'config', 'agent-config.sqlite')
  initializeStandardHost(file)
  const config = readStandardConfig(file, {})
  const start = () => openStandardHost({ ...config, console: { ...config.console, port: 0, sessionTtlMs: 120_000 } },
    { signal: guard.signal, onLost: () => assert.fail('lost lease') })
  let host = await start()
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const request = async (route: string, cookie = '', epoch = '', body?: object) => {
    const origin = 'http://127.0.0.1:' + host.address!.port
    return fetch(origin + '/api/' + route, { headers: { origin, cookie, 'content-type': 'application/json',
      ...(epoch ? { 'x-shiloh-session': epoch } : {}) }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })
  }
  const setup = await request('auth/setup', '', '', { username: 'Owner', password: randomUUID() })
  assert.equal(setup.status, 200)
  const header = setup.headers.get('set-cookie')!
  assert.match(header, /Max-Age=120\b/u)
  const cookie = credentials(header).cookie
  const state = async () => (await request('auth/state', cookie)).json()
  const before = await state()
  await host.close()
  host = await start()
  const after = await state()
  assert.equal(after.username, 'Owner')
  assert.notEqual(before.identity.sessionEpoch, after.identity.sessionEpoch)
  assert.equal((await request('workspace', cookie, before.identity.sessionEpoch)).status, 401)
  assert.equal((await request('workspace', cookie, after.identity.sessionEpoch)).status, 200)
  assert.equal((await request('auth/logout', cookie, after.identity.sessionEpoch, {})).status, 200)
  await host.close()
  host = await start()
  assert.equal((await state()).username, null)
})

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(root, '.build-persistent-console-'))
  const userFile = path.join(dir, 'private', 'users.json')
  const db = await openDatabase(':memory:')
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId: 'one', ownerUserId: 'root', agentId: 'agent' })
  await auth.bootstrap()
  const directory = new PlatformUsers(db, auth, () => [])
  const clock = { now: 1_800_000_000_000 }
  const open = (secureCookies = false, sessionTtlMs = 60_000, previous?: unknown) =>
    openStandaloneAgentConsoleAuth({ authority: guard, userFile, directoryStore: directory, allowSetup: true,
      now: () => clock.now, sessionTtlMs, secureCookies, tokenEnv: 'AUTOMATION', env: { AUTOMATION: 'test-automation' } }, previous)
  let port = await open()
  t.after(async () => { await port.close(); await db.close(); await rm(dir, { recursive: true, force: true }) })
  const restart = async (...args: Parameters<typeof open>) => { await port.close(); port = await open(...args); return port }
  const password = randomUUID()
  const initial = credentials((await port.run('setup', { username: 'Owner', password }, empty, guard)).cookie!)
  const login = async (username = 'Owner') => credentials((await port.run('login', { username, password }, empty, guard)).cookie!)
  const actor = await auth.authenticatedOwner('console', 'actor', guard.signal)
  const documents = () => db.query<Row>(query)
  return { db, directory, clock, restart, password, initial, login, actor, documents, get port() { return port } }
}

test('hashed SID only, absolute TTL, token exclusion, scoped logout and non-revivable policy changes', async t => {
  const f = await fixture(t)
  const sid = f.initial.cookie.split('=')[1]!
  const principal = (await f.port.authenticate(f.initial, guard))!
  const signal = f.port.sessionSignal!(principal)!
  assert.equal((await f.port.authenticate({ ...empty, token: 'test-automation' }, guard))?.via, 'token')
  const [row] = await f.documents()
  assert.equal((await f.documents()).length, 1)
  assert.equal(row!.document_id, hash(sid))
  assert.equal(row!.actor_user_id, 'root')
  for (const value of [sid, f.password, principal.id, 'test-automation']) assert.ok(!row!.payload_json.includes(value))
  const second = await f.login()
  const ticket = f.port.captureRestartSessions()
  await f.port.run('logout', {}, f.initial, { ...guard, principal })
  assert.equal(signal.aborted, true)
  f.clock.now += 59_999
  const restored = await f.restart(false, 60_000, ticket)
  assert.equal(await restored.authenticate(f.initial, guard), undefined)
  assert.ok(await restored.authenticate(second, guard))
  f.clock.now++
  assert.equal(await restored.authenticate(second, guard), undefined)
  for (const [secure, ttl] of [[true, 60_000], [false, 120_000]] as const) {
    const cookie = await f.login()
    assert.equal((await f.documents()).length, 1)
    assert.equal(await (await f.restart(secure, ttl)).authenticate(cookie, guard), undefined)
    assert.deepEqual(await f.documents(), [])
    assert.equal(await (await f.restart()).authenticate(cookie, guard), undefined)
  }
  const config = (sessionTtlMs: unknown) => readStandaloneAgentConsoleConfig({ sessionTtlMs },
    { dataDir: root, directory: root, env: {}, requireCredentials: false })
  assert.equal(config(1000).sessionTtlMs, 1000)
  for (const value of [999, 30 * 86_400_000 + 1, '1000']) assert.throws(() => config(value))
})

test('restore rejects stale or malformed snapshots and a missing root console binding', async t => {
  const f = await fixture(t)
  const good = await f.login()
  for (const patch of [{ credentialRevision: 2 }, { agentId: 'different' }, { role: 'member' }, { policyRevision: 2 },
    { grantGeneration: 2 }, { capabilities: [] }, { taskPermissions: [] }, { username: 'Someone' }, { expiresAt: f.clock.now + 90_000 }, null]) {
    const bad = await f.login()
    const key = hash(bad.cookie.split('=')[1]!)
    const row = (await f.documents()).find(item => item.document_id === key)!
    const record = JSON.parse(row.payload_json)
    const nested = patch && Object.keys(patch).some(k => Object.hasOwn(record.identity, k))
    if (patch) Object.assign(nested ? record.identity : record, patch)
    await f.db.execute("UPDATE platform_documents SET payload_json=? WHERE document_kind='console_session' AND document_id=?",
      [patch ? JSON.stringify(record) : '{', key])
  }
  const port = await f.restart()
  assert.ok(await port.authenticate(good, guard))
  assert.equal((await f.documents()).length, 2)
  await f.db.execute("DELETE FROM identity_bindings WHERE binding_kind='console'")
  assert.equal(await (await f.restart()).authenticate(good, guard), undefined)
  assert.equal((await f.documents()).length, 0)
})

test('full cookie capacity evicts the same entry in memory and SQL, even with a token in use', async t => {
  const f = await fixture(t)
  const seed = JSON.parse((await f.documents())[0]!.payload_json) as StoredConsoleSession
  await f.db.transaction(async tx => {
    for (let i = 1; i < maxConsoleSessions; i++) {
      const record = { ...seed, sidHash: hash('seed-' + i), issuedAt: seed.issuedAt + i, expiresAt: seed.expiresAt + i }
      await tx.execute('INSERT INTO platform_documents (tenant_id,owner_user_id,actor_user_id,document_kind,document_id,revision_no,payload_json,updated_ms) ' +
        "VALUES ('one','root','root','console_session',?,1,?,?)", [record.sidHash, JSON.stringify(record), record.issuedAt])
    }
  })
  f.clock.now += maxConsoleSessions
  const port = await f.restart()
  const oldest = (await port.authenticate(f.initial, guard))!
  const stopped = port.sessionSignal!(oldest)!
  assert.ok(await port.authenticate({ ...empty, token: 'test-automation' }, guard))
  assert.ok(port.isCurrent(oldest))
  const fresh = await Promise.all([f.login(), f.login()])
  assert.ok(stopped.aborted)
  assert.equal((await f.documents()).length, maxConsoleSessions)
  await f.restart()
  assert.equal(await f.port.authenticate(f.initial, guard), undefined)
  for (const cookie of fresh) assert.ok(await f.port.authenticate(cookie, guard))
})

test('directory and task role commits revoke all member cookies, while failed changes leave them intact', async t => {
  const f = await fixture(t)
  const users = f.directory
  const tasks = users.taskAccess
  const manage = (body: object) => users.manage(f.actor, body, guard.ensureCurrent)
  const member = await manage({ action: 'create', username: 'Member', password: f.password })
  assert.ok('userId' in member && member.userId)
  const userId = member.userId
  const role = (await tasks.manageRoles(f.actor, { action: 'create', name: 'Reader', permissions: ['tasks.read.own'] }, guard.ensureCurrent)).role!
  const changeRole = (body: object) => tasks.manageRoles(f.actor, body, guard.ensureCurrent)
  const cookies = async () => (await f.documents()).filter(row => row.actor_user_id === userId)
  const change = async (commit: () => Promise<unknown>) => {
    const first = await f.login('member')
    await f.login('Member')
    assert.equal((await cookies()).length, 2)
    const principal = (await f.port.authenticate(first, guard))!
    const signal = f.port.sessionSignal!(principal)!
    await commit()
    assert.ok(signal.aborted)
    assert.equal(f.port.isCurrent(principal), false)
    assert.deepEqual(await cookies(), [])
    await f.restart()
    assert.equal(await f.port.authenticate(first, guard), undefined)
    assert.ok(await f.port.authenticate(f.initial, guard))
  }
  const assign = { action: 'assign', userId, expectedRevision: 1, roleIds: [role.roleId] }
  await change(async () => {
    let checks = 0
    await assert.rejects(tasks.manageRoles(f.actor, assign, () => { if (++checks === 2) throw new Error('cancelled') }), /cancelled/u)
    assert.equal((await cookies()).length, 2)
    await changeRole(assign)
  })
  await change(() => changeRole({ action: 'update', roleId: role.roleId, expectedRevision: 1, name: 'Submit', permissions: ['tasks.submit'] }))
  await change(() => changeRole({ action: 'delete', roleId: role.roleId, expectedRevision: 2 }))
  const update = { action: 'update', role: 'member', userId, capabilities: [], deviceAcl: {} }
  await change(() => manage({ ...update, expectedRevision: 4, disabled: true }))
  await manage({ ...update, expectedRevision: 5, disabled: false })
  await change(() => manage({ action: 'reset', userId, expectedRevision: 6, password: f.password }))
  await change(() => manage({ ...update, role: 'owner', expectedRevision: 7, disabled: false }))
  await change(() => manage({ action: 'delete', userId, expectedRevision: 8 }))
})

test('a concurrent password change wins over a validated login awaiting publication', async t => {
  const f = await fixture(t)
  const principal = (await f.port.authenticate(f.initial, guard))!
  const original = f.directory.sessions.save.bind(f.directory.sessions)
  let notify!: () => void, resume!: () => void
  const ready = new Promise<void>(resolve => { notify = resolve })
  const proceed = new Promise<void>(resolve => { resume = resolve })
  f.directory.sessions.save = async (record, check) => {
    notify()
    await proceed
    return original(record, check)
  }
  const pending = f.login()
  await ready
  await f.port.run('password', { oldPassword: f.password, newPassword: randomUUID() }, f.initial, { ...guard, principal })
  resume()
  await assert.rejects(pending, /conflict/u)
  assert.equal(f.port.isCurrent(principal), false)
  assert.deepEqual(await f.documents(), [])
  assert.equal(await (await f.restart()).authenticate(f.initial, guard), undefined)
})

test('a revoke committed after the restore query still prevents publication', async t => {
  const f = await fixture(t)
  const original = f.directory.sessions.restore.bind(f.directory.sessions)
  f.directory.sessions.restore = async (policy, now) => {
    const batch = await original(policy, now)
    assert.equal(batch.length, 1)
    await f.directory.manage(f.actor, { action: 'reset', userId: 'root', expectedRevision: 1, password: randomUUID() }, guard.ensureCurrent)
    return batch
  }
  assert.equal(await (await f.restart()).authenticate(f.initial, guard), undefined)
  assert.deepEqual(await f.documents(), [])
})

test('cancelling login just after commit removes the undelivered cookie and leaves other sessions valid', async t => {
  const f = await fixture(t)
  const request = new AbortController()
  const original = f.directory.sessions.save.bind(f.directory.sessions)
  f.directory.sessions.save = async (record, check) => {
    const evicted = await original(record, check)
    request.abort()
    return evicted
  }
  await assert.rejects(f.port.run('login', { username: 'Owner', password: f.password }, empty,
    { ...guard, signal: request.signal }), /conflict/u)
  assert.equal((await f.documents()).length, 1)
  assert.ok(await f.port.authenticate(f.initial, guard))
})
