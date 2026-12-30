import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { allowedAddress, validPublicDns } from './directTls.js'

export function publicCloneHost(remote: string) {
  const url = new URL(remote)
  return url.protocol === 'https:' && !url.port && validPublicDns(url.hostname) ? url.hostname : undefined
}

export async function withWorkspaceCloneProxy<T>(host: string, work: (proxy: string) => Promise<T>): Promise<T> {
  const timer = new AbortController()
  const addresses = await Promise.race([lookup(host + '.', { all: true }),
    delay(5000, [], { signal: timer.signal, ref: false })]).finally(() => timer.abort())
  if (!addresses.length || addresses.some(({ address }) => !allowedAddress(address, true))) {
    throw new Error('workspace_clone_remote_unapproved')
  }
  const { address, family } = addresses[0]!
  const sockets = new Set<Socket>()
  let received = 0
  const byteLimit = 512 * 1024 * 1024
  const proxy = createServer((_, res) => { res.writeHead(405).end() })
  proxy.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.setTimeout(15_000, () => socket.destroy())
  })
  proxy.on('connect', (request, client, head) => {
    if (request.url !== host + ':443' || sockets.size >= 12 || received >= byteLimit) {
      client.destroy()
      return
    }
    const upstream = connect({ host: address, family, port: 443 })
    sockets.add(upstream)
    upstream.once('close', () => sockets.delete(upstream))
    const close = () => { client.destroy(); upstream.destroy() }
    client.on('error', close)
    client.once('close', close)
    upstream.on('error', close)
    upstream.once('close', close)
    upstream.setTimeout(15_000, close)
    upstream.on('data', (bytes: Buffer) => {
      received += bytes.length
      if (received >= byteLimit) close()
    })
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
  })
  await once(proxy.listen(0, '127.0.0.1'), 'listening')
  try {
    return await work('http://127.0.0.1:' + (proxy.address() as AddressInfo).port)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => proxy.close(() => resolve()))
  }
}
