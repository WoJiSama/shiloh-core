import dns from 'node:dns/promises'
import { addAbortListener, once } from 'node:events'
import type { IncomingMessage } from 'node:http'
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

export function normalizePrivateModelEndpoint(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//iu.test(value) ||
    /[\s\\?#\x00-\x1f\x7f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(value)) throw invalid()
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
  if (!remote || net.isIP(remote) !== family || !publicAddress(remote)) throw blocked()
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
  return sendPrivateModelRequest(base, 'chat/completions', key, signal, body, stream)
}

export function probePrivateModel(base: URL, key: string, signal: AbortSignal): Promise<Response> {
  return sendPrivateModelRequest(base, 'models', key, signal)
}

async function sendPrivateModelRequest(base: URL, resource: 'chat/completions' | 'models', key: string, signal: AbortSignal,
  body?: string, stream = false): Promise<Response> {
  const url = new URL(resource, normalizePrivateModelEndpoint(base.href))
  const hostname = hostnameOf(url)
  let socket: net.Socket | undefined
  let secure: tls.TLSSocket | undefined
  let dispatched = false
  try {
    const { address, family } = await approvedAddress(hostname, signal)
    signal.throwIfAborted()
    socket = net.connect({ host: address, family, port: Number(url.port || 443), autoSelectFamily: false })
    await once(socket, 'connect', { signal })
    verifyPeer(socket, address, family)
    secure = tls.connect({
      socket, host: hostname, rejectUnauthorized: true,
      ...(!net.isIP(hostname) ? { servername: hostname } : {}),
      checkServerIdentity: (_, certificate) => tls.checkServerIdentity(hostname, certificate),
    })
    await once(secure, 'secureConnect', { signal })
    verifyPeer(secure, address, family)
    signal.throwIfAborted()
    const connected = secure
    dispatched = true
    return await new Promise<Response>((resolve, reject) => {
      // The checked TLS connection is the only connection the HTTP client can use.
      let receivedHeaders = false
      const request = https.request(url, {
        createConnection: () => connected, method: body === undefined ? 'GET' : 'POST', signal, maxHeaderSize: 16 * 1024,
        headers: {
          authorization: 'Bearer ' + key, accept: stream ? 'text/event-stream, application/json' : 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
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
