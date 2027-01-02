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
import type { SqlExecutor, TransactionOptions } from '../../packages/core/contracts/persistence.js'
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

test('a pending SFTP write with a lost body expires once and can be submitted again', async t => {
  const fx = await fixture(t)
  const writes: string[] = []
  const transport: SshTransport = async (_server, _key, op) => {
    if (op.kind === 'sftp_file_write') writes.push(op.content)
    return { status: 'succeeded' }
  }
  const options = { ...fx, devices: emptyDevices, transport }
  const service = createPlatformNodeOperations(options)
  const added = await service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: true })
  assert.ok('deviceId' in added && added.deviceId)
  const deviceId = added.deviceId
  const write = { action: 'request', deviceId, operation: 'sftp_file_write', path: 'scratch/fixture.txt' }
  const transaction = fx.db.transaction.bind(fx.db)
  const observeCommit = t.mock.method(fx.db, 'transaction', async <T>(run: (tx: SqlExecutor) => Promise<T>, settings?: TransactionOptions) => {
    const result = await transaction(run, settings)
    if (result && typeof result === 'object' && 'status' in result && result.status === 'pending') {
      const node = (await service.list()).nodes[0]
      assert.equal(node?.transport === 'ssh' && node.pending?.contentSha256, sha('first write body'))
    }
    return result
  })
  const requested = await service.action({ ...write, content: 'first write body' })
  observeCommit.mock.restore()
  assert.ok('taskId' in requested && 'approvalId' in requested)
  const approval = { action: 'approve', deviceId, taskId: requested.taskId, approvalId: requested.approvalId }
  const rebuilt = createPlatformNodeOperations(options)
  const [first, second] = await Promise.all([rebuilt.list(), rebuilt.list()])
  for (const { nodes: [node] } of [first, second]) {
    assert.equal(node?.transport === 'ssh' && node.fileWriteApprovalExpired, true)
    assert.equal(node?.transport === 'ssh' && node.pending, undefined)
  }
  await assert.rejects(rebuilt.action(approval), { code: 'conflict' })

  const next = await rebuilt.action({ ...write, content: 'second write body' })
  assert.ok('taskId' in next && 'approvalId' in next)
  const restarted = createPlatformNodeOperations(options)
  await assert.rejects(restarted.action({ ...approval, taskId: next.taskId, approvalId: next.approvalId }), { code: 'conflict' })
  assert.deepEqual(writes, [])
  const rows = await fx.db.query<{ record_id: string; state_code: string; payload_json: string }>('SELECT record_id,state_code,payload_json FROM node_operations')
  const idle = rows.find(row => row.record_id === deviceId)
  assert.equal(idle?.state_code, 'idle')
  assert.equal(JSON.parse(idle.payload_json).fileWriteApprovalExpired, true)
  const expired = rows.filter(row => row.state_code === 'receipt').map(row => JSON.parse(row.payload_json))
    .filter(receipt => receipt.action === 'expired')
  assert.deepEqual(expired.map(receipt => receipt.taskId).sort(), [requested.taskId, next.taskId].sort())
  assert.doesNotMatch(JSON.stringify(rows), /first write body|second write body/u)

  const replacement = await restarted.action({ ...write, content: 'replacement write body' })
  assert.ok('taskId' in replacement && 'approvalId' in replacement)
  const node = (await restarted.list()).nodes[0]
  assert.equal(node?.transport === 'ssh' && node.fileWriteApprovalExpired, undefined)
  assert.deepEqual(await restarted.action({ ...approval, taskId: replacement.taskId, approvalId: replacement.approvalId }), { status: 'succeeded' })
  assert.deepEqual(writes, ['replacement write body'])
})

test('missing SFTP write content leaves running and uncertain executions intact', async t => {
  const fx = await fixture(t)
  const transport: SshTransport = async () => assert.fail('recovery must never run the SSH operation')
  const options = { ...fx, devices: emptyDevices, transport }
  const service = createPlatformNodeOperations(options)
  const added = await service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: true })
  assert.ok('deviceId' in added && typeof added.deviceId === 'string')
  const { deviceId } = added
  const requested = await service.action({ action: 'request', deviceId, operation: 'sftp_file_write', path: 'scratch/fixture.txt', content: 'fixture text' })
  assert.ok('taskId' in requested && 'approvalId' in requested)
  const readState = () => fx.db.one<{ state_code: string; revision_no: number; payload_json: string }>(
    'SELECT state_code,revision_no,payload_json FROM node_operations WHERE record_id=?', [deviceId])
  const staged = await readState()
  assert(staged)
  const executionId = 'fixture-execution'
  const payload = JSON.stringify({ ...JSON.parse(staged.payload_json), executionId })
  const restarted = createPlatformNodeOperations(options)
  for (const status of ['running', 'reconciling', 'unknown', 'quarantined']) {
    await fx.db.execute('UPDATE node_operations SET state_code=?,revision_no=revision_no+1,payload_json=? WHERE record_id=?',
      [status, payload, deviceId])
    const before = await readState()
    const node = (await restarted.list()).nodes[0]
    assert.ok(node?.transport === 'ssh')
    assert.equal(node.status, status === 'running' ? 'running' : 'unknown')
    assert.equal(node.fileWriteApprovalExpired, undefined)
    await assert.rejects(restarted.action({ action: 'approve', deviceId, taskId: requested.taskId, approvalId: requested.approvalId }), { code: 'conflict' })
    assert.deepEqual(await readState(), before)
  }
  assert.equal(await fx.db.one("SELECT record_id FROM node_operations WHERE state_code='receipt' AND payload_json LIKE '%\"expired\"%'"), undefined)
})

test('unknown SFTP writes freeze repeat execution and only a matching bounded read reconciles', async t => {
  const fx = await fixture(t)
  const calls: string[] = []
  const transport: SshTransport = async (_server, _key, op) => {
    calls.push(op.kind)
    return op.kind === 'sftp_file_write' ? { status: 'unknown' } : { status: 'succeeded', output: 'fixture file' }
  }
  const options = { ...fx, devices: emptyDevices, transport }
  const service = createPlatformNodeOperations(options)
  const added = await service.action({ action: 'add', name: 'fixture', target, privateKey, confirmed: true })
  assert.ok('deviceId' in added && added.deviceId)
  const deviceId = added.deviceId
  const requested = await service.action({ action: 'request', deviceId, operation: 'sftp_file_write', path: 'scratch/fixture.txt', content: 'fixture file' })
  assert.ok('taskId' in requested && 'approvalId' in requested)
  const approval = { action: 'approve', deviceId, taskId: requested.taskId, approvalId: requested.approvalId }
  assert.deepEqual(await service.action(approval), { status: 'unknown' })
  const restarted = createPlatformNodeOperations(options)
  await assert.rejects(restarted.action(approval))
  assert.doesNotMatch(JSON.stringify(await fx.db.query('SELECT payload_json FROM node_operations')), /fixture file/u)
  const current = (await restarted.list()).nodes[0]
  assert.ok(current && 'unknown' in current && current.unknown)
  assert.deepEqual(await restarted.action({ action: 'reconcile', deviceId, taskId: current.unknown.taskId, executionId: current.unknown.executionId }),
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
  const openEnrollment = () => platformEnrollment({ db: fx.db, auth: fx.auth,
    devices: devices as unknown as ReturnType<typeof createPlatformDevices>,
    selfId: 'hub-self', current: () => true, publicOrigin: hub })
  const enrollment = await openEnrollment()
  const tickets = () => fx.db.query("SELECT document_id FROM platform_documents WHERE document_kind='enrollment_ticket'")
  await fx.db.execute("CREATE TRIGGER fixture_reject_upgrade BEFORE INSERT ON node_operations WHEN NEW.state_code='upgrade_issued' BEGIN SELECT RAISE(ABORT,'fixture upgrade failure'); END")
  await assert.rejects(enrollment.issueUpgrade(), { message: 'fixture upgrade failure' })
  assert.deepEqual(await tickets(), [])
  await fx.db.execute('DROP TRIGGER fixture_reject_upgrade')

  const temp = await enrollment.issueUpgrade()
  const restarted = await openEnrollment()
  assert.equal(await restarted.upgradeStatus(temp.invitationId), 'pending')
  await restarted.revokeUpgrade(temp.invitationId)
  assert.equal(await enrollment.upgradeStatus(temp.invitationId), 'revoked')
  assert.deepEqual(await tickets(), [])
  const discarded = JSON.parse(Buffer.from(temp.bundle, 'base64url').toString('utf8'))
  const claim = (service: typeof enrollment, invitationId: string, secret: string) =>
    service.receive('/device/v2/enroll', { headers: { host: origin.host } } as IncomingMessage,
      { invitationId, secret, name: 'fixture Linux', platform: 'linux', tokenSha256: sha('synthetic token') })
  await assert.rejects(claim(restarted, discarded.invitationId, discarded.secret), { code: 'forbidden' })

  const invalid = await enrollment.issueUpgrade()
  const invalidSecret = JSON.parse(Buffer.from(invalid.bundle, 'base64url').toString('utf8')).secret
  const ticketRow = await fx.db.one<{ payload_json: string }>("SELECT payload_json FROM platform_documents WHERE document_kind='enrollment_ticket' AND document_id=?",
    [invalid.invitationId])
  assert(ticketRow)
  const ticket = JSON.parse(ticketRow.payload_json)
  for (const change of [{ expiresAt: ticket.expiresAt + 1 }, { kind: 'Unknown' }, { kind: 'Desktop', preauthorized: false },
    { preauthorized: false }, { preauthorized: 'true' }, { upgrade: 'true' }]) {
    await fx.db.execute("UPDATE platform_documents SET payload_json=? WHERE document_kind='enrollment_ticket' AND document_id=?",
      [JSON.stringify({ ...ticket, ...change }), invalid.invitationId])
    assert.equal(await restarted.upgradeStatus(invalid.invitationId), 'expired')
    await assert.rejects(claim(restarted, invalid.invitationId, invalidSecret), { code: 'forbidden' })
  }
  await restarted.revokeUpgrade(invalid.invitationId)
  assert.deepEqual(await tickets(), [])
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
    assert.equal(await restarted.upgradeStatus(invitationId), 'pending')
    await fx.db.execute("CREATE TRIGGER fixture_reject_device BEFORE INSERT ON platform_devices BEGIN SELECT RAISE(ABORT,'fixture device failure'); END")
    await assert.rejects(claim(restarted, invitationId, secret), { message: 'fixture device failure' })
    assert.equal(await restarted.upgradeStatus(invitationId), 'pending')
    assert.equal((await tickets()).length, 1)
    assert.equal(paired.size, 0)
    await fx.db.execute('DROP TRIGGER fixture_reject_device')
    const enrolled = await claim(restarted, invitationId, secret)
    assert.ok(enrolled && typeof enrolled === 'object' && 'deviceId' in enrolled && typeof enrolled.deviceId === 'string')
    assert.deepEqual(await tickets(), [])
    await assert.rejects(claim(enrollment, invitationId, secret), { code: 'forbidden' })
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
