import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect as tcpConnect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { DirectPeerPinError, listenDirect, sendDirect, type DirectHeader, type DirectIdentity } from '../../apps/server/bootstrap/directTls.js'

const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'shiloh-direct-tls-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

const sha256 = (buffer: Uint8Array) => createHash('sha256').update(buffer).digest('hex')
const pin = (identity: DirectIdentity) => sha256(new X509Certificate(identity.cert).raw)
const host = '127.0.0.1'
const sender = 'node-sender'
const receiver = 'node-receiver'
const zero = '0'.repeat(64)
const data = randomBytes(128 * 1024 + 1)
const signal = () => AbortSignal.timeout(5000)
const noop = async () => {}

function identity(name: string): DirectIdentity {
  const gitOpenSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
  const openssl = process.platform === 'win32' && existsSync(gitOpenSSL) ? gitOpenSSL : 'openssl'
  const cert = join(tmp, name + '.crt')
  const key = join(tmp, name + '.key')
  execFileSync(openssl, [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=' + name, '-out', cert, '-keyout', key,
  ], { stdio: 'pipe' })
  return { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') }
}

let peers: { alice: DirectIdentity; bob: DirectIdentity; forged: DirectIdentity } | undefined
function identities() {
  peers ??= { alice: identity('alice'), bob: identity('bob'), forged: identity('forged') }
  return peers
}

function header(purpose: DirectHeader['purpose'] = 'file', bytes: Buffer = data): DirectHeader {
  return {
    ticket: randomBytes(32).toString('base64url'),
    transferId: randomUUID(),
    fromDeviceId: sender,
    toDeviceId: receiver,
    purpose,
    size: purpose === 'file' ? bytes.length : 0,
    sha256: purpose === 'file' ? sha256(bytes) : zero,
  }
}

async function fixture(t: TestContext, options: Partial<Parameters<typeof listenDirect>[0]> = {}) {
  const { alice, bob } = identities()
  const directory = mkdtempSync(join(tmp, 'receive-'))
  const redeemed: DirectHeader[] = []
  const sealed: DirectHeader[] = []
  const receipts: DirectHeader[] = []
  const tickets = new Map<string, DirectHeader>()
  const listener = await listenDirect({
    host, port: 0, identity: bob, deviceId: receiver, directory,
    redeem: async (incoming, fingerprint) => {
      assert.equal(fingerprint, pin(alice))
      assert.deepEqual(incoming, tickets.get(incoming.ticket))
      tickets.delete(incoming.ticket)
      redeemed.push(incoming)
    },
    seal: async (incoming) => { sealed.push(incoming) },
    receipt: async (incoming) => { receipts.push(incoming) },
    ...options,
  })
  t.after(listener.close)
  const endpoint = { host, port: listener.port, kind: 'lan' } as const
  return {
    endpoint, directory, tickets, redeemed, sealed, receipts, listener,
    send(incoming: DirectHeader, options: Partial<Parameters<typeof sendDirect>[0]> = {}) {
      return sendDirect({
        endpoint, identity: alice, peerFingerprint: pin(bob), signal: signal(), header: incoming,
        stream: (async function* () { if (incoming.size) yield data })(),
        ...options,
      })
    },
  }
}

async function wire(port: number, identity?: DirectIdentity): Promise<TLSSocket> {
  const socket = tlsConnect({
    host, port, ...identity, rejectUnauthorized: false, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
  })
  socket.on('error', () => {})
  socket.setTimeout(2000, () => socket.destroy(new Error('test TLS timeout')))
  await once(socket, 'secureConnect')
  return socket
}

function onClose(socket: Socket) {
  return new Promise<void>((resolve) => socket.once('close', () => resolve()))
}

async function exchange(port: number, input: DirectHeader, payload: Uint8Array): Promise<string> {
  const socket = await wire(port, identities().alice)
  socket.write(JSON.stringify(input) + '\n')
  const received: Buffer[] = []
  socket.once('data', () => socket.end(payload))
  socket.on('data', (part) => received.push(part))
  await onClose(socket)
  return Buffer.concat(received).toString('latin1')
}

function frame(payload: Buffer, hash = sha256(payload)): Buffer {
  const buffer = Buffer.alloc(36 + payload.length)
  buffer.writeUInt32BE(payload.length)
  buffer.set(Buffer.from(hash, 'hex'), 4)
  buffer.set(payload, 36)
  return buffer
}

test('mutual TLS probes and verified file transfers consume tickets and publish once', async (t) => {
  const f = await fixture(t)
  const probe = header('probe')
  const file = header()
  const empty = header('file', Buffer.alloc(0))
  for (const request of [probe, file, empty]) {
    f.tickets.set(request.ticket, request)
    await f.send(request)
    await assert.rejects(f.send(request))
  }

  assert.deepEqual(f.redeemed, [probe, file, empty])
  assert.deepEqual(f.sealed, [file, empty])
  assert.deepEqual(f.receipts, [file, empty])
  assert.deepEqual(readFileSync(join(f.directory, file.transferId + '.bin')), data)
  assert.equal(readFileSync(join(f.directory, empty.transferId + '.bin')).length, 0)
  assert.deepEqual(readdirSync(f.directory).sort(), [file.transferId + '.bin', empty.transferId + '.bin'].sort())
})

test('wrong pins, missing peer certificates and forged tickets yield no application response', async (t) => {
  const f = await fixture(t)
  const request = header('probe')
  f.tickets.set(request.ticket, request)
  await assert.rejects(f.send(request, { peerFingerprint: pin(identities().forged) }), DirectPeerPinError)
  await assert.rejects(f.send(request, { identity: identities().forged }))
  const anonymous = await wire(f.endpoint.port)
  const payloads: Buffer[] = []
  anonymous.on('data', (part) => payloads.push(part))
  const closed = onClose(anonymous)
  anonymous.write(JSON.stringify(request) + '\n')
  await closed
  assert.deepEqual(payloads, [])
  await assert.rejects(f.send({ ...request, ticket: randomBytes(32).toString('base64url') }))
  assert.deepEqual(f.redeemed, [])
  await f.send(request)
})

test('chunk and whole digests, framing, byte caps and safe names gate publication', async (t) => {
  const f = await fixture(t, { maxBytes: 4 })
  const bytes = Buffer.from('data')
  const good = header('file', bytes)
  const cases: Array<[DirectHeader, Buffer, string]> = [
    [good, frame(bytes, zero), 'R'],
    [{ ...good, sha256: zero }, frame(bytes), 'R'],
    [good, frame(bytes.subarray(0, 3)), 'R'],
    [good, Buffer.concat([frame(bytes), Buffer.of(1)]), 'R'],
    [good, frame(Buffer.alloc(0)), 'R'],
    [good, frame(Buffer.alloc(5)), 'R'],
    [{ ...good, size: 5 }, frame(bytes), ''],
    [{ ...good, toDeviceId: 'wrong' }, frame(bytes), ''],
    [{ ...good, transferId: '../x' }, frame(bytes), ''],
  ]
  for (const [request, upload, response] of cases) {
    f.tickets.set(request.ticket, request)
    assert.equal(await exchange(f.endpoint.port, request, upload), response)
  }
  const invalidFrame = await wire(f.endpoint.port, identities().alice)
  const closed = onClose(invalidFrame)
  invalidFrame.write(Buffer.alloc(2049, 32))
  await closed
  await f.listener.close()
  assert.deepEqual(readdirSync(f.directory), [])
  assert.deepEqual(f.sealed, [])
  assert.deepEqual(f.receipts, [])
})

test('denied seal and existing final file never publish replacement data', async (t) => {
  const f = await fixture(t, {
    seal: async (request) => { if (request.size === 0) throw new Error('seal denied') },
  })
  const skipped = header('file', Buffer.alloc(0))
  f.tickets.set(skipped.ticket, skipped)
  await assert.rejects(f.send(skipped))
  const file = header()
  f.tickets.set(file.ticket, file)
  await f.send(file)
  const bytes = Buffer.from('replacement')
  const replacement = { ...header('file', bytes), transferId: file.transferId }
  f.tickets.set(replacement.ticket, replacement)
  assert.equal(await exchange(f.endpoint.port, replacement, frame(bytes)), 'R')
  await f.listener.close()
  assert.deepEqual(readFileSync(join(f.directory, file.transferId + '.bin')), data)
  assert.deepEqual(readdirSync(f.directory), [file.transferId + '.bin'])
  assert.deepEqual(f.receipts, [file])
})

test('a swapped receive directory cannot publish or unlink a replacement file', async (t) => {
  const directory = mkdtempSync(join(tmp, 'swap-'))
  const moved = directory + '-moved'
  const decoy = Buffer.from('unrelated file')
  let partial: string | undefined
  const f = await fixture(t, {
    directory,
    seal: async () => {
      partial = readdirSync(directory).find((entry) => entry.endsWith('.part'))
      assert.ok(partial)
      renameSync(directory, moved)
      mkdirSync(directory, { mode: 0o700 })
      writeFileSync(join(directory, partial), decoy)
    },
  })
  const request = header()
  f.tickets.set(request.ticket, request)
  await assert.rejects(f.send(request))
  await f.listener.close()
  assert.ok(partial)
  assert.deepEqual(readFileSync(join(directory, partial)), decoy)
  assert.deepEqual(readdirSync(directory), [partial])
  assert.deepEqual(readdirSync(moved), [partial])
  assert.deepEqual(f.receipts, [])
})

test('a symbolic link in a receive directory ancestor is rejected before creating files', async () => {
  const target = mkdtempSync(join(tmp, 'target-'))
  const alias = target + '-alias'
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(listenDirect({
    host, port: 0, identity: identities().bob, deviceId: receiver,
    directory: join(alias, 'receive'), redeem: noop, seal: noop, receipt: noop,
  }), /directory changed/)
  assert.deepEqual(readdirSync(target), [])
})

test('cancelled transfers clean up incomplete files', async (t) => {
  const f = await fixture(t)
  const request = header()
  f.tickets.set(request.ticket, request)
  const controller = new AbortController()
  const stream = (async function* () {
    yield data.subarray(0, 1)
    controller.abort(new Error('cancelled'))
    yield data.subarray(1)
  })()
  await assert.rejects(f.send(request, { stream, signal: controller.signal }), /cancelled/)
  await f.listener.close()
  assert.deepEqual(readdirSync(f.directory), [])
  assert.deepEqual(f.sealed, [])
})

test('pre-TLS admission rejects per-address connection bursts without a plaintext banner', async (t) => {
  const f = await fixture(t)
  async function rawConnection() {
    const socket = tcpConnect(f.endpoint.port, host)
    socket.on('error', () => {})
    socket.setTimeout(1000, () => socket.destroy())
    const received: Buffer[] = []
    socket.on('data', (part) => received.push(part))
    const closed = onClose(socket)
    await once(socket, 'connect')
    return { socket, closed, received }
  }

  const held = await Promise.all(Array.from({ length: 4 }, () => rawConnection()))
  const excess = await rawConnection()
  await excess.closed
  assert.deepEqual(excess.received, [])
  assert.equal(held.filter(({ socket }) => !socket.destroyed).length, 4)
  for (const connection of held) connection.socket.destroy()
  await Promise.all(held.map(({ closed }) => closed))

  for (let attempt = 0; attempt < 32; attempt++) {
    const connection = await rawConnection()
    connection.socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
    await connection.closed
    assert.deepEqual(connection.received, [])
  }
  const request = header('probe')
  f.tickets.set(request.ticket, request)
  await assert.rejects(f.send(request))
  assert.deepEqual(f.redeemed, [])
})

test('silent peers lose their connections at the handshake and header deadlines', { timeout: 8000 }, async (t) => {
  const f = await fixture(t)
  const socket = tcpConnect(f.endpoint.port, host)
  socket.on('error', () => {})
  t.after(() => { socket.destroy() })
  const closed = onClose(socket)
  const received: Buffer[] = []
  socket.on('data', (part) => received.push(part))
  const secureSocket = await wire(f.endpoint.port, identities().alice)
  secureSocket.setTimeout(0)
  t.after(() => { secureSocket.destroy() })
  const secureClosed = onClose(secureSocket)
  await Promise.all([closed, secureClosed])
  assert.deepEqual(received, [])

  const request = header('probe')
  f.tickets.set(request.ticket, request)
  await f.send(request)
  assert.deepEqual(f.redeemed, [request])
})

test('public routes and nonlocal listener bindings require opt-in', async (t) => {
  const f = await fixture(t)
  const request = header('probe')
  f.tickets.set(request.ticket, request)
  const endpoint = { ...f.endpoint, kind: 'public' } as const
  await assert.rejects(f.send(request, { endpoint }), /disabled/)
  for (const disallowed of [host, 'localhost', '169.254.169.254', '192.0.2.1', '::ffff:127.0.0.1', 'fe80::1%3']) {
    await assert.rejects(f.send(request, { endpoint: { ...endpoint, host: disallowed }, publicEnabled: true }), /address ranges/)
  }
  await assert.rejects(f.send(header(), { maxBytes: 1 }), /header/)
  let ready = false
  await f.send(request, { onReady: () => { ready = true } })
  assert.equal(ready, true)
  await assert.rejects(listenDirect({
    host: '0.0.0.0', port: 0, identity: identities().bob, deviceId: receiver,
    directory: f.directory, redeem: noop, seal: noop, receipt: noop,
  }), /address ranges/)
})
