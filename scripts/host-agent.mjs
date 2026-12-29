import { createHash, randomBytes, randomInt } from 'node:crypto'
import { constants, closeSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'

const capabilities = ['device.status', 'task.receipt'].map(id => ({ id, riskTier: 'L0_READ' }))
const maxFrameBytes = 16_384
const leaseKey = value => digest(JSON.stringify([value.executionId, value.leaseGeneration]))
const digest = value => createHash('sha256').update(value).digest('hex')
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}(?![\s\S])/u.test(value)
const number = (value, min = 1) => Number.isSafeInteger(value) && value >= min
const token = value => typeof value === 'string' && /^[\w-]{43}$/u.test(value) &&
  Buffer.from(value, 'base64url').toString('base64url') === value

function fields(value, required, optional = []) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function hubOrigin(value, { allowInsecureHttp = false } = {}) {
  if (typeof value !== 'string') throw new Error('Invalid Hub origin')
  const url = new URL(value)
  const loopbackHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const explicitHttp = allowInsecureHttp && url.protocol === 'http:' && Boolean(url.hostname)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !loopbackHttp && !explicitHttp)) {
    throw new Error('Invalid Hub origin')
  }
  return url.origin
}

function transportOptions(url) {
  // Keep plaintext localhost on loopback regardless of resolver configuration.
  if ((url.protocol === 'http:' || url.protocol === 'ws:') && url.hostname === 'localhost') {
    return {
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
        else callback(null, '127.0.0.1', 4)
      },
    }
  }
  return { rejectUnauthorized: true }
}

function decodeBootstrap(bundle, now, { allowInsecureHttp = false } = {}) {
  const encoded = bundle.trim()
  if (!/^[\w-]{1,4096}$/u.test(encoded)) throw new Error('Invalid enrollment bundle')
  const bytes = Buffer.from(encoded, 'base64url')
  if (bytes.toString('base64url') !== encoded) throw new Error('Invalid enrollment bundle')
  const value = JSON.parse(bytes.toString('utf8'))
  if (!fields(value, ['version', 'hub', 'invitationId', 'secret', 'expiresAt']) || value.version !== 2 ||
      !identifier(value.invitationId) || !token(value.secret) || !number(value.expiresAt) || value.expiresAt <= now()) {
    throw new Error('Invalid or expired enrollment bundle')
  }
  return { ...value, hub: hubOrigin(value.hub, { allowInsecureHttp }) }
}

function enrollmentRequest(hub, body) {
  const url = new URL('/device/v2/enroll', hub)
  const data = JSON.stringify(body)
  return new Promise((resolveResponse, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      signal: AbortSignal.timeout(10_000),
      ...transportOptions(url),
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy()
        reject(new Error('Hub rejected enrollment'))
        return
      }
      const chunks = []
      let bytes = 0
      response.on('error', reject)
      response.on('data', chunk => {
        bytes += chunk.length
        if (bytes > maxFrameBytes) response.destroy(new Error('Enrollment response too large'))
        else chunks.push(chunk)
      })
      response.on('end', () => {
        try { resolveResponse(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch { reject(new Error('Invalid enrollment response')) }
      })
    })
    request.on('error', reject)
    request.end(data)
  })
}

export async function enrollHost(bundle, store, { now = Date.now, name = hostname(), allowInsecureHttp = false } = {}) {
  if (store.identity()) throw new Error('Host is already enrolled')
  const invitation = decodeBootstrap(bundle, now, { allowInsecureHttp })
  const displayName = name.replace(/[^\p{L}\p{N}_. -]/gu, '-').slice(0, 64).trim() || 'Linux host'
  const credential = randomBytes(32).toString('base64url')
  const result = await enrollmentRequest(invitation.hub, {
    invitationId: invitation.invitationId,
    secret: invitation.secret,
    tokenSha256: digest(credential),
    platform: 'linux',
    name: displayName,
  })
  if (!fields(result, ['deviceId', 'status', 'verificationCode']) ||
      !identifier(result.deviceId) || result.status !== 'approved') {
    throw new Error('Preauthorized Linux invitation required')
  }
  const identity = {
    hub: invitation.hub, deviceId: result.deviceId, token: credential,
    ...(allowInsecureHttp && invitation.hub.startsWith('http://') ? { allowInsecureHttp: true } : {}),
  }
  store.saveIdentity(identity)
  return identity
}

export function createHostStore(directory, { checkPermissions = true } = {}) {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const info = lstatSync(directory)
  if (!info.isDirectory() || (checkPermissions && ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid()))) {
    throw new Error('Host state requires an owned 0700 directory')
  }

  function read(name) {
    const descriptor = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const file = fstatSync(descriptor)
      if (!file.isFile() || file.size > maxFrameBytes ||
          (checkPermissions && ((file.mode & 0o777) !== 0o600 || file.uid !== process.getuid()))) {
        throw new Error('Invalid host state file')
      }
      return JSON.parse(readFileSync(descriptor, 'utf8'))
    } finally { closeSync(descriptor) }
  }

  function syncDirectory() {
    if (!checkPermissions) return
    const descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(descriptor) }
    finally { closeSync(descriptor) }
  }

  function create(name, value) {
    const temporary = join(directory, '.write-' + randomBytes(16).toString('hex'))
    const descriptor = openSync(temporary, 'wx', 0o600)
    try {
      writeFileSync(descriptor, JSON.stringify(value))
      fsyncSync(descriptor)
      linkSync(temporary, join(directory, name))
      syncDirectory()
    } finally {
      closeSync(descriptor)
      unlinkSync(temporary)
    }
  }

  const receiptName = value => 'receipt-' + leaseKey(value) + '.json'
  return {
    identity() {
      try { return read('identity.json') }
      catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    },
    saveIdentity(identity) { create('identity.json', identity) },
    put(entry) {
      const name = receiptName(entry.receipt)
      try { create(name, entry) }
      catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      return read(name)
    },
    pending() {
      return readdirSync(directory).filter(name => /^receipt-[a-f0-9]{64}\.json$/u.test(name))
        .flatMap(name => {
          try { return [read(name)] }
          catch (error) {
            if (error.code === 'ENOENT') return []
            throw error
          }
        })
    },
    remove(receipt) {
      try { unlinkSync(join(directory, receiptName(receipt))) }
      catch (error) {
        if (error.code === 'ENOENT') return
        throw error
      }
      syncDirectory()
    },
  }
}

function allowedJob(frame, now) {
  const ids = ['taskId', 'executionId', 'workspaceId', 'profileId']
  return fields(frame, ['type', ...ids, 'leaseGeneration', 'expiresAt', 'capability'], ['sessionId', 'artifactId']) &&
    frame.type === 'job' && frame.capability === 'device.status' && ids.every(id => identifier(frame[id])) &&
    ['sessionId', 'artifactId'].every(id => !Object.hasOwn(frame, id) || identifier(frame[id])) &&
    number(frame.leaseGeneration) && number(frame.expiresAt) && frame.expiresAt > now()
}

function validWelcome(frame) {
  return fields(frame, ['type', 'version', 'capabilities']) && frame.type === 'welcome' && frame.version === 2 &&
    Array.isArray(frame.capabilities) && frame.capabilities.length <= capabilities.length &&
    new Set(frame.capabilities.map(item => item?.id)).size === frame.capabilities.length &&
    frame.capabilities.every(item => fields(item, ['id', 'riskTier']) && item.riskTier === 'L0_READ' &&
      capabilities.some(capability => capability.id === item.id))
}

function validAck(frame) {
  return fields(frame, ['type', 'executionId', 'leaseGeneration', 'disposition']) && frame.type === 'receipt_ack' &&
    identifier(frame.executionId) && number(frame.leaseGeneration) && ['accepted', 'duplicate'].includes(frame.disposition)
}

function openSession(identity, store, { signal, now, report, allowInsecureHttp = false }) {
  const url = new URL('/ws/devices/v2', hubOrigin(identity.hub, { allowInsecureHttp }))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, {
    ...transportOptions(url),
    followRedirects: false,
    handshakeTimeout: 10_000,
    maxPayload: maxFrameBytes,
    perMessageDeflate: false,
  })
  const advertised = new Set()
  const sent = new Set()
  let welcomedAt
  let lastHeartbeat = now()
  const send = frame => {
    if (socket.bufferedAmount > 64 * 1024) return socket.terminate()
    socket.send(JSON.stringify(frame), error => { if (error) socket.terminate() })
  }
  const sendPending = ({ receipt, expiresAt }) => {
    if (!fields(receipt, ['type', 'executionId', 'leaseGeneration', 'status', 'evidenceSha256']) ||
        receipt.type !== 'receipt' || !identifier(receipt.executionId) || !number(receipt.leaseGeneration) ||
        receipt.status !== 'succeeded' || !/^[a-f0-9]{64}$/u.test(receipt.evidenceSha256) || !number(expiresAt)) {
      throw new Error('Invalid receipt state')
    }
    if (expiresAt <= now()) store.remove(receipt)
    else {
      sent.add(leaseKey(receipt))
      send(receipt)
    }
  }

  return new Promise(done => {
    const abort = () => socket.terminate()
    const auth = setTimeout(abort, 10_000)
    const heartbeat = setInterval(() => {
      if (welcomedAt === undefined) return
      if (now() - lastHeartbeat > 45_000) abort()
      else send({ type: 'heartbeat', sentAt: now() })
    }, 15_000)
    signal?.addEventListener('abort', abort, { once: true })
    socket.on('error', abort)
    socket.on('open', () => send({ type: 'hello', versions: [2], deviceId: identity.deviceId, token: identity.token, capabilities }))
    socket.on('close', (code) => {
      clearTimeout(auth)
      clearInterval(heartbeat)
      signal?.removeEventListener('abort', abort)
      done({ code, stable: welcomedAt !== undefined && now() - welcomedAt >= 30_000 })
    })
    socket.on('message', (raw, binary) => {
      try {
        if (binary) return abort()
        const frame = JSON.parse(raw.toString('utf8'))
        if (welcomedAt === undefined) {
          if (!validWelcome(frame)) return abort()
          clearTimeout(auth)
          welcomedAt = lastHeartbeat = now()
          for (const { id } of frame.capabilities) advertised.add(id)
          report('Connected to Hub')
          if (advertised.has('task.receipt')) for (const entry of store.pending()) sendPending(entry)
          return
        }
        if (fields(frame, ['type', 'sentAt']) && frame.type === 'heartbeat' && number(frame.sentAt, 0)) {
          lastHeartbeat = now()
        } else if (validAck(frame) && sent.delete(leaseKey(frame))) {
          store.remove(frame)
        } else if (advertised.has('device.status') && advertised.has('task.receipt') && allowedJob(frame, now)) {
          const { executionId, leaseGeneration, expiresAt } = frame
          const evidence = JSON.stringify({ capability: 'device.status', status: 'online', platform: 'linux', executionId, leaseGeneration })
          const receipt = { type: 'receipt', executionId, leaseGeneration, status: 'succeeded', evidenceSha256: digest(evidence) }
          sendPending(store.put({ receipt, expiresAt }))
        }
      } catch {
        abort()
      }
    })
    if (signal?.aborted) abort()
  })
}

export async function runHost(store, { signal, now = Date.now, report = () => {}, retry = delay, allowInsecureHttp = false } = {}) {
  const identity = store.identity()
  if (!fields(identity, ['hub', 'deviceId', 'token'], ['allowInsecureHttp']) ||
      (identity.allowInsecureHttp !== undefined && typeof identity.allowInsecureHttp !== 'boolean') ||
      !identifier(identity.deviceId) || !token(identity.token)) {
    throw new Error('Valid enrolled identity required')
  }
  const allowHttp = allowInsecureHttp || identity.allowInsecureHttp === true
  let ceiling = 1000
  while (!signal?.aborted) {
    const { code, stable } = await openSession(identity, store, { signal, now, report, allowInsecureHttp: allowHttp })
    if (signal?.aborted) return
    if (code === 4003) throw new Error('Hub rejected the device identity')
    if (stable) ceiling = 1000
    report('Hub disconnected, retrying')
    try { await retry(randomInt(Math.floor(ceiling / 2), ceiling + 1), undefined, { signal }) }
    catch (error) {
      if (signal?.aborted) return
      throw error
    }
    ceiling = Math.min(30_000, ceiling * 2)
  }
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (process.platform !== 'linux' || major < 22 || (major === 22 && minor < 15)) {
    console.error('Host agent requires Linux and Node.js 22.15 or newer')
    process.exitCode = 1
    return
  }
  const rawArgs = process.argv.slice(2)
  const allowInsecureFlag = rawArgs.includes('--allow-insecure-http')
  const allowInsecureHttp = allowInsecureFlag || process.env.SHILOH_ALLOW_INSECURE_HTTP === '1'
  const args = rawArgs.filter(arg => arg !== '--allow-insecure-http')
  const enrolling = args[0] === '--enroll-stdin'
  const enrollOnly = args.length === 2 && args[1] === '--enroll-only'
  if (args.length && (!enrolling || (args.length !== 1 && !enrollOnly))) {
    console.error('Usage: node scripts/host-agent.mjs [--allow-insecure-http] [--enroll-stdin [--enroll-only]]')
    process.exitCode = 1
    return
  }
  if (allowInsecureHttp) console.error('Warning: plaintext HTTP mode enabled (--allow-insecure-http). Switch to HTTPS when ready.')
  const stateRoot = process.env.XDG_STATE_HOME
  const directory = join(stateRoot && isAbsolute(stateRoot) ? stateRoot : join(homedir(), '.local', 'state'), 'shiloh-host-agent')
  const store = createHostStore(directory)
  if (enrolling) {
    let bundle = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      bundle += chunk
      if (bundle.length > 4096) throw new Error('Enrollment input too large')
    }
    await enrollHost(bundle, store, { allowInsecureHttp })
    console.error('Linux host enrolled')
    if (enrollOnly) return
  }
  const controller = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())
  await runHost(store, { signal: controller.signal, allowInsecureHttp, report: message => console.error(message) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Host agent stopped. Check local state, invitation, or Hub access.')
    process.exitCode = 1
  })
}
