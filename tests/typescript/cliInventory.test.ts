import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import WebSocket from 'ws'
import { createPlatformCli } from '../../apps/server/bootstrap/platformCli.js'
import { createPlatformCliInventory } from '../../apps/server/bootstrap/platformCliInventory.js'
import { createPlatformDevices } from '../../apps/server/bootstrap/platformDevices.js'
import { AgentConsoleError } from '../../packages/core/contracts/agentConsole.js'
import type { SqlExecutor } from '../../packages/core/contracts/persistence.js'
import { AccountPoolRepository } from '../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { pairedDeviceStore, type EnrollmentRecord } from '../../packages/core/storage-sql/execution/infrastructure/deviceEnrollment.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority, ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const deviceId = 'hub-self'
const staticDeviceId = 'lab-desktop'
const token = 'synthetic-device-registration-token'
const sessionId = '2d812769-c117-4852-be12-8c70c8b2716f'
const ownerDesktop = 'node-259510f9-a266-4c4a-b2c8-000000000001'
const aliceDesktop = 'node-259510f9-a266-4c4a-b2c8-000000000002'
const statusOnlyDesktop = 'node-259510f9-a266-4c4a-b2c8-000000000003'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const nativeName = (name: string) => name + (process.platform === 'win32' ? '.exe' : '')
const add = (bindingId: string, enabled: boolean) =>
  ({ action: 'add-cli-channel', bindingId, enabled, priority: 2, weight: 10, expectedRevision: 0 })
const toggle = (channelId: string, expectedRevision: number, enabled: boolean) =>
  ({ action: 'toggle-channel', channelId, enabled, expectedRevision })
const remove = (channelId: string, expectedRevision: number) =>
  ({ action: 'remove-cli-channel', channelId, expectedRevision })

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'shiloh-cli-inventory-'))
  const config = path.join(directory, 'host.json')
  const deviceConfig = path.join(directory, 'devices.json')
  const isolatedRoot = path.join(directory, 'isolated')
  const db = await openDatabase(':memory:')
  const signal = new AbortController().signal
  const env = { SHILOH_HOST_CLI_CONFIG: config, SHILOH_ISOLATED_CLI_ROOT: isolatedRoot }
  const allowsText = (value: string) => !value.includes('configured-example-secret')
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'root', agentId: 'hub' })
  await auth.bootstrap()
  for (const userId of ['alice', 'bob', 'member']) {
    const scope = [auth.rootScope.tenantId, auth.rootScope.ownerUserId, auth.rootScope.actorUserId]
    await db.execute('INSERT INTO platform_users (tenant_id,owner_user_id,actor_user_id,user_id,user_role,policy_revision,grant_generation) ' +
      'VALUES (?,?,?,?,?,1,1)', [...scope, userId, userId === 'member' ? 'member' : 'owner'])
    await db.execute("INSERT INTO identity_bindings (tenant_id,owner_user_id,actor_user_id,binding_id,user_id,binding_kind,disabled_ms) " +
      "VALUES (?,?,?,?,?,'console',0)", [...scope, 'console:' + userId, userId])
  }

  const review = { workspaceId: 'remote-review', profileId: 'configured-example-secret', adapter: 'codex', sessionId }
  const runWrite = { workspaceId: 'run-workspace', profileId: 'run-profile', adapter: 'dsh', sessionId,
    allowWrite: true, worktreeId: 'private-worktree', runId: 'private-run', childId: 'private-child' }
  await writeFile(deviceConfig, JSON.stringify({ devices: [
    { deviceId: staticDeviceId, tokenSha256: hash(token), name: '/private/device-name', workspaces: [review, runWrite] },
    ...[[ownerDesktop, 'root-review'], [aliceDesktop, 'alice-review'], [statusOnlyDesktop, 'status-only-review']].map(([deviceId, workspaceId]) =>
      ({ deviceId, enrolled: true, workspaces: [{ ...review, workspaceId, profileId: 'paired-review' }] })),
  ] }), { mode: 0o600 })
  const devices = createPlatformDevices({ db, scope: auth.rootScope, signal, allowsText, allowInsecureHttp: true,
    env: { SHILOH_WORKFLOW_DEVICES_CONFIG: deviceConfig }, async complete() { assert.fail('Inventory dispatched a workflow') } })
  await devices.initializeControls(deviceId)
  const pool = new AccountPoolRepository(db)
  const sockets = new Set<WebSocket>()
  const servers: ReturnType<typeof createServer>[] = []
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await devices.close()
    for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()))
    await db.close()
    await rm(directory, { recursive: true, force: true })
  })

  async function inventory(userId = 'root') {
    const authority = auth.forUser(userId)
    const actor = await authority.authenticatedOwner('console', 'session-' + userId, signal)
    const cli = createPlatformCli({ actor, rootOwnerUserId: auth.rootScope.ownerUserId, deviceId, env, allowsText,
      hostEnabled: devices.hostEnabled, async inspectAgySlot() { assert.fail('Inventory probed a native executable') } },
    { async run() { assert.fail('Inventory invoked a native executable') } })
    const view = createPlatformCliInventory({ db, actor, rootScope: auth.rootScope, pool, cli,
      devices: devices.forActor(actor), deviceId, allowsText })
    const authorize = async (tx: SqlExecutor) => {
      try { await authority.assertCurrent(tx, actor) } catch { throw new AgentConsoleError('forbidden') }
    }
    return { ...view, authorize, change: (body: unknown) => view.change(body, authorize), guardedChange: view.change, actor }
  }

  async function hostPolicy(version = 'codex-cli 1.2.3') {
    await writeFile(config, JSON.stringify({ workspaces: [{ workspaceId: 'host-review', root: path.join(directory, 'missing-repository'),
      worktreeDirectory: path.join(directory, 'worktrees'), modelEgress: true, profiles: {
        codex: { executable: path.join(directory, nativeName('codex')), sha256: 'a'.repeat(64), version,
          readOnly: true, controlledWrite: true },
        agy: { executable: path.join(directory, nativeName('agy')), sha256: 'b'.repeat(64), version: '/private/agy-version',
          readOnly: false, controlledWrite: true, restrictedMode: 'controlled_write' },
      } }] }), { mode: 0o600 })
  }

  async function isolateAlice() {
    await db.execute("INSERT INTO resource_acl (tenant_id,owner_user_id,actor_user_id,resource_kind,resource_id,user_id,permissions_json,revision_no) " +
      "VALUES (?,?,?,'device',?,'alice','[\"execute\"]',1)", ['tenant', 'root', 'root', deviceId])
    await mkdir(isolatedRoot, { mode: 0o700 })
    const home = path.join(isolatedRoot, hash(JSON.stringify(['tenant', 'alice'])))
    await mkdir(home, { mode: 0o700 })
    for (const name of ['bin', 'home', 'workspaces']) await mkdir(path.join(home, name), { mode: 0o700 })
    const executable = path.join(home, 'bin', nativeName('codex'))
    await writeFile(executable, 'synthetic executable pin', { mode: 0o700 })
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ workspaces: [{
      workspaceId: 'alice-isolated', root: path.join(home, 'workspaces', 'missing-repository'), modelEgress: true,
      profiles: { codex: { executable, sha256: 'a'.repeat(64), version: '1.2.3', readOnly: true } },
    }] }), { mode: 0o600 })
  }

  async function pair(id: string, userId: string, preauthorized = false) {
    const record: EnrollmentRecord = { deviceId: id, name: 'Paired desktop', platform: 'linux', kind: 'Desktop',
      tokenSha256: hash(token + id), createdAt: Date.now() - 1000, expiresAt: Date.now() + 60000,
      preauthorized, status: 'approved' }
    const store = pairedDeviceStore(db, auth.forUser(userId).scope)
    await db.transaction(tx => store.insert(tx, record))
    devices.addPaired(record, preauthorized, userId)
    return async () => db.transaction(tx => store.update(tx, { ...record, status: 'revoked' }))
  }

  async function startTransport() {
    const server = createServer()
    servers.push(server)
    devices.attachToHttpServer(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address === 'object')
    return async (capabilities: string[]) => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/devices/v2`)
      sockets.add(socket)
      await once(socket, 'open')
      const welcomed = once(socket, 'message')
      socket.send(JSON.stringify({ type: 'hello', versions: [2], deviceId: staticDeviceId, token,
        capabilities: capabilities.map(id => ({ id, riskTier: 'L2_CONFIRM_REQUIRED' })) }))
      const [raw] = await welcomed
      assert.equal(JSON.parse(String(raw)).type, 'welcome')
      return async () => {
        const closed = once(socket, 'close')
        socket.close()
        await closed
        sockets.delete(socket)
      }
    }
  }

  return { db, auth, pool, directory, devices, inventory, hostPolicy, isolateAlice, pair, startTransport }
}

test('CLI inventory reports bounded policy metadata and omits secrets and run grants', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  const view = await fx.inventory()
  assert.equal((await view.snapshot()).cliHostStatus, 'host_config_missing')
  await fx.hostPolicy()
  const first = await view.snapshot()
  const codex = first.cliInventory.find(row => row.source === 'host' && row.adapter === 'codex')
  const agy = first.cliInventory.find(row => row.adapter === 'agy')
  const remote = first.cliInventory.find(row => row.source === 'static-device')
  assert(codex && agy && remote)
  assert.equal(first.cliHostStatus, undefined)
  assert.equal(first.cliInventory.length, 3)
  assert.equal(codex.version, 'codex-cli 1.2.3')
  assert.deepEqual(codex.permissions, { readOnly: true, controlledWrite: true })
  assert.equal(codex.busy, null)
  assert.equal(codex.workflowReady, null)
  assert.equal(agy.version, undefined)
  assert.equal(agy.canBind, false)
  assert.equal(agy.blockedReason, 'profile_not_approved')
  assert.equal(remote.deviceLabel, staticDeviceId)
  assert.equal(remote.profileLabel, 'codex')
  assert.equal(remote.blockedReason, 'device_offline')
  assert.equal(remote.busy, null)
  assert.deepEqual((await view.snapshot()).cliInventory, first.cliInventory)
  const json = JSON.stringify(first)
  for (const secret of [fx.directory, '/private/', sessionId, 'private-worktree', 'private-child', 'private-run',
    'configured-example-secret', 'a'.repeat(64), hash(token)]) assert(!json.includes(secret), secret)
  await assert.rejects(view.change({ ...add(codex.bindingId, true), deviceId }), { code: 'invalid_request' })
  await assert.rejects(view.change({ ...add(codex.bindingId, true), expectedRevision: 1 }), { code: 'invalid_request' })
  await assert.rejects(view.change({ ...add(codex.bindingId, true), weight: 101 }), { code: 'invalid_request' })
  await assert.rejects(view.change(add(agy.bindingId, false)), { code: 'forbidden' })
  await assert.rejects(view.change(add('unknown-binding', false)), { code: 'not_found' })
})

test('managed CLI changes persist with CAS and roll back on stale policy or authorization', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  await fx.hostPolicy()
  const view = await fx.inventory()
  const binding = (await view.snapshot()).cliInventory.find(row => row.source === 'host' && row.adapter === 'codex')
  assert(binding)
  await fx.pool.saveChannel(fx.auth.rootScope, { channelId: 'configured-cli', track: 'cli', provider: 'codex',
    deviceId, profileId: 'legacy', enabled: true, weight: 1, priority: 0 })
  let checks = 0
  await assert.rejects(view.guardedChange(add(binding.bindingId, true), async tx => {
    await view.authorize(tx)
    if (++checks > 1) throw new AgentConsoleError('forbidden')
  }), { code: 'forbidden' })
  assert.deepEqual((await view.snapshot()).channels, [])
  const created = await view.change(add(binding.bindingId, true))
  assert.match(created.channelId, /^cli-v1:/u)
  assert.equal(created.revision, 1)
  await assert.rejects(view.change(add(binding.bindingId, true)), { code: 'conflict' })
  const route = { action: 'channel-route', channelId: created.channelId, priority: 4, weight: 100, expectedRevision: 1 }
  const race = await Promise.allSettled([view.change(route), view.change(toggle(created.channelId, 1, false))])
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1)
  const discarded = race.find(result => result.status === 'rejected')
  assert.equal(discarded?.reason.code, 'conflict')
  const before = (await (await fx.inventory()).snapshot()).channels[0]
  assert(before)
  assert.equal(before.revision, 2)
  assert.equal(before.source, 'web')
  assert.equal(before.bindingAvailable, true)
  await fx.hostPolicy('codex-cli 1.2.4')
  const projected = (await view.snapshot()).channels[0]
  assert.equal(projected?.bindingAvailable, false)
  assert.equal(projected?.enabled, before.enabled)
  await assert.rejects(view.change(toggle(created.channelId, 2, true)), { code: 'forbidden' })
  assert.equal((await view.snapshot()).channels[0]?.revision, 2)
  const disabled = await view.change(toggle(created.channelId, 2, false))
  assert.equal(disabled.revision, 3)
  const deleted = await view.change(remove(created.channelId, 3))
  assert.equal(deleted.revision, 4)
  assert.deepEqual((await view.snapshot()).channels, [])
  assert.deepEqual((await fx.pool.snapshot(fx.auth.rootScope)).channels.map(item => item.channelId), ['configured-cli'])
})

test('offline devices can be registered disabled and need current workflow readiness to enable', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  const owner = await fx.inventory()
  const remote = (await owner.snapshot()).cliInventory.find(row => row.deviceId === staticDeviceId)
  assert(remote?.canBind)
  await assert.rejects(owner.change(add(remote.bindingId, true)), { code: 'conflict' })
  const created = await owner.change(add(remote.bindingId, false))
  const connect = await fx.startTransport()
  const closeStatus = await connect(['device.status'])
  const statusOnly = (await owner.snapshot()).cliInventory.find(row => row.deviceId === staticDeviceId)
  assert.equal(statusOnly?.online, true)
  assert.equal(statusOnly?.workflowReady, false)
  await assert.rejects(owner.change(toggle(created.channelId, 1, true)), { code: 'conflict' })
  await closeStatus()
  const closeReady = await connect(['cli.workflow.v1', 'cli.turn.v1', 'cli.interrupt.v1', 'task.receipt'])
  assert.equal((await owner.snapshot()).cliInventory.find(row => row.deviceId === staticDeviceId)?.workflowReady, true)
  assert.equal((await owner.change(toggle(created.channelId, 1, true))).revision, 2)
  await closeReady()
  const channel = (await owner.snapshot()).channels[0]
  assert.equal(channel?.bindingAvailable, false)
  assert.equal(channel?.canToggle, true)
  await assert.rejects(owner.change(toggle(created.channelId, 2, true)), { code: 'conflict' })
  const devices = fx.devices.forActor(owner.actor)
  await devices.setStaticEnabled(staticDeviceId, false, owner.authorize)
  assert.equal((await owner.snapshot()).cliInventory.find(row => row.deviceId === staticDeviceId)?.blockedReason, 'device_disabled')
  assert.equal((await owner.change(toggle(created.channelId, 2, false))).revision, 3)
})

test('personal CLI registrations stay scoped even among owners and on the installation owner partition', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  await fx.hostPolicy()
  await fx.isolateAlice()
  const revokeRoot = await fx.pair(ownerDesktop, 'root')
  await fx.pair(aliceDesktop, 'alice')
  await fx.pair(statusOnlyDesktop, 'bob', true)
  const [root, alice, bob, member] = await Promise.all(['root', 'alice', 'bob', 'member'].map(userId => fx.inventory(userId)))
  assert(root && alice && bob && member)
  const rootRows = (await root.snapshot()).cliInventory
  const aliceRows = (await alice.snapshot()).cliInventory
  const bobRows = (await bob.snapshot()).cliInventory
  const rootTarget = rootRows.find(row => row.deviceId === ownerDesktop)
  const aliceTarget = aliceRows.find(row => row.deviceId === aliceDesktop)
  const compartment = aliceRows.find(row => row.source === 'isolated-host')
  const shared = aliceRows.find(row => row.source === 'static-device')
  assert(rootTarget && aliceTarget && compartment && shared)
  assert(!rootRows.some(row => row.deviceId === aliceDesktop || row.source === 'isolated-host'))
  assert(!aliceRows.some(row => row.deviceId === ownerDesktop || row.source === 'host'))
  assert.deepEqual(bobRows.map(row => row.deviceId), [staticDeviceId])
  const rootEntry = await root.change(add(rootTarget.bindingId, false))
  const aliceEntry = await alice.change(add(aliceTarget.bindingId, false))
  const isolatedEntry = await alice.change(add(compartment.bindingId, true))
  const sharedEntry = await alice.change(add(shared.bindingId, false))
  assert.deepEqual((await root.snapshot()).channels.map(row => row.channelId).sort(), [rootEntry.channelId, sharedEntry.channelId].sort())
  assert.deepEqual((await bob.snapshot()).channels.map(row => row.channelId), [sharedEntry.channelId])
  assert.deepEqual((await alice.snapshot()).channels.map(row => row.channelId).sort(),
    [sharedEntry.channelId, aliceEntry.channelId, isolatedEntry.channelId].sort())
  assert.deepEqual((await member.snapshot()), { cliInventory: [], channels: [] })
  await assert.rejects(member.change(add(shared.bindingId, false)), { code: 'forbidden' })
  await assert.rejects(bob.change(add(rootTarget.bindingId, false)), { code: 'not_found' })
  await assert.rejects(bob.change(remove(rootEntry.channelId, rootEntry.revision)), { code: 'not_found' })
  const aliceDoc = await new ScopedDocuments(fx.db, alice.actor).read<unknown[]>('cli-channel-bindings', 'channels')
  assert.equal(aliceDoc?.value.length, 2)
  await revokeRoot()
  assert(!((await root.snapshot()).cliInventory.some(row => row.deviceId === ownerDesktop)))
  await assert.rejects(root.change(toggle(rootEntry.channelId, 1, true)), { code: 'forbidden' })
  assert.equal((await root.change(remove(rootEntry.channelId, 1))).revision, 2)
  await fx.db.execute("UPDATE platform_users SET user_role='member',policy_revision=policy_revision+1 WHERE tenant_id=? AND owner_user_id=? AND user_id=?",
    ['tenant', 'root', 'alice'])
  await assert.rejects(alice.change(remove(aliceEntry.channelId, 1)), { code: 'forbidden' })
  assert.deepEqual((await (await fx.inventory('alice')).snapshot()).channels, [])
})
