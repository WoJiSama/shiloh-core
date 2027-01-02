import dns from 'node:dns/promises'
import { addAbortListener, once } from 'node:events'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Readable } from 'node:stream'
import tls from 'node:tls'

const ipv4Excluded = new net.BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) ipv4Excluded.addSubnet(network, prefix)

const ipv6Global = new net.BlockList()
ipv6Global.addSubnet('2000::', 3, 'ipv6')
const ipv6Excluded = new net.BlockList()
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  ipv6Excluded.addSubnet(network, prefix, 'ipv6')
}

function publicAddress(address: string) {
  const family = net.isIP(address)
  return family === 4 && !ipv4Excluded.check(address) ||
    family === 6 && ipv6Global.check(address, 'ipv6') && !ipv6Excluded.check(address, 'ipv6')
}

const hostnameOf = (url: URL) => url.hostname.replace(/^\[|\]$/gu, '')
const invalid = () => new Error('invalid_request')
const blocked = () => new Error('Private model endpoint unavailable')

export class PrivateModelConnectError extends Error {}
export class SharedModelConnectError extends Error {}

export type ModelResource = 'chat/completions' | 'models' | 'embeddings' | 'images/generations' | 'images/edits'

const unsafeEndpoint = /[\s\\?#\x00-\x1f\x7f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu

export function normalizePrivateModelEndpoint(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//iu.test(value) || unsafeEndpoint.test(value)) throw invalid()
  let url: URL
  try { url = new URL(value) } catch { throw invalid() }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) throw invalid()
  // Even an empty userinfo component can hide the hostname in display text.
  if (value.slice('https://'.length).split('/', 1)[0]?.includes('@')) throw invalid()
  const hostname = hostnameOf(url).replace(/\.$/u, '')
  if (net.isIP(hostname)) {
    if (!publicAddress(hostname)) throw invalid()
  } else {
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(hostname) ||
      /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/u.test(hostname)) throw invalid()
    url.hostname = hostname
  }
  url.pathname = url.pathname.replace(/\/+$/u, '').replace(/(?:\/(?:chat\/completions|models))+$/u, '') + '/'
  return url
}

export function normalizeSharedModelEndpoint(value: unknown, loopbackPorts: ReadonlySet<number>): URL {
  // Reject ambiguous authority syntax before WHATWG URL parsing repairs it.
  if (typeof value !== 'string' || !/^https?:\/\/[^/@?#]+(?:\/|$)/iu.test(value)) throw invalid()
  let url: URL
  if (/^http:\/\//iu.test(value)) {
    if (value.length > 2048 || unsafeEndpoint.test(value)) throw invalid()
    const authority = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?(?:\/|$)/iu.exec(value)
    if (!authority || !loopbackPorts.has(Number(authority[2] ?? 80))) throw invalid()
    try { url = new URL(value) } catch { throw invalid() }
  } else {
    url = normalizePrivateModelEndpoint(value)
    if (url.port === '0') throw invalid()
  }
  const path = url.pathname.replace(/\/+$/u, '').replace(/(?:\/(?:chat\/completions|models|embeddings|rerank|images\/(?:generations|edits)))+$/u, '')
  url.pathname = path.replace(/^\/+/u, '/') + '/'
  return url
}

async function approvedAddress(hostname: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const family = net.isIP(hostname)
  if (family) {
    if (!publicAddress(hostname)) throw blocked()
    return { address: hostname, family }
  }
  let abort: ReturnType<typeof addAbortListener> | undefined
  try {
    const addresses = await Promise.race([
      dns.lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => { abort = addAbortListener(signal, () => reject(signal.reason)) }),
    ])
    if (!addresses.length || addresses.some(({ address, family }) => net.isIP(address) !== family || !publicAddress(address))) throw blocked()
    return addresses[0]!
  } finally { abort?.[Symbol.dispose]() }
}

function verifyPeer(socket: net.Socket, address: string, family: number) {
  const remote = socket.remoteAddress
  if (!remote || net.isIP(remote) !== family) throw blocked()
  const permitted = new net.BlockList()
  const type = family === 4 ? 'ipv4' : 'ipv6'
  permitted.addAddress(address, type)
  if (!permitted.check(remote, type)) throw blocked()
}

async function readResponse(response: IncomingMessage) {
  const status = response.statusCode ?? 0
  if ((status < 200 || status >= 300 || status === 204 || status === 205) && ![400, 403, 422].includes(status)) {
    response.destroy()
    return new Response(null, { status })
  }
  const contentType = response.headers?.['content-type']
  if (status !== 403) {
    return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
      status, ...(typeof contentType === 'string' ? { headers: { 'content-type': contentType } } : {}),
    })
  }
  const parts: Buffer[] = []
  let received = 0
  try {
    for await (const part of response as AsyncIterable<Buffer>) {
      received += part.byteLength
      if (received > 256 * 1024) throw blocked()
      parts.push(part)
    }
  } catch (error) {
    response.destroy()
    // A 403 remains a refusal even if its optional diagnostic body is unreadable.
    if (status === 403) return new Response(null, { status })
    throw error
  }
  return new Response(new Uint8Array(Buffer.concat(parts, received)), { status })
}

export async function sendPrivateModelChat(base: URL, key: string, body: string, signal: AbortSignal, stream = false): Promise<Response> {
  return sendPinnedModelRequest(new URL('chat/completions', normalizePrivateModelEndpoint(base.href)), key, signal, body, stream)
}

export function probePrivateModel(base: URL, key: string, signal: AbortSignal): Promise<Response> {
  return sendPinnedModelRequest(new URL('models', normalizePrivateModelEndpoint(base.href)), key, signal)
}

export async function sendSharedModelRequest(base: URL, resource: ModelResource, key: string, signal: AbortSignal,
  loopbackPorts: ReadonlySet<number>, body?: string | FormData, stream = false, current?: () => boolean): Promise<Response> {
  try {
    const url = new URL(resource, normalizeSharedModelEndpoint(base.href, loopbackPorts))
    if (typeof body === 'string' || body === undefined) return await sendPinnedModelRequest(url, key, signal, body, stream, undefined, current)
    // Use the platform encoder for multipart boundaries and content disposition.
    const encoded = new Response(body)
    const bytes = Buffer.from(await encoded.arrayBuffer())
    return await sendPinnedModelRequest(url, key, signal, bytes, stream, encoded.headers.get('content-type')!, current)
  } catch (error) {
    if (error instanceof PrivateModelConnectError) throw new SharedModelConnectError('Shared model endpoint unavailable')
    throw error
  }
}

async function sendPinnedModelRequest(url: URL, key: string, signal: AbortSignal,
  body?: string | Buffer, stream = false, contentType = 'application/json', current?: () => boolean): Promise<Response> {
  const hostname = hostnameOf(url)
  const useTls = url.protocol === 'https:'
  let socket: net.Socket | undefined
  let secure: tls.TLSSocket | undefined
  let dispatched = false
  try {
    // HTTP is used only for explicitly provisioned loopback endpoints. Pin localhost directly.
    const loopback = hostname === '::1' ? { address: '::1', family: 6 } : { address: '127.0.0.1', family: 4 }
    const { address, family } = useTls ? await approvedAddress(hostname, signal) : loopback
    signal.throwIfAborted()
    socket = net.connect({ host: address, family, port: Number(url.port || (useTls ? 443 : 80)), autoSelectFamily: false })
    await once(socket, 'connect', { signal })
    verifyPeer(socket, address, family)
    if (useTls) {
      secure = tls.connect({
        socket, host: hostname, rejectUnauthorized: true,
        ...(!net.isIP(hostname) ? { servername: hostname } : {}),
        checkServerIdentity: (_, certificate) => tls.checkServerIdentity(hostname, certificate),
      })
      await once(secure, 'secureConnect', { signal })
      verifyPeer(secure, address, family)
    }
    signal.throwIfAborted()
    if (current && !current()) throw blocked()
    const connected = secure ?? socket
    const client = useTls ? https : http
    dispatched = true
    return await new Promise<Response>((resolve, reject) => {
      // The checked connection is the only connection the HTTP client can use.
      let receivedHeaders = false
      const request = client.request(url, {
        createConnection: () => connected, method: body === undefined ? 'GET' : 'POST', signal, maxHeaderSize: 16 * 1024,
        headers: {
          authorization: 'Bearer ' + key, accept: stream ? 'text/event-stream, application/json' : 'application/json',
          ...(body === undefined ? {} : { 'content-type': contentType, 'content-length': Buffer.byteLength(body) }),
          connection: 'close',
        },
      }, response => {
        receivedHeaders = true
        void readResponse(response).then(resolve, reject)
      })
      request.once('error', error => { if (!receivedHeaders) reject(error) })
      request.once('upgrade', (_response, connection) => { connection.destroy(); reject(blocked()) })
      request.once('close', () => { if (!receivedHeaders) reject(blocked()) })
      request.end(body)
    })
  } catch (error) {
    const connection = secure ?? socket
    connection?.destroy()
    if (!dispatched) throw new PrivateModelConnectError('Private model endpoint unavailable')
    throw error
  }
}
