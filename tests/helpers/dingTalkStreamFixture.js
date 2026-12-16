import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'
import { createDingTalkConnection } from '../../dist/backend/adapters/dingTalkConnection.js'

export { account, callback, connection, group, openLoopbackStream, privateTarget, sendCallback, waitFor }

const account = { platform: 'dingtalk', namespace: 'ding-corp-a', id: 'test-app' }
const connection = { id: 'work', account, memorySpaceId: 'engineering' }
const group = { account, kind: 'group', id: 'cid-test' }
const privateTarget = { account, kind: 'private', id: 'employee-1' }
const topic = '/v1.0/im/bot/messages/get'
const callback = {
  chatbotCorpId: account.namespace, senderCorpId: account.namespace, robotCode: account.id, msgtype: 'text',
  senderStaffId: 'employee-1', msgId: 'callback-1', conversationType: '2', conversationId: group.id,
  text: { content: '请查研发自测开关' }, isInAtList: true, createAt: Date.now(),
}

async function openLoopbackStream(t, options) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const network = []
  const dingtalk = createDingTalkConnection({ connection, name: '测试助手', clientId: 'test-app', clientSecret: 'test-only',
    ...options,
    openSocket: () => new WebSocket('ws://127.0.0.1:' + server.address().port),
    async fetch(url, options) {
      network.push({ url, body: JSON.parse(options.body) })
      if (url.endsWith('/connections/open')) return Response.json({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'test-ticket' })
      if (url.endsWith('/accessToken')) return Response.json({ accessToken: 'fake-token', expireIn: 7200 })
      return Response.json({ processQueryKey: 'batch-receipt-' + network.length })
    },
  })
  t.after(() => { dingtalk.stop(); for (const client of server.clients) client.terminate(); return new Promise(resolve => server.close(resolve)) })
  return { dingtalk, network, connected: once(server, 'connection').then(([client]) => client) }
}

async function sendCallback(client, data) {
  const messageId = 'stream-' + data.msgId
  const response = once(client, 'message')
  client.send(JSON.stringify({ type: 'CALLBACK', headers: { messageId, topic }, data: JSON.stringify(data) }))
  const [raw] = await response
  const ack = JSON.parse(raw.toString())
  assert.equal(ack.headers.messageId, messageId)
  assert.equal(ack.code, 200, `ACK for ${data.msgId}`)
}

async function waitFor(probe, description) {
  const until = Date.now() + 4000
  while (Date.now() < until) {
    if (await probe()) return
    await delay(20)
  }
  assert.fail('Timed out waiting for ' + description)
}
