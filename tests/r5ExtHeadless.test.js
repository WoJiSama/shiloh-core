import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { importBilibiliHost } from './helpers/bilibiliQualitySource.mjs'
const { loadHeadlessRelease } = await importBilibiliHost('bootstrap/headlessRelease.js')
import { buildHeadlessArtifact, writeHeadlessRelease } from '../scripts/headless-release.mjs'

function fixtureDirectory(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'shiloh-headless-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function signingKey() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
  }
}

function release(t) {
  const directory = join(fixtureDirectory(t), 'release')
  const options = { directory, source: 'example/shiloh', commit: 'a'.repeat(40), version: '1.2.3', ...signingKey() }
  const manifest = writeHeadlessRelease(options)
  const env = {
    SHILOH_HEADLESS_RELEASE_DIR: directory,
    SHILOH_HEADLESS_RELEASE_PUBLIC_KEY: options.publicKey,
    SHILOH_HEADLESS_RELEASE_SOURCE: options.source,
    SHILOH_HEADLESS_RELEASE_COMMIT: options.commit,
    SHILOH_HEADLESS_RELEASE_VERSION: options.version,
  }
  return { directory, env, manifest, options }
}

const rejected = { message: 'Headless release unavailable' }

test('authenticates the deterministic artifact from an immutable release directory', t => {
  const { directory, env, manifest, options } = release(t)
  assert.deepEqual(readdirSync(directory).sort(), ['headless.mjs', 'manifest.json', 'manifest.sig'])
  const { artifact, sha256 } = loadHeadlessRelease(env)
  assert.deepEqual(artifact, buildHeadlessArtifact())
  assert.equal(sha256, manifest.sha256)
  assert.equal(artifact.length, manifest.size)
  assert.ok(artifact.length <= 2 * 1024 * 1024)
  assert.throws(() => writeHeadlessRelease(options), { code: 'EEXIST' })
  assert.throws(() => writeHeadlessRelease({ ...options, publicKey: signingKey().publicKey }), /pinned Ed25519/u)
})

test('rejects bad pins, unsafe paths, altered bytes and signed noncanonical manifests', t => {
  const { directory, env, manifest, options } = release(t)
  for (const [key, value] of Object.entries({
    SHILOH_HEADLESS_RELEASE_DIR: 'relative/release',
    SHILOH_HEADLESS_RELEASE_PUBLIC_KEY: signingKey().publicKey,
    SHILOH_HEADLESS_RELEASE_SOURCE: 'other/shiloh',
    SHILOH_HEADLESS_RELEASE_COMMIT: 'b'.repeat(40),
    SHILOH_HEADLESS_RELEASE_VERSION: '1.2.4',
  })) {
    assert.throws(() => loadHeadlessRelease({ ...env, [key]: value }), rejected)
    assert.throws(() => loadHeadlessRelease({ ...env, [key]: undefined }), rejected)
  }

  const artifactPath = join(directory, 'headless.mjs')
  const manifestPath = join(directory, 'manifest.json')
  const signaturePath = join(directory, 'manifest.sig')
  const artifact = readFileSync(artifactPath)
  const originalSignature = readFileSync(signaturePath, 'utf8')
  const changed = Buffer.from(artifact)
  changed[0] ^= 1
  writeFileSync(artifactPath, changed)
  assert.throws(() => loadHeadlessRelease(env), rejected)
  writeFileSync(artifactPath, artifact.subarray(0, -1))
  assert.throws(() => loadHeadlessRelease(env), rejected)
  writeFileSync(artifactPath, artifact)
  writeFileSync(signaturePath, originalSignature + '\n')
  assert.throws(() => loadHeadlessRelease(env), rejected)
  writeFileSync(signaturePath, randomBytes(64).toString('base64'))
  assert.throws(() => loadHeadlessRelease(env), rejected)

  const badManifests = [
    { ...manifest, artifact: '../headless.mjs' },
    { ...manifest, size: 2 * 1024 * 1024 + 1 },
    { ...manifest, channel: 'desktop' },
    { ...manifest, extra: true },
  ].map(value => JSON.stringify(value))
  badManifests.push(JSON.stringify(manifest, null, 2))
  for (const text of badManifests) {
    writeFileSync(manifestPath, text)
    writeFileSync(signaturePath, sign(null, Buffer.from(text), options.privateKey).toString('base64'))
    assert.throws(() => loadHeadlessRelease(env), rejected)
  }
})

test('rejects symlinks in the selected release path', { skip: process.platform === 'win32' }, t => {
  const { directory, env } = release(t)
  const outside = join(fixtureDirectory(t), 'outside')
  mkdirSync(outside)
  symlinkSync(directory, join(outside, 'linked'))
  assert.throws(() => loadHeadlessRelease({ ...env, SHILOH_HEADLESS_RELEASE_DIR: join(outside, 'linked') }), rejected)
  const artifact = join(directory, 'headless.mjs')
  const target = join(outside, 'headless.mjs')
  writeFileSync(target, readFileSync(artifact))
  rmSync(artifact)
  symlinkSync(target, artifact)
  assert.throws(() => loadHeadlessRelease(env), rejected)
})

test('loads the bundle as ESM in a directory containing only the artifact', t => {
  const directory = fixtureDirectory(t)
  const path = join(directory, 'headless.mjs')
  writeFileSync(path, buildHeadlessArtifact())
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const host = await import(${JSON.stringify(pathToFileURL(path).href)}); if (typeof host.runHost !== 'function') process.exitCode = 1`,
  ], { cwd: directory, env: { NODE_PATH: '' }, encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  assert.deepEqual(readdirSync(directory), ['headless.mjs'])
})

test('standalone Linux daemon enrolls from stdin and reconnects with stored identity', {
  skip: process.platform !== 'linux', timeout: 15000,
}, async t => {
  const directory = fixtureDirectory(t)
  const path = join(directory, 'headless.mjs')
  writeFileSync(path, buildHeadlessArtifact())
  const enrollmentBodies = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/device/v2/enroll') return res.writeHead(404).end()
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    enrollmentBodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.end(JSON.stringify({ deviceId: 'headless-test', status: 'approved', verificationCode: '123456' }))
  })
  const wss = new WebSocketServer({ server, path: '/ws/devices/v2' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate()
    await Promise.all([new Promise(resolve => wss.close(resolve)), new Promise(resolve => server.close(resolve))])
  })
  const invitation = {
    version: 2, hub: 'http://127.0.0.1:' + server.address().port,
    invitationId: 'headless-invite', secret: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 60_000,
  }
  const bundle = Buffer.from(JSON.stringify(invitation)).toString('base64url')
  const capabilities = ['device.status', 'task.receipt'].map(id => ({ id, riskTier: 'L0_READ' }))
  const job = {
    type: 'job', taskId: 'task-1', executionId: 'execution-1', workspaceId: 'workspace-1', profileId: 'profile-1',
    capability: 'device.status', expiresAt: Date.now() + 60_000, leaseGeneration: 1,
  }

  function start(args, state, input = '') {
    const child = spawn(process.execPath, [path, ...args], {
      cwd: directory, env: { NODE_PATH: '', XDG_STATE_HOME: join(directory, state) },
    })
    t.after(() => { if (child.exitCode === null) child.kill('SIGTERM') })
    child.stdin.end(input)
    child.stdout.resume()
    child.stderr.resume()
    return child
  }

  async function expectSession(connection, state) {
    const [socket] = await connection
    const receive = async () => {
      const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(4000) })
      return JSON.parse(raw.toString())
    }
    const identity = JSON.parse(readFileSync(join(directory, state, 'shiloh-host-agent', 'identity.json')))
    assert.deepEqual(await receive(), { type: 'hello', versions: [2], deviceId: 'headless-test', token: identity.token, capabilities })
    socket.send(JSON.stringify({ type: 'welcome', version: 2, capabilities }))
    socket.send(JSON.stringify({ ...job, capability: 'cli.resume', executionId: 'unrecognized' }))
    const receipt = receive()
    socket.send(JSON.stringify(job))
    assert.equal((await receipt).executionId, job.executionId)
  }

  const exitOnly = start(['--enroll-stdin', '--enroll-only'], 'state', bundle + '\n')
  assert.deepEqual(await once(exitOnly, 'exit'), [0, null])
  assert.equal(wss.clients.size, 0)
  const restarting = once(wss, 'connection', { signal: AbortSignal.timeout(4000) })
  const restart = start([], 'state')
  await expectSession(restarting, 'state')
  restart.kill('SIGTERM')
  assert.deepEqual(await once(restart, 'exit'), [0, null])

  const enrolling = once(wss, 'connection', { signal: AbortSignal.timeout(4000) })
  const direct = start(['--enroll-stdin'], 'direct-state', bundle)
  await expectSession(enrolling, 'direct-state')
  direct.kill('SIGTERM')
  assert.deepEqual(await once(direct, 'exit'), [0, null])
  assert.equal(enrollmentBodies.length, 2)
  assert.ok(enrollmentBodies.every(body => body.invitationId === invitation.invitationId && body.secret === invitation.secret))
})
