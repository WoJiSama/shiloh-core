import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket, { WebSocketServer } from 'ws'
import { archive, sha, waitFor } from './requesterArchiveFixture.mjs'
import { bounded } from './pendingOperation.js'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const release = path.resolve(process.env.SHILOH_AGENT_RELEASE_DIR || repo)
export const compiled = name => pathToFileURL(path.join(release, 'dist/backend', name)).href
export const { createOneBotConnection, openQqGroupLogBridge, openQqRequesterArchiveBridge } = await import(compiled('adapters/oneBotConnection.js'))
const account = { platform: 'qq', namespace: 'global', id: '123456789' }, sender = { ...account, id: '324152' }
const target = { account, kind: 'group', id: '315320' }, occurredAt = 1800000000000
export { account, sender, target, occurredAt }

const logBytes = (size = 128) => Buffer.alloc(size, 'a')
const artifact = (bytes = logBytes()) => ({ name: '跑团记录.txt', mime: 'text/plain', base64: bytes.toString('base64') })
export { artifact, logBytes }

const groupLogBinding = { source: 'configured', id: 'group-log-binding', revision: 'r1', personaId: 'default', agentId: 'alice', connectionId: 'log-local', target }
const groupLogAction = () => ({ version: 1, kind: 'group-log.upload', target: structuredClone(target), binding: structuredClone(groupLogBinding),
  source: { sender: { ...sender }, occurredAt, messageId: '71', textSha256: sha(Buffer.from('.log export current')) }, log: artifact() })
export const success = () => ({ status: 'ok', retcode: 0, data: { file_id: 'native-file-17' } })
const groupLogMessage = extra => ({ status: 'ok', retcode: 0, data: { self_id: account.id, message_type: 'group', group_id: target.id,
  message_id: 71, user_id: sender.id, sender: { user_id: sender.id }, time: occurredAt / 1000, message: [{ type: 'text', data: { text: '.log export current' } }], ...extra } })

const archiveBinding = { source: 'configured', id: 'torrent-binding', revision: 'r1', personaId: 'default', agentId: 'alice', connectionId: 'zip-local', target }
const archiveAction = () => ({ version: 1, kind: 'requester-archive.upload', target: structuredClone(target), binding: structuredClone(archiveBinding),
  source: { sender: { ...sender }, occurredAt, messageId: '71' }, archive: archive() })
const archiveMessage = extra => ({ status: 'ok', retcode: 0, data: { self_id: account.id, message_type: 'group', group_id: target.id,
  message_id: 71, user_id: sender.id, sender: { user_id: sender.id }, time: occurredAt / 1000, message: [{ type: 'text', data: { text: 'magnet request' } }], ...extra } })

export const groupLog = {
  connectionId: groupLogBinding.connectionId, accessToken: 'log-fixture', nickname: 'Group log fixture',
  bridgePort: 'groupLog', action: groupLogAction, message: groupLogMessage,
}
export const requesterArchive = {
  connectionId: archiveBinding.connectionId, accessToken: 'zip-fixture', nickname: 'ZIP fixture',
  bridgePort: 'requesterArchive', action: archiveAction, message: archiveMessage,
}

const maximumFrameBytes = 50 * 1024 * 1024

export async function socketFixture(t, transport, fixture, { bridge, openBridge, directoryPrefix }, handler) {
  let directory, server, adapter, url
  const requests = [], peers = [], pending = new Set(), failures = []
  t.after(async () => {
    try {
      try { adapter?.stop() } finally {
        for (const peer of peers) peer.terminate()
        if (server) await bounded(new Promise(resolve => server.close(resolve)), 'close OneBot WebSocket server', 5_000)
      }
    } finally {
      try {
        try {
          if (bridge) await bounded(bridge.close(), 'close file bridge', 5_000)
        } finally {
          await bounded(Promise.allSettled([...pending]), 'settle OneBot fixture requests', 5_000)
        }
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    }
    if (failures.length) throw new AggregateError(failures, 'OneBot fixture request failed')
  })

  if (openBridge) {
    directory = await mkdtemp(path.join(tmpdir(), directoryPrefix))
    bridge = await openBridge({ directory, listen: { host: '127.0.0.1', port: 0 },
      advertisedOrigin: 'http://127.0.0.1:0', allowedPeers: ['127.0.0.1'] })
  }

  const attach = socket => {
    peers.push(socket)
    socket.on('error', () => {})
    socket.on('message', raw => {
      const operation = (async () => {
        const request = { ...JSON.parse(String(raw)), frameBytes: raw.length }
        requests.push(request)
        const response = request.action === 'get_login_info'
          ? { status: 'ok', retcode: 0, data: { user_id: account.id, nickname: fixture.nickname } }
          : request.action === 'get_msg' ? fixture.message() : await handler(request, socket)
        if (response && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ ...response, echo: request.echo }))
      })()
      pending.add(operation)
      void operation.then(() => pending.delete(operation), error => {
        pending.delete(operation)
        failures.push(error)
        socket.terminate()
      })
    })
    return socket
  }

  if (transport === 'forward-websocket') {
    server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: maximumFrameBytes })
    server.on('connection', attach)
    await bounded(once(server, 'listening'), 'listen for OneBot WebSocket', 5_000)
    url = `ws://127.0.0.1:${server.address().port}`
  } else {
    const allocator = createServer()
    try {
      allocator.listen(0, '127.0.0.1')
      await bounded(once(allocator, 'listening'), 'allocate OneBot reverse port', 5_000)
      url = `ws://127.0.0.1:${allocator.address().port}/onebot`
    } finally {
      await bounded(new Promise(resolve => allocator.close(resolve)), 'close OneBot port allocator', 5_000)
    }
  }

  adapter = createOneBotConnection({ connection: { id: fixture.connectionId, account }, transport, url,
    accessToken: fixture.accessToken, [fixture.bridgePort]: { bridge },
    onDisconnect() {}, onReconnect() {}, onError() {}, onEventError() {} })
  const start = adapter.start(async () => {})
  void start.catch(() => {})
  if (transport === 'reverse-websocket') await waitFor(async () => {
    const socket = attach(new WebSocket(url, { maxPayload: maximumFrameBytes, handshakeTimeout: 1_000,
      headers: { Authorization: `Bearer ${fixture.accessToken}`, 'X-Self-ID': account.id, 'X-Client-Role': 'Universal' } }))
    try { await once(socket, 'open'); return true } catch { socket.terminate(); return false }
  })
  await bounded(start, 'start OneBot file adapter', 5_000)
  return { adapter, requests }
}
