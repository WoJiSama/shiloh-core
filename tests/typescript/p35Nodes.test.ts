import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createPlatformNodeOperations } from '../../apps/server/bootstrap/platformNodeOperations.js'
import { platformEnrollment } from '../../apps/server/bootstrap/platformEnrollment.js'
import type { createPlatformDevices } from '../../apps/server/bootstrap/platformDevices.js'
import type { SshTransport } from '../../apps/server/bootstrap/pinnedSsh.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const keypair = generateKeyPairSync('ed25519')
const privateKey = keypair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = keypair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
const hostKey = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), publicKey])
const target = { host: '192.0.2.1', port: 22, user: 'fixture', hostKey: 'ssh-ed25519 ' + hostKey.toString('base64'),
  fingerprint: 'SHA256:' + createHash('sha256').update(hostKey).digest('base64').replace(/=+$/u, '') }
const owner = { tenantId: 'native', ownerUserId: 'owner', agentId: 'agent' }
const emptyDevices = { nodesList: () => ({ sshReady: false, upgradeReady: false, nodes: [] }) }

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(await realpath(process.cwd()), '.shiloh-node-test-'))
  const directory = path.join(root, 'state')
  const keyFile = path.join(root, 'master')
  await mkdir(directory, { mode: 0o700 })
  await writeFile(keyFile, Buffer.alloc(32, 0xab), { mode: 0o600 })
  const db = await openDatabase(':memory:')
  t.after(async () => { await db.close(); await rm(root, { force: true, recursive: true }) })
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, owner)
  await auth.bootstrap()
  const env = { SHILOH_SSH_VAULT_KEY_FILE: keyFile }
  return { root, directory, db, auth, env, scope: auth.scope, signal: new AbortController().signal }
}

test('standard host SSH operations persist scoped receipts, consume one approval and seal credentials', async t => {
  const fx = await fixture(t)
  const calls: string[] = []
  const transport: SshTransport = async (server, key, op) => {
    assert.equal(server.fingerprint, target.fingerprint)
    assert.equal(key.toString(), privateKey)
    calls.push(op.kind)
    return { status: 'succeeded', output: op.kind === 'status' ? 'healthy' : 'safe result' }
  }
  const service = createPlatformNodeOperations({ ...fx, devices: emptyDevices, transport })
  await assert.rejects(service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: false }))
  const added = await service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: true })
  assert.ok('deviceId' in added)
  const deviceId = added.deviceId
  assert.ok(deviceId)
  assert.equal((await service.list()).sshReady, true)
  assert.equal((await service.list()).nodes.find(node => 'fingerprint' in node)?.fingerprint, target.fingerprint)
  assert.deepEqual(await service.action({ action: 'status', deviceId }), { status: 'succeeded', output: 'healthy' })
  await assert.rejects(service.action({ action: 'request', deviceId, operation: 'exec', command: 'arbitrary argument' }))
  const requested = await service.action({ action: 'request', deviceId, operation: 'exec' })
  assert.ok('taskId' in requested && 'approvalId' in requested)
  assert.deepEqual(calls, ['status'])
  const approval = { action: 'approve', deviceId, taskId: requested.taskId, approvalId: requested.approvalId }
  const concurrent = await Promise.allSettled([service.action(approval), service.action(approval)])
  assert.equal(concurrent.filter(item => item.status === 'fulfilled').length, 1)
  assert.deepEqual(calls, ['status', 'exec'])
  const rows = await fx.db.query<Record<string, unknown>>('SELECT * FROM node_operations')
  assert.match(JSON.stringify(rows), /approved/u)
  assert.doesNotMatch(JSON.stringify(rows), /192\.0\.2\.1|PRIVATE KEY/u)
  const sealed = path.join(fx.directory, 'ssh-private-v1', deviceId + '.sealed')
  assert.equal((await readFile(sealed)).includes(Buffer.from(privateKey)), false)
  const outsider = createPlatformNodeOperations({ ...fx, scope: { ...fx.scope, ownerUserId: 'nonowner' }, devices: emptyDevices, transport })
  assert.equal((await outsider.list()).nodes.length, 0)
  await assert.rejects(outsider.action({ action: 'status', deviceId }))
  assert.deepEqual(await service.action({ action: 'erase', deviceId }), { status: 'retired' })
  assert.deepEqual(await readdir(path.dirname(sealed)), [])
})

test('new SSH vaults separate physical directories by tenant and user', async t => {
  const fx = await fixture(t)
  const transport: SshTransport = async () => ({ status: 'succeeded', output: 'ok' })
  for (const [tenantId,ownerUserId] of [['one','alex'],['one','kim'],['two','alex']] as const) {
    const auth = new PlatformAuthority(fx.db,{tenantId,ownerUserId,agentId:'agent'})
    await auth.bootstrap()
    const service = createPlatformNodeOperations({ ...fx, scope:auth.scope, rootOwnerUserId:'root', devices:emptyDevices, transport })
    const added = await service.action({ action:'add', name:'fixture', target, privateKey, confirmed:true })
    assert.ok('deviceId' in added && added.deviceId)
    const partition = sha(JSON.stringify([tenantId,ownerUserId]))
    const vault = path.join(fx.directory, 'ssh-private-v1-' + partition)
    assert.deepEqual(await readdir(vault), [added.deviceId + '.sealed'])
    assert.equal((await service.action({action:'status',deviceId:added.deviceId})).status,'succeeded')
  }
  assert.equal((await readdir(fx.directory)).length,3)
})

test('unknown SFTP writes freeze repeat execution and only a matching bounded read reconciles', async t => {
  const fx = await fixture(t)
  const calls: string[] = []
  const transport: SshTransport = async (_server, _key, op) => {
    calls.push(op.kind)
    return op.kind === 'sftp_file_write' ? { status: 'unknown' } : { status: 'succeeded', output: 'fixture file' }
  }
  const service = createPlatformNodeOperations({ ...fx, devices: emptyDevices, transport })
  const added = await service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: true })
  assert.ok('deviceId' in added && added.deviceId)
  const deviceId = added.deviceId
  const requested = await service.action({ action: 'request', deviceId, operation: 'sftp_file_write', path: 'scratch/fixture.txt', content: 'fixture file' })
  assert.ok('taskId' in requested && 'approvalId' in requested)
  const approval = { action: 'approve', deviceId, taskId: requested.taskId, approvalId: requested.approvalId }
  assert.deepEqual(await service.action(approval), { status: 'unknown' })
  await assert.rejects(service.action(approval))
  assert.doesNotMatch(JSON.stringify(await fx.db.query('SELECT payload_json FROM node_operations')), /fixture file/u)
  const current = (await service.list()).nodes[0]
  assert.ok(current && 'unknown' in current && current.unknown)
  assert.deepEqual(await service.action({ action: 'reconcile', deviceId, taskId: current.unknown.taskId, executionId: current.unknown.executionId }),
    { status: 'succeeded' })
  assert.deepEqual(calls, ['sftp_file_write', 'sftp_file_read'])
})

test('headless upgrade uses a signed artifact and the exact invitation-linked online identity', async t => {
  const fx = await fixture(t)
  const hub = 'https://hub.example.invalid'
  const origin = new URL(hub)
  const paired = new Map<string, { online: boolean; capabilities: {id: string; riskTier: 'L0_READ'}[] }>()
  const devices = {
    secure: () => true,
    isStatic: () => false,
    addPaired(device: { deviceId: string }, statusOnly: boolean) {
      assert.equal(statusOnly, true)
      paired.set(device.deviceId, { online: false, capabilities: [] })
    },
    removePaired(deviceId: string) { paired.delete(deviceId) },
    nodesList: () => ({ sshReady: false, upgradeReady: false, nodes: [...paired].map(([deviceId, row]) => ({ deviceId, ...row })) }),
  }
  const enrollment = await platformEnrollment({ db: fx.db, auth: fx.auth,
    devices: devices as unknown as ReturnType<typeof createPlatformDevices>,
    selfId: 'hub-self', current: () => true, publicOrigin: hub })
  const temp = await enrollment.issueUpgrade()
  await enrollment.revokeUpgrade(temp.invitationId)
  assert.equal(await enrollment.upgradeStatus(temp.invitationId), 'revoked')
  const source = 'example/shiloh'
  const commit = 'a'.repeat(40)
  const version = '3.5.0'
  const artifact = Buffer.from('local synthetic fixture')
  const manifest = Buffer.from(JSON.stringify({ format: 1, channel: 'headless-daemon', platform: 'linux',
    artifact: 'headless.mjs', version, source, commit, size: artifact.length, sha256: sha(artifact) }))
  const release = path.join(fx.root, 'release')
  await mkdir(release)
  await writeFile(path.join(release, 'manifest.json'), manifest)
  await writeFile(path.join(release, 'manifest.sig'), sign(null, manifest, keypair.privateKey).toString('base64'))
  await writeFile(path.join(release, 'headless.mjs'), artifact)
  const env = { ...fx.env, SHILOH_HEADLESS_RELEASE_DIR: release, SHILOH_HEADLESS_RELEASE_PUBLIC_KEY: publicKey.toString('base64'),
    SHILOH_HEADLESS_RELEASE_VERSION: version, SHILOH_HEADLESS_RELEASE_SOURCE: source, SHILOH_HEADLESS_RELEASE_COMMIT: commit }
  const transport: SshTransport = async (_server, _key, op) => {
    assert.equal(op.kind, 'install')
    if (op.kind !== 'install') return { status: 'failed' }
    assert.deepEqual(op.artifact, artifact)
    const { invitationId, secret } = JSON.parse(Buffer.from(op.bundle, 'base64url').toString('utf8'))
    const enrolled = await enrollment.receive('/device/v2/enroll', { headers: { host: origin.host } } as IncomingMessage,
      { invitationId, secret, name: 'fixture Linux', platform: 'linux', tokenSha256: sha('synthetic token') })
    assert.ok(enrolled && typeof enrolled === 'object' && 'deviceId' in enrolled && typeof enrolled.deviceId === 'string')
    paired.set(enrolled.deviceId, { online: true, capabilities: [{ id: 'device.status', riskTier: 'L0_READ' }, { id: 'task.receipt', riskTier: 'L0_READ' }] })
    return { status: 'succeeded' }
  }
  const service = createPlatformNodeOperations({ ...fx, env, enrollment, devices: emptyDevices, transport })
  assert.equal((await service.list()).upgradeReady, true)
  const added = await service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: true })
  assert.ok('deviceId' in added && added.deviceId)
  const deviceId = added.deviceId
  const requested = await service.action({ action: 'request', deviceId, operation: 'upgrade' })
  assert.ok('taskId' in requested && 'approvalId' in requested)
  assert.deepEqual(await service.action({ action: 'approve', deviceId, taskId: requested.taskId, approvalId: requested.approvalId }), { status: 'succeeded' })
  assert.equal((await service.list()).nodes.find(node => 'upgrade' in node)?.upgrade, 'online')
  assert.deepEqual(await service.action({ action: 'erase', deviceId }), { status: 'headless-daemon' })
  assert.equal(paired.size, 1)
})
