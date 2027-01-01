import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import test from 'node:test'
import { createQqGatewayAdapter } from '../../plugins/channel-qq/adapter/gatewayAdapter.js'
import { createRemoteChannelAdapter } from '../../packages/core/control-plane/channels/infrastructure/remoteChannelAdapter.js'
import { validChannelSignature } from '../../packages/core/control-plane/channels/infrastructure/channelNodeRegistry.js'

test('independent QQ gateway verifies OneBot HTTP delivery and signs both channel directions', async () => {
  const script = pathToFileURL(path.resolve('scripts/qq-gateway.mjs')).href
  const { createQqGateway } = await import(script)
  const now = Date.now()
  const id = 'node'
  const key = randomBytes(32)
  const secret = 'synthetic-onebot-event-secret'
  const accessToken = 'synthetic-onebot-access-token'
  const accountId = '123450'
  const senderId = '123451'
  const address = { accountId, conversationId: senderId, kind: 'direct' } as const
  const events: unknown[] = []
  const delivered: unknown[] = []
  let unavailable = false
  const server: Server = await createQqGateway({ nodeId: id, key, accountId, ownerId: senderId, oneBotSecret: secret,
    oneBotToken: accessToken, oneBotSendUrl: 'https://onebot.example/send_private_msg', callbackUrl: 'https://hub.example/channel/v1/node/inbound',
    createAdapter: createQqGatewayAdapter, now: () => now, fetch: async (url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers)
      if (url.hostname === 'onebot.example') {
        assert.equal(headers.get('authorization'), 'Bearer ' + accessToken)
        if (unavailable) throw new Error('OneBot timeout')
        delivered.push(JSON.parse(String(init.body)))
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 6000 } })
      }
      const body = init.body as Buffer
      assert.equal(validChannelSignature(key, 'inbound', id, headers.get('x-shiloh-channel-timestamp')!, headers.get('x-shiloh-channel-signature')!, body, now), true)
      if (unavailable) return new Response(null, {status: 503})
      events.push(JSON.parse(body.toString('utf8')))
      return new Response(null, { status: 204 })
    } })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  try {
    const bound = server.address()
    assert.ok(bound && typeof bound === 'object')
    const endpoint = 'http://127.0.0.1:' + bound.port
    const body = JSON.stringify({ post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: accountId,
      user_id: senderId, sender: { user_id: senderId }, message_id: '112233', message: [{ type: 'text', data: { text: 'hello' } }] })
    const forged = await fetch(endpoint + '/onebot', { method: 'POST', body, headers: { 'x-signature': 'sha1=forged' } })
    assert.equal(forged.status, 403)
    const real = await fetch(endpoint + '/onebot', { method: 'POST', body,
      headers: { 'x-signature': 'sha1=' + createHmac('sha1', secret).update(body).digest('hex') } })
    assert.equal(real.status, 204)
    assert.deepEqual(events, [{ kind: 'message', address, senderId, messageId: '112233', text: 'hello' }])
    const adapter = createRemoteChannelAdapter({ nodeId: id, endpoint: endpoint + '/outbound', signingKey: key, now: () => now })
    const signal = AbortSignal.timeout(3000)
    const first = await adapter.outbound(address, { kind: 'message', text: 'hello owner' }, signal)
    assert.deepEqual(first, { status: 'sent', messageId: '6000' })
    assert.deepEqual(await adapter.outbound(address, { kind: 'message', text: 'hello owner' }, signal), first)
    assert.equal(delivered.length, 1)
    unavailable = true
    assert.deepEqual(await adapter.outbound(address, { kind: 'message', text: 'another reply' }, signal),
      {status: 'failed', uncertain: true})
    assert.equal((await fetch(endpoint + '/onebot', { method: 'POST', body,
      headers: { 'x-signature': 'sha1=' + createHmac('sha1', secret).update(body).digest('hex') } })).status, 503)
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
})
