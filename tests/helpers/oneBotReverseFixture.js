import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

export { account, address, event, headers, login, peerAt, token, waitFor }

const account = { platform: 'qq', namespace: 'global', id: '123456789' }
const token = 'reverse-local-token'
const headers = { Authorization: `Bearer ${token}`, 'X-Self-ID': account.id, 'X-Client-Role': 'Universal' }
const event = id => ({ post_type: 'message', message_type: 'group', self_id: account.id,
  group_id: '315320', user_id: '324152', message_id: id, time: Math.floor(Date.now() / 1000), message: '反向入站' })

async function address() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return `ws://127.0.0.1:${port}/onebot`
}

async function waitFor(probe, description, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return
    await delay(10)
  }
  assert.fail(`timed out waiting for ${description}`)
}

async function peerAt(t, url, handleRequest, timeoutMs, peerHeaders = headers) {
  let peer
  await waitFor(async () => {
    peer = new WebSocket(url, { headers: peerHeaders })
    const client = peer
    if (handleRequest) client.on('message', frame => handleRequest(client, JSON.parse(frame)))
    try { await once(peer, 'open'); return true }
    catch { peer.terminate(); return false }
  }, 'reverse listener', timeoutMs)
  peer.on('error', () => {})
  t.after(() => peer.terminate())
  return peer
}

const login = (peer, request, userId = account.id) => peer.send(JSON.stringify({
  status: 'ok', retcode: 0, echo: request.echo, data: { user_id: userId, nickname: '反向测试' },
}))
