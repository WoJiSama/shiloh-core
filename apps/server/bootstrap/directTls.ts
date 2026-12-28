import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import type { BigIntStats } from 'node:fs'
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { BlockList, createServer as createTcpServer, isIP, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { connect, createServer, type TLSSocket } from 'node:tls'

export type DirectEndpoint = { kind: 'lan' | 'mesh' | 'public'; host: string; port: number }
export type DirectHeader = {
  ticket: string
  transferId: string
  fromDeviceId: string
  toDeviceId: string
  sha256: string
  size: number
  purpose: 'probe' | 'file'
}
export type DirectIdentity = { cert: string; key: string }

export class DirectPeerPinError extends Error {
  readonly code = 'DIRECT_PEER_PIN_MISMATCH'

  constructor(message: string) {
    super(message)
    this.name = 'DirectPeerPinError'
  }
}

const HEADER_LIMIT = 2048
const CHUNK_LIMIT = 65536
const MAX_BYTES = 2 * 1024 ** 3
const HANDSHAKE_MS = 5000
const IDLE_MS = 15000
const RATE_WINDOW_MS = 10000
const GLOBAL_ACTIVE = 64
const PEER_ACTIVE = 4
const GLOBAL_ATTEMPTS = 256
const PEER_ATTEMPTS = 32
const SHA256 = /^[a-f0-9]{64}$/
const TRANSFER_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const DEVICE_ID = /^[a-zA-Z0-9_-]{1,128}$/
const TICKET = /^[a-zA-Z0-9_-]{43}$/
const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i
const LOCAL_DNS_NAME = /\.(?:local|localhost|internal|home|lan|test|invalid|example)$/i
const TLS_VERSIONS = { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' } as const

const privateNetworks = new BlockList()
for (const [address, prefix] of [
  ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['172.16.0.0', 12], ['192.168.0.0', 16],
] as const) privateNetworks.addSubnet(address, prefix)
privateNetworks.addAddress('::1', 'ipv6')
privateNetworks.addSubnet('fc00::', 7, 'ipv6')

const forbiddenAddresses = new BlockList()
forbiddenAddresses.addSubnet('0.0.0.0', 8)
forbiddenAddresses.addSubnet('224.0.0.0', 3)
forbiddenAddresses.addSubnet('169.254.0.0', 16)
forbiddenAddresses.addAddress('100.100.100.200')
forbiddenAddresses.addAddress('168.63.129.16')
forbiddenAddresses.addAddress('::', 'ipv6')
forbiddenAddresses.addSubnet('ff00::', 8, 'ipv6')
const mappedIPv6 = new BlockList()
mappedIPv6.addSubnet('::ffff:0:0', 96, 'ipv6')

const nonPublicAddresses = new BlockList()
for (const [address, prefix] of [
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24],
] as const) nonPublicAddresses.addSubnet(address, prefix)
nonPublicAddresses.addSubnet('2001::', 23, 'ipv6')
nonPublicAddresses.addSubnet('2001:db8::', 32, 'ipv6')
nonPublicAddresses.addSubnet('2002::', 16, 'ipv6')
nonPublicAddresses.addSubnet('3fff::', 20, 'ipv6')
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')

export function allowedAddress(host: string, isPublic: boolean): boolean {
  const version = isIP(host)
  const family = version === 6 ? 'ipv6' : 'ipv4'
  if (!version || host.includes('%') || forbiddenAddresses.check(host, family) ||
      (version === 6 && mappedIPv6.check(host, 'ipv6'))) return false
  const isPrivate = privateNetworks.check(host, family)
  if (!isPublic) return isPrivate
  return !isPrivate && !nonPublicAddresses.check(host, family) &&
    (version === 4 || globalIPv6.check(host, 'ipv6'))
}

export function validPublicDns(host: string): boolean {
  return !isIP(host) && DNS_NAME.test(host) && !LOCAL_DNS_NAME.test(host)
}

async function outboundAddress(endpoint: DirectEndpoint, signal: AbortSignal): Promise<string> {
  const { host, kind } = endpoint
  const isPublic = kind === 'public'
  if (allowedAddress(host, isPublic)) return host
  if (isPublic && validPublicDns(host)) {
    const addresses = await abortable(lookup(host + '.', { all: true }), AbortSignal.any([
      signal, AbortSignal.timeout(HANDSHAKE_MS),
    ]))
    const candidate = addresses.find(({ address }) => allowedAddress(address, true))
    if (candidate) return candidate.address
  }
  throw new Error('Direct TLS endpoint is outside the allowed address ranges')
}

function byteLimit(maxBytes: number | undefined): number {
  const limit = maxBytes ?? MAX_BYTES
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid direct TLS byte limit')
  return limit
}

function validateHeader(value: unknown, maxBytes: number): DirectHeader {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid direct TLS header')
  const { ticket, transferId, fromDeviceId, toDeviceId, sha256, size, purpose } = value as Record<string, unknown>
  if (Object.keys(value).length !== 7 ||
      typeof ticket !== 'string' || !TICKET.test(ticket) ||
      typeof transferId !== 'string' || !TRANSFER_ID.test(transferId) ||
      typeof fromDeviceId !== 'string' || !DEVICE_ID.test(fromDeviceId) ||
      typeof toDeviceId !== 'string' || !DEVICE_ID.test(toDeviceId) ||
      fromDeviceId === toDeviceId ||
      typeof sha256 !== 'string' || !SHA256.test(sha256) ||
      typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > maxBytes ||
      (purpose !== 'probe' && purpose !== 'file') ||
      (purpose === 'probe' && (size !== 0 || sha256 !== '0'.repeat(64)))) {
    throw new Error('Invalid direct TLS header')
  }
  return { ticket, transferId, fromDeviceId, toDeviceId, sha256, size, purpose }
}

function leafFingerprint(socket: TLSSocket): string {
  const raw = socket.getPeerCertificate().raw
  if (!raw?.length) throw new DirectPeerPinError('Direct TLS peer certificate missing')
  return createHash('sha256').update(raw).digest('hex')
}

function write(socket: TLSSocket, bytes: Uint8Array | string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(bytes, (error) => error ? reject(error) : resolve())
  })
}

class Reader {
  private pending: Buffer = Buffer.alloc(0)
  private readonly iterator: AsyncIterator<Buffer>

  constructor(socket: TLSSocket) {
    this.iterator = socket.iterator({ destroyOnReturn: false })
  }

  private async pull(): Promise<Buffer | undefined> {
    const next = await this.iterator.next()
    return next.done ? undefined : next.value
  }

  async line(): Promise<string> {
    const portions: Buffer[] = []
    let length = 0
    let part = this.pending
    for (;;) {
      const newline = part.indexOf(10)
      const end = newline < 0 ? part.length : newline + 1
      length += end
      if (length > HEADER_LIMIT) throw new Error('Direct TLS header is too large')
      portions.push(part.subarray(0, end))
      if (newline >= 0) {
        this.pending = part.subarray(end)
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(portions, length - 1))
      }
      const next = await this.pull()
      if (!next || length === HEADER_LIMIT) throw new Error('Incomplete direct TLS header')
      part = next
    }
  }

  async bytes(length: number): Promise<Buffer> {
    const result = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      if (!this.pending.length) {
        const next = await this.pull()
        if (!next) throw new Error('Unexpected end of direct TLS stream')
        this.pending = next
      }
      const copied = this.pending.copy(result, offset, 0, length - offset)
      this.pending = this.pending.subarray(copied)
      offset += copied
    }
    return result
  }

  async eof(): Promise<void> {
    if (this.pending.length || await this.pull()) throw new Error('Trailing data on direct TLS stream')
  }
}

async function status(reader: Reader, expected: string): Promise<void> {
  if ((await reader.bytes(1)).toString('latin1') !== expected) {
    throw new Error('Unexpected direct TLS response')
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

export async function sendDirect(input: {
  endpoint: DirectEndpoint
  identity: DirectIdentity
  peerFingerprint: string
  header: DirectHeader
  stream?: AsyncIterable<Uint8Array>
  signal: AbortSignal
  publicEnabled?: boolean
  onReady?: () => void
  onHeader?: () => void
  maxBytes?: number
}): Promise<void> {
  const { endpoint, identity, peerFingerprint, signal, stream } = input
  if (endpoint.kind !== 'lan' && endpoint.kind !== 'mesh' && endpoint.kind !== 'public') {
    throw new Error('Invalid direct TLS endpoint kind')
  }
  const isPublic = endpoint.kind === 'public'
  if (isPublic && !input.publicEnabled) throw new Error('Public direct TLS endpoints are disabled')
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || !SHA256.test(peerFingerprint)) {
    throw new Error('Invalid direct TLS port or peer fingerprint')
  }
  const header = validateHeader(input.header, byteLimit(input.maxBytes))
  const frame = JSON.stringify(header) + '\n'
  if (Buffer.byteLength(frame) > HEADER_LIMIT) throw new Error('Direct TLS header is too large')
  if (header.purpose === 'file' && header.size > 0 && !stream) throw new Error('Direct TLS file stream is required')
  signal.throwIfAborted()
  const host = await outboundAddress(endpoint, signal)
  signal.throwIfAborted()

  // The out-of-band device pin is the trust anchor for these self-signed device
  // certificates. TLS proves possession of the private key before we send the ticket.
  const socket = connect({
    ...identity, ...TLS_VERSIONS, host, port: endpoint.port,
    rejectUnauthorized: false,
  })
  socket.on('error', () => {})
  const abort = () => socket.destroy()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const handshake = setTimeout(() => socket.destroy(new Error('Direct TLS handshake timed out')), HANDSHAKE_MS)
  const stopped = new AbortController()
  socket.once('close', () => stopped.abort(new Error('Direct TLS connection closed')))
  const activeSignal = AbortSignal.any([signal, stopped.signal])
  let iterator: AsyncIterator<Uint8Array> | undefined
  let streamDone = false
  try {
    await abortable(once(socket, 'secureConnect'), activeSignal)
    clearTimeout(handshake)
    if (!timingSafeEqual(Buffer.from(leafFingerprint(socket), 'hex'), Buffer.from(peerFingerprint, 'hex'))) {
      throw new DirectPeerPinError('Direct TLS peer certificate pin mismatch')
    }
    socket.setTimeout(IDLE_MS, () => socket.destroy(new Error('Direct TLS transfer timed out')))
    const reader = new Reader(socket)
    input.onHeader?.()
    await write(socket, frame)
    if (header.purpose === 'probe') {
      await status(reader, 'P')
      input.onReady?.()
      await reader.eof()
      return
    }

    await status(reader, 'R')
    input.onReady?.()
    let sent = 0
    const hash = createHash('sha256')
    iterator = stream?.[Symbol.asyncIterator]()
    if (iterator) {
      for (;;) {
        activeSignal.throwIfAborted()
        const next = await abortable(iterator.next(), activeSignal)
        if (next.done) {
          streamDone = true
          break
        }
        const bytes = next.value
        if (sent + bytes.byteLength > header.size) throw new Error('Direct TLS stream exceeds declared size')
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_LIMIT) {
          const chunk = bytes.subarray(offset, offset + CHUNK_LIMIT)
          const frame = Buffer.allocUnsafe(36 + chunk.byteLength)
          frame.writeUInt32BE(chunk.byteLength)
          createHash('sha256').update(chunk).digest().copy(frame, 4)
          frame.set(chunk, 36)
          hash.update(chunk)
          await write(socket, frame)
          sent += chunk.byteLength
        }
      }
    }
    if (sent !== header.size || hash.digest('hex') !== header.sha256) {
      throw new Error('Direct TLS stream differs from the declared payload')
    }
    socket.end()
    await status(reader, 'D')
    await reader.eof()
  } finally {
    clearTimeout(handshake)
    signal.removeEventListener('abort', abort)
    socket.destroy()
    if (iterator && !streamDone) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
  }
}

const statPath = (path: string) => lstat(path, { bigint: true })
const sameFile = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino
const directoryChanged = () => new Error('Direct TLS receive directory changed')
const pathChanged = () => new Error('Direct TLS receive file changed')

async function prepareDirectory(input: string) {
  const path = resolve(input)
  const ancestors = [path]
  for (let parent = dirname(path); parent !== ancestors[0]; parent = dirname(parent)) ancestors.unshift(parent)
  const expected: Array<{ path: string; stat: BigIntStats }> = []
  const check = async () => {
    for (const ancestor of expected) {
      const current = await statPath(ancestor.path)
      if (!current.isDirectory() || !sameFile(current, ancestor.stat)) throw directoryChanged()
      if (ancestor.path === path && process.platform !== 'win32' && (current.mode & 0o077n)) throw directoryChanged()
    }
  }
  for (const ancestor of ancestors) {
    let stat: BigIntStats
    try {
      stat = await statPath(ancestor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await check()
      try {
        await mkdir(ancestor, { mode: 0o700 })
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError
      }
      stat = await statPath(ancestor)
    }
    if (!stat.isDirectory()) throw directoryChanged()
    expected.push({ path: ancestor, stat })
  }
  const canonical = await realpath(path)
  if (process.platform === 'win32' ? canonical.toLowerCase() !== path.toLowerCase() : canonical !== path) {
    throw directoryChanged()
  }
  await check()
  return { path: canonical, check }
}

async function receiveFile(
  socket: TLSSocket,
  reader: Reader,
  header: DirectHeader,
  directory: Awaited<ReturnType<typeof prepareDirectory>>,
  seal: (header: DirectHeader) => Promise<void>,
  receipt: (header: DirectHeader) => Promise<void>,
): Promise<void> {
  const finalPath = join(directory.path, header.transferId + '.bin')
  const temporaryPath = join(directory.path, '.' + randomUUID() + '.part')
  await directory.check()
  const file = await open(temporaryPath, 'wx', 0o600)
  let original: BigIntStats | undefined
  let links = 1n
  const verifyPath = async (path: string, expectedLinks: bigint) => {
    await directory.check()
    const named = await statPath(path)
    if (!original || !named.isFile() || !sameFile(original, named) || named.nlink !== expectedLinks) {
      throw pathChanged()
    }
  }
  try {
    original = await file.stat({ bigint: true })
    await verifyPath(temporaryPath, links)
    await write(socket, 'R')
    const wholeHash = createHash('sha256')
    let received = 0
    while (received < header.size) {
      const frame = await reader.bytes(36)
      const length = frame.readUInt32BE(0)
      if (length < 1 || length > CHUNK_LIMIT || length > header.size - received) {
        throw new Error('Invalid direct TLS chunk length')
      }
      const data = await reader.bytes(length)
      const digest = createHash('sha256').update(data).digest()
      if (!timingSafeEqual(digest, frame.subarray(4))) throw new Error('Direct TLS chunk digest mismatch')
      wholeHash.update(data)
      let offset = 0
      while (offset < length) {
        const { bytesWritten } = await file.write(data, offset, length - offset, received + offset)
        if (!bytesWritten) throw new Error('Could not write direct TLS file')
        offset += bytesWritten
      }
      received += length
    }
    await reader.eof()
    if (wholeHash.digest('hex') !== header.sha256) throw new Error('Direct TLS file digest mismatch')
    await file.sync()
    const handle = await file.stat({ bigint: true })
    if (!handle.isFile() || !sameFile(original, handle) || handle.nlink !== links) throw pathChanged()
    await verifyPath(temporaryPath, links)
    await file.close()
    if (socket.destroyed) throw new Error('Direct TLS connection closed before publication')
    // Once the Hub authorizes publication, finish the atomic local commit even
    // if the sender disconnects while the authorization request is in flight.
    await seal(header)
    await verifyPath(temporaryPath, links)
    await link(temporaryPath, finalPath)
    links = 2n
    await verifyPath(finalPath, links)
    await receipt(header)
  } finally {
    try {
      await verifyPath(temporaryPath, links)
      await unlink(temporaryPath)
    } finally {
      await file.close()
    }
  }
  socket.end('D')
}

export async function listenDirect(input: {
  host: string
  port: number
  identity: DirectIdentity
  deviceId: string
  directory: string
  maxBytes?: number
  redeem: (header: DirectHeader, peerFingerprint: string) => Promise<void>
  seal: (header: DirectHeader) => Promise<void>
  receipt: (header: DirectHeader) => Promise<void>
  publicEnabled?: boolean
}): Promise<{ port: number; close(): Promise<void> }> {
  const { host, port, identity, deviceId, redeem, seal, receipt } = input
  const maxBytes = byteLimit(input.maxBytes)
  if (!allowedAddress(host, false) && !(input.publicEnabled && allowedAddress(host, true))) {
    throw new Error('Direct TLS endpoint is outside the allowed address ranges')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !DEVICE_ID.test(deviceId)) {
    throw new Error('Invalid direct TLS listener configuration')
  }
  const directory = await prepareDirectory(input.directory)

  const active = new Map<string, { socket: Socket; deadline: NodeJS.Timeout }>()
  const transfers = new Set<Promise<void>>()
  const peerActive = new Map<string, number>()
  const peerAttempts = new Map<string, number>()
  let globalAttempts = 0
  let windowStarted = performance.now()

  const remoteKey = (socket: Socket) => socket.remoteAddress + ':' + socket.remotePort
  const tlsServer = createServer({
    ...identity, ...TLS_VERSIONS, requestCert: true, rejectUnauthorized: false,
    allowHalfOpen: true, handshakeTimeout: HANDSHAKE_MS,
  }, (socket) => {
    const admitted = active.get(remoteKey(socket))
    if (!admitted) { socket.destroy(); return }
    clearTimeout(admitted.deadline)
    socket.on('error', () => {})
    socket.setTimeout(IDLE_MS, () => socket.destroy())
    const headerDeadline = setTimeout(() => socket.destroy(), HANDSHAKE_MS)
    const stopped = new AbortController()
    socket.once('close', () => stopped.abort(new Error('Direct TLS connection closed')))
    const transfer = (async () => {
      const fingerprint = leafFingerprint(socket)
      const reader = new Reader(socket)
      const header = validateHeader(JSON.parse(await reader.line()), maxBytes)
      if (header.toDeviceId !== deviceId) throw new Error('Direct TLS receiver mismatch')
      await abortable(redeem(header, fingerprint), stopped.signal)
      clearTimeout(headerDeadline)
      if (header.purpose === 'probe') socket.end('P')
      else await receiveFile(socket, reader, header, directory, seal, receipt)
    })().catch(() => { socket.destroy() }).finally(() => clearTimeout(headerDeadline))
    transfers.add(transfer)
    void transfer.then(() => transfers.delete(transfer))
  })

  tlsServer.on('tlsClientError', (_error, socket) => socket.destroy())
  const server = createTcpServer({ allowHalfOpen: true }, (socket) => {
    const peer = socket.remoteAddress
    const now = performance.now()
    if (now - windowStarted >= RATE_WINDOW_MS) {
      peerAttempts.clear()
      globalAttempts = 0
      windowStarted = now
    }
    if (!peer || (!input.publicEnabled && !allowedAddress(peer, false)) || active.size >= GLOBAL_ACTIVE || (peerActive.get(peer) ?? 0) >= PEER_ACTIVE ||
        globalAttempts >= GLOBAL_ATTEMPTS || (peerAttempts.get(peer) ?? 0) >= PEER_ATTEMPTS) {
      socket.destroy()
      return
    }
    globalAttempts++
    peerAttempts.set(peer, (peerAttempts.get(peer) ?? 0) + 1)
    peerActive.set(peer, (peerActive.get(peer) ?? 0) + 1)
    const key = remoteKey(socket)
    const deadline = setTimeout(() => socket.destroy(), HANDSHAKE_MS)
    active.set(key, { socket, deadline })
    socket.once('close', () => {
      clearTimeout(deadline)
      active.delete(key)
      const remaining = (peerActive.get(peer) ?? 1) - 1
      if (remaining) peerActive.set(peer, remaining)
      else peerActive.delete(peer)
    })
    // Hand off only admitted connections to Node's TLS server.
    tlsServer.emit('connection', socket)
  })

  server.listen({ host, port })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Direct TLS listener address unavailable')
  let closing: Promise<void> | undefined
  return {
    port: address.port,
    close: () => {
      closing ??= (async () => {
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve())
        })
        for (const { socket } of active.values()) socket.destroy()
        await closed
        await Promise.all(transfers)
      })()
      return closing
    },
  }
}
