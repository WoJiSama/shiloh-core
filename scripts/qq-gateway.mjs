import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const sourceId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const qqId = /^[1-9]\d{0,19}$/u
const MAX_BYTES = 16_384
const MAX_ONEBOT_BYTES = 1_048_576
const jsonHeaders = { 'content-type': 'application/json' }
const signature = (key, direction, id, timestamp, body) => createHmac('sha256', key)
  .update('shiloh:channel:' + direction + ':v1\n' + id + '\n' + timestamp + '\n').update(body).digest('base64url')

function equal(value, expected) {
  return typeof value === 'string' && Buffer.byteLength(value) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(expected))
}
function endpoint(value) {
  const url = new URL(value)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
    url.username || url.password || url.search || url.hash) throw new Error('Invalid gateway endpoint')
  return url
}
async function bodyOf(request, maximum) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maximum) throw new Error('Gateway payload exceeds limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function createQqGateway({ nodeId, accountId, ownerId, key, oneBotSecret, oneBotToken, oneBotSendUrl,
  callbackUrl, fetch: send = globalThis.fetch, now = Date.now, createAdapter }) {
  if (!sourceId.test(nodeId) || !qqId.test(accountId) || !qqId.test(ownerId) || !(key instanceof Uint8Array) || key.byteLength < 32 ||
    typeof oneBotSecret !== 'string' || !oneBotSecret.length || typeof oneBotToken !== 'string' || !oneBotToken.length) {
    throw new Error('Invalid QQ gateway configuration')
  }
  const oneBot = endpoint(oneBotSendUrl)
  const callback = endpoint(callbackUrl)
  const createQqGatewayAdapter = createAdapter ?? (await import('../dist/backend/plugins/channel-qq/adapter/gatewayAdapter.js')).createQqGatewayAdapter
  const outbound = new Map()
  const adapter = createQqGatewayAdapter(accountId, async (conversationId, text, signal) => {
    const response = await send(oneBot, { method: 'POST', signal, redirect: 'error',
      headers: { ...jsonHeaders, authorization: 'Bearer ' + oneBotToken },
      body: JSON.stringify({ user_id: conversationId, message: [{ type: 'text', data: { text } }] }),
    })
    if (response.status >= 500 || response.status === 408 || !response.body) throw new Error('Unknown OneBot delivery outcome')
    if (!response.ok) return null
    const receipt = JSON.parse((await bodyOf(response.body, MAX_BYTES)).toString('utf8'))
    return receipt.status === 'ok' && receipt.retcode === 0 ? receipt.data?.message_id : null
  })
  async function receive(request, response) {
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    if (request.url !== '/onebot' && request.url !== '/outbound') {
      response.writeHead(404).end()
      return
    }
    try {
      const raw = await bodyOf(request, request.url === '/onebot' ? MAX_ONEBOT_BYTES : MAX_BYTES)
      const signal = AbortSignal.timeout(request.url === '/onebot' ? 65_000 : 8_000)
      if (request.url === '/onebot') {
        // OneBot HTTP POST uses its configured event secret and signs the raw body.
        const expected = 'sha1=' + createHmac('sha1', oneBotSecret).update(raw).digest('hex')
        if (!equal(request.headers['x-signature'], expected)) { response.writeHead(403).end(); return }
        const event = adapter.inbound(JSON.parse(raw.toString('utf8')))
        if (!event || event.senderId !== ownerId) { response.writeHead(204).end(); return }
        const body = Buffer.from(JSON.stringify(event))
        const timestamp = String(now())
        const receipt = await send(callback, { method: 'POST', signal, redirect: 'error', body,
          headers: { ...jsonHeaders, 'x-shiloh-channel-timestamp': timestamp,
            'x-shiloh-channel-signature': signature(key, 'inbound', nodeId, timestamp, body) } }).catch(() => undefined)
        if (!receipt) { response.writeHead(503).end(); return }
        await receipt.body?.cancel()
        response.writeHead(receipt.ok ? 204 : [403, 503].includes(receipt.status) ? receipt.status : 502).end()
        return
      }
      const timestamp = request.headers['x-shiloh-channel-timestamp']
      if (typeof timestamp !== 'string' || !/^\d{13}$/u.test(timestamp) || Math.abs(now() - Number(timestamp)) > 60_000 ||
        !equal(request.headers['x-shiloh-channel-signature'], signature(key, 'outbound', nodeId, timestamp, raw))) {
        response.writeHead(403).end()
        return
      }
      const { address, message } = JSON.parse(raw.toString('utf8'))
      if (!address || address.conversationId !== ownerId || !message || typeof message.text !== 'string') {
        response.writeHead(403).end()
        return
      }
      for (const [id, entry] of outbound) if (entry.expiresAt < now()) outbound.delete(id)
      const id = createHash('sha256').update(timestamp).update('\n').update(raw).digest('hex')
      let entry = outbound.get(id)
      if (!entry) {
        if (outbound.size >= 1024) { response.writeHead(503).end(); return }
        entry = { expiresAt: Number(timestamp) + 60_000, result: adapter.outbound(address, message, signal) }
        outbound.set(id, entry)
      }
      response.writeHead(200, jsonHeaders).end(JSON.stringify(await entry.result))
    } catch { response.writeHead(400).end() }
  }
  const server = createServer((request, response) => { void receive(request, response) })
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  return server
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = process.env
  try {
    const key = Buffer.from(env.SHILOH_CHANNEL_SIGNING_KEY ?? '', 'base64url')
    const server = await createQqGateway({ nodeId: env.SHILOH_CHANNEL_NODE_ID, accountId: env.ONEBOT_ACCOUNT_ID,
      ownerId: env.ONEBOT_OWNER_ID, key, oneBotSecret: env.ONEBOT_EVENT_SECRET, oneBotToken: env.ONEBOT_ACCESS_TOKEN,
      oneBotSendUrl: env.ONEBOT_SEND_PRIVATE_URL, callbackUrl: env.SHILOH_CHANNEL_CALLBACK_URL })
    const port = Number(env.QQ_GATEWAY_PORT ?? 18711)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port')
    server.on('error', () => { console.error('QQ gateway could not bind'); process.exitCode = 1 })
    server.listen(port, env.QQ_GATEWAY_HOST ?? '127.0.0.1')
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.close(); key.fill(0) })
  } catch { console.error('QQ gateway configuration invalid'); process.exitCode = 1 }
}
