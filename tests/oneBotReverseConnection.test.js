import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'
import { createOneBotConnection } from '../dist/backend/adapters/oneBotConnection.js'
import { account, address, event, headers, login, peerAt, token, waitFor } from './helpers/oneBotReverseFixture.js'

function adapterAt(url, callbacks = {}) {
  return createOneBotConnection({
    connection: { id: 'reverse', account }, url, transport: 'reverse-websocket', accessToken: token,
    onDisconnect() {}, onReconnect() {}, onError() {}, onEventError() {}, ...callbacks,
  })
}

function rejectUpgrade(url, suppliedHeaders = headers) {
  return new Promise((resolve, reject) => {
    const peer = new WebSocket(url, { headers: suppliedHeaders })
    peer.on('error', () => {})
    peer.on('unexpected-response', (_request, response) => {
      response.resume()
      peer.terminate()
      resolve(response.statusCode)
    })
    peer.once('open', () => { peer.terminate(); reject(new Error('unexpected upgrade')) })
  })
}

test('reverse OneBot authenticates upgrades and login before events and shares guarded delivery', { timeout: 15_000 }, async t => {
  const url = await address()
  const received = [], requests = []
  const adapter = adapterAt(url)
  t.after(() => adapter.stop())
  const started = adapter.start(async incoming => { received.push(incoming) })
  // Attach a handler before any assertion can interrupt initial authentication.
  void started.catch(() => {})
  let pendingLogin
  const peer = await peerAt(t, url, (client, request) => {
    requests.push(request)
    if (request.action === 'get_login_info') pendingLogin = request
    else client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: { message_id: 'sent-17' } }))
  })
  await waitFor(() => pendingLogin, 'login request')
  peer.send(JSON.stringify(event('before-login')))
  assert.equal(adapter.isReady(), false)
  for (const [candidate, supplied, status] of [
    [url + '?token=wrong', headers, 404],
    [url + '/other', headers, 404],
    [url, { ...headers, Authorization: 'Bearer wrong' }, 401],
    [url, { ...headers, 'X-Self-ID': '987654321' }, 401],
    [url, { ...headers, 'X-Client-Role': 'Event' }, 401],
    [url, headers, 409],
  ]) assert.equal(await rejectUpgrade(candidate, supplied), status)
  login(peer, pendingLogin)
  await started
  peer.send(JSON.stringify(event('after-login')))
  await waitFor(() => received.length === 1, 'verified inbound message')
  assert.equal(received[0].message.messageId, 'after-login')
  assert.equal(adapter.botName, '反向测试')
  const action = { version: 1, kind: 'message.send', target: { account, kind: 'group', id: '315320' },
    parts: [{ kind: 'text', text: '反向回复' }] }
  assert.equal((await adapter.actions.send(action, { isCurrent: () => false })).state, 'failed')
  const receipt = await adapter.actions.send(action, { isCurrent: () => true })
  assert.equal(receipt.state, 'sent')
  assert.equal(receipt.messageId, 'sent-17')
  assert.deepEqual(requests.map(row => row.action), ['get_login_info', 'send_group_msg'])
  const status = await new Promise((resolve, reject) => {
    const request = get(url.replace('ws:', 'http:'), response => { response.resume(); resolve(response.statusCode) })
    request.on('error', reject)
  })
  assert.equal(status, 404)
})

test('OneBot backpressure preserves ordinary FIFO and admits recall and privacy control during a QQ API read', { timeout: 15_000 }, async t => {
  const url = await address()
  const admitted = [], failures = []
  const first = Promise.withResolvers()
  let pressures = 0, heldRead
  const adapter = adapterAt(url, {
    onAdmissionPressure() { pressures++ },
    onEventError(event) { failures.push(event) },
  })
  t.after(() => { first.resolve(); adapter.stop() })
  const started = adapter.start(async incoming => {
    if (incoming.kind === 'recall') { admitted.push('recall'); return }
    const { messageId, text } = incoming.message
    if (messageId === '1') await first.promise
    admitted.push(text === '#禁用我的记忆' ? 'privacy' : messageId)
  })
  void started.catch(() => {})
  const peer = await peerAt(t, url, (client, request) => {
    if (request.action === 'get_login_info') login(client, request)
    else heldRead = () => client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: { message_id: 'sent-during-pressure' } }))
  })
  await started
  for (let id = 1; id <= 350; id++) peer.send(JSON.stringify(event(String(id))))
  await waitFor(() => pressures > 0, 'backpressure begins while the first message is blocked')
  const send = adapter.actions.send({ version: 1, kind: 'message.send', target: { account, kind: 'group', id: '315320' }, parts: [{ kind: 'text', text: '测试' }] })
  await waitFor(() => heldRead, 'outstanding OneBot API request')
  peer.send(JSON.stringify({ post_type: 'notice', notice_type: 'group_recall', self_id: account.id, group_id: '315320', message_id: '350' }))
  peer.send(JSON.stringify({ ...event('351'), message: '#禁用我的记忆' }))
  await waitFor(() => admitted.length === 2 && pressures > 0, 'controls bypass the blocked message lane')
  assert.deepEqual(admitted, ['recall', 'privacy'])
  heldRead()
  assert.equal((await send).state, 'sent')
  first.resolve()
  await waitFor(() => admitted.length === 352, 'ordinary backlog drains')
  assert.deepEqual(admitted.slice(2), Array.from({ length: 350 }, (_, index) => String(index + 1)))
  assert.deepEqual(failures, [])
})

test('reverse OneBot reconnect rechecks identity and never replays an uncertain send', { timeout: 15_000 }, async t => {
  const url = await address()
  let disconnected = 0, reconnected = 0, fatal = 0
  const adapter = adapterAt(url, {
    onDisconnect() { disconnected++ }, onReconnect() { reconnected++ }, onError() { fatal++ },
  })
  t.after(() => adapter.stop())
  const started = adapter.start(async () => {})
  void started.catch(() => {})
  let sends = 0
  const first = await peerAt(t, url, (client, request) => {
    if (request.action === 'get_login_info') login(client, request)
    else { sends++; client.terminate() }
  })
  await started
  const action = { version: 1, kind: 'message.send', target: { account, kind: 'group', id: '315320' },
    parts: [{ kind: 'text', text: '结果未知的回复' }] }
  assert.equal((await adapter.actions.send(action)).state, 'unknown')
  await waitFor(() => disconnected === 1, 'disconnect callback')
  assert.equal(adapter.isReady(), false)
  const second = await peerAt(t, url, (client, request) => {
    assert.equal(request.action, 'get_login_info')
    login(client, request)
  })
  await waitFor(() => reconnected === 1, 'reverified connection')
  assert.equal(adapter.isReady(), true)
  assert.equal(sends, 1)
  second.terminate()
  await waitFor(() => disconnected === 2, 'second disconnect')
  await peerAt(t, url, (client, request) => login(client, request, '987654321'))
  await waitFor(() => fatal === 1, 'wrong login account stops connection')
  assert.equal(adapter.isReady(), false)
  assert.equal((await adapter.actions.send(action)).state, 'failed')
})

test('OneBot defers model work per conversation while keeping ordered admission and recall priority', { timeout: 15_000 }, async t => {
  const url = await address()
  const slow = Promise.withResolvers()
  const abortObserved = Promise.withResolvers()
  const admissions = [], started = [], finished = []
  const adapter = adapterAt(url)
  t.after(() => { slow.resolve(); adapter.stop() })
  const running = adapter.start(async (incoming, deferWork) => {
    if (incoming.kind === 'recall') { admissions.push('recall'); return }
    const id = incoming.message.messageId
    admissions.push(id)
    assert.equal(typeof deferWork, 'function')
    deferWork(async signal => {
      started.push(id)
      if (id === 'a1') await slow.promise
      if (id === 'b2') await new Promise(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', resolve, { once: true })
      }).then(() => abortObserved.resolve())
      finished.push(id)
    })
  })
  void running.catch(() => {})
  const peer = await peerAt(t, url, (client, request) => login(client, request))
  await running
  for (const payload of [event('a1'), event('a2'), { ...event('b1'), group_id: '315321' }]) peer.send(JSON.stringify(payload))
  await waitFor(() => finished.includes('b1'), 'group B finishes while group A is held')
  assert.deepEqual(admissions, ['a1', 'a2', 'b1'])
  assert.deepEqual(started, ['a1', 'b1'])
  peer.send(JSON.stringify({ post_type: 'notice', notice_type: 'group_recall', self_id: account.id, group_id: '315320', message_id: 'a2' }))
  await waitFor(() => admissions.includes('recall'), 'recall bypasses group A work')
  slow.resolve()
  await waitFor(() => finished.includes('a2'), 'group A resumes in order')
  assert.deepEqual(finished, ['b1', 'a1', 'a2'])

  peer.send(JSON.stringify({ ...event('b2'), group_id: '315321' }))
  peer.send(JSON.stringify({ ...event('b3'), group_id: '315321' }))
  await waitFor(() => admissions.includes('b3') && started.includes('b2'), 'group B queues a second item')
  adapter.stop()
  await abortObserved.promise
  assert.ok(!started.includes('b3'))
})

test('OneBot caches only configured QQ names and ignores replies from a retired socket', { timeout: 15_000 }, async t => {
  const url = await address()
  const group = { account, kind: 'group', id: '315320' }
  const outsideList = { ...group, id: '315322' }
  const wrongReply = { ...group, id: '315323' }
  const friend = { account, kind: 'private', id: '324152' }
  const unbound = { ...group, id: '315321' }
  const foreign = { ...group, account: { ...account, id: '987654321' } }
  const adapter = adapterAt(url, { conversationNameTargets: [group, outsideList, wrongReply, friend, foreign] })
  t.after(() => adapter.stop())
  const started = adapter.start(async () => {})
  void started.catch(() => {})
  const reply = (peer, request, data) => peer.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: request.echo }))
  let previousRequest
  const first = await peerAt(t, url, (peer, request) => {
    if (request.action === 'get_login_info') login(peer, request)
    if (request.action === 'get_group_list') previousRequest = request
    if (request.action === 'get_friend_list') reply(peer, request, [{ user_id: 324152, nickname: '  第一位好友  ' }])
  })
  await started
  await waitFor(() => !!previousRequest && adapter.conversationName(friend) === '第一位好友', 'first name reads')
  assert.equal(adapter.conversationName(group), undefined)
  first.terminate()
  await waitFor(() => !adapter.isReady(), 'first socket retirement')
  const infoRequests = []
  const second = await peerAt(t, url, (peer, request) => {
    if (request.action === 'get_login_info') login(peer, request)
    if (request.action === 'get_group_list') reply(peer, request, [
      { group_id: group.id, group_name: '今天的群名' },
      { group_id: unbound.id, group_name: '不可见群名' },
    ])
    if (request.action === 'get_group_info') {
      const id = request.params.group_id
      infoRequests.push(id)
      reply(peer, request, id === outsideList.id
        ? { group_id: Number(id), group_name: '单群资料中的群名' }
        : { group_id: unbound.id, group_name: '错群资料' })
    }
    if (request.action === 'get_friend_list') reply(peer, request, [{ user_id: friend.id, nickname: '更新后的昵称' }])
  })
  await waitFor(() => adapter.conversationName(group) === '今天的群名' &&
    adapter.conversationName(friend) === '更新后的昵称' && adapter.conversationName(outsideList) === '单群资料中的群名' &&
    infoRequests.length === 2, 'refreshed conversation names')
  reply(second, previousRequest, [{ group_id: group.id, group_name: '过期的群名' }])
  await delay(40)
  assert.equal(adapter.conversationName(group), '今天的群名')
  assert.deepEqual(infoRequests, [outsideList.id, wrongReply.id])
  assert.equal(adapter.conversationName(wrongReply), undefined)
  assert.equal(adapter.conversationName(unbound), undefined)
  assert.equal(adapter.conversationName(foreign), undefined)
})

test('reverse OneBot stop cancels initial verification and releases the listening address', { timeout: 10_000 }, async t => {
  const url = await address()
  const adapter = adapterAt(url)
  t.after(() => adapter.stop())
  const started = adapter.start(async () => {})
  const failed = assert.rejects(started, /未能验证 QQ 账号|连接已停止/)
  await peerAt(t, url)
  adapter.stop()
  assert.equal(adapter.isReady(), false)
  await failed
  const server = createServer()
  t.after(() => server.close())
  server.listen(Number(new URL(url).port), '127.0.0.1')
  await once(server, 'listening')
})

test('the standalone listener survives a wrong peer and the initial login deadline', { timeout: 25_000 }, async t => {
  const url = await address()
  const adapter = adapterAt(url, { keepReverseListenerWaiting: true, onError() { assert.fail('the listener should stay open') } })
  t.after(() => adapter.stop())
  const started = adapter.start(async () => {})
  let done = false
  void started.then(() => { done = true }, () => { done = true })
  const bad = await peerAt(t, url, (client, request) => login(client, request, '987654321'))
  await waitFor(() => bad.readyState === WebSocket.CLOSED, 'unverified peer removed')
  await delay(15_100)
  assert.equal(adapter.isReady(), false)
  assert.equal(done, false)
  await peerAt(t, url, login)
  await started
  assert.equal(adapter.isReady(), true)
})

test('an offline reverse listener lets a second account verify and the first account reconnect later', { timeout: 10_000 }, async t => {
  const url = await address(), companionUrl = await address()
  const companion = { ...account, id: '987654321' }
  const first = adapterAt(url, { startOffline: true })
  const second = adapterAt(companionUrl, { connection: { id: 'companion', account: companion }, startOffline: true })
  t.after(() => { first.stop(); second.stop() })
  await Promise.all([first.start(async () => {}), second.start(async () => {})])
  assert.equal(first.isReady(), false)
  assert.equal(second.isReady(), false)
  await peerAt(t, companionUrl, (client, request) => login(client, request, companion.id), undefined, { ...headers, 'X-Self-ID': companion.id })
  await waitFor(() => second.isReady(), 'second account ready')
  assert.equal(first.isReady(), false)
  await peerAt(t, url, login)
  await waitFor(() => first.isReady(), 'first account ready')
})

test('uncertain group text is confirmed only by a single exact, self-authored history match', { timeout: 10_000 }, async t => {
  const url = await address(), time = Math.floor(Date.now() / 1000)
  const target = { account, kind: 'group', id: '315320' }, body = '已安排组队'
  const matched = { message_type: 'group', message_id: 870000001, group_id: target.id, time, self_id: account.id, user_id: account.id,
    sender: { user_id: account.id }, message: [{ type: 'text', data: { text: body } }] }
  const wrongGroup = { ...matched, message_id: 870000002, group_id: '315321' }
  const wrongAuthor = { ...matched, message_id: 870000003, sender: { user_id: '987654321' } }
  const mentioned = { ...matched, message_id: 870000005, message: [{ type: 'at', data: { qq: 315321 } }, ...matched.message] }
  const adapter = adapterAt(url)
  t.after(() => adapter.stop())
  const started = adapter.start(async () => {})
  let ambiguous = false
  await peerAt(t, url, (client, request) => {
    if (request.action === 'get_login_info') return login(client, request)
    assert.equal(request.action, 'get_group_msg_history')
    assert.equal(String(request.params.group_id), target.id)
    client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo,
      data: { messages: [wrongGroup, wrongAuthor, matched, mentioned, ...(ambiguous ? [{ ...matched, message_id: 870000004 }] : [])] } }))
  })
  await started
  const guard = { signal: new AbortController().signal, isCurrent: () => true }
  const proof = { sha256: createHash('sha256').update(body).digest('hex'), from: time * 1000, until: time * 1000 + 60_000 }
  assert.equal((await adapter.findOwnTextDelivery(target, proof, guard))?.messageId, '870000001')
  assert.equal((await adapter.findOwnTextDelivery(target, { ...proof, mentionId: '315321' }, guard))?.messageId, '870000005')
  assert.equal(await adapter.findOwnTextDelivery(target, { ...proof, mentionId: '315322' }, guard), undefined)
  ambiguous = true
  assert.equal(await adapter.findOwnTextDelivery(target, proof, guard), undefined)
})

test('a retired socket cannot disconnect an immediately restarted OneBot adapter', { timeout: 10_000 }, async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(server, 'listening')
  t.after(async () => {
    for (const peer of server.clients) peer.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  let disconnected = 0
  server.on('connection', peer => peer.on('message', frame => login(peer, JSON.parse(frame))))
  const adapter = adapterAt(`ws://127.0.0.1:${server.address().port}`, {
    transport: 'forward-websocket', onDisconnect() { disconnected++ },
  })
  t.after(() => adapter.stop())
  await adapter.start(async () => {})
  adapter.stop()
  assert.equal(adapter.isReady(), false)
  await adapter.start(async () => {})
  assert.equal(adapter.isReady(), true)
  assert.equal(disconnected, 0)
})

for (const transport of ['forward-websocket', 'reverse-websocket']) {
  test(`${transport} keeps two valid inline images within their binary size limit`, { timeout: 15_000 }, async t => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64')
    const image = marker => {
      const bytes = Buffer.alloc(2 * 1024 * 1024)
      png.copy(bytes)
      bytes[bytes.length - 1] = marker
      return bytes.toString('base64')
    }
    const images = [image(1), image(2)]
    const url = await address()
    let sourceImages = images
    const respond = (peer, request) => {
      if (request.action === 'get_login_info') return login(peer, request)
      assert.equal(request.action, 'get_msg')
      peer.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: {
        message_type: 'group', group_id: '315320', message_id: 17, time: Math.floor(Date.now() / 1000),
        sender: { user_id: '324152' },
        message: sourceImages.map(base64 => ({ type: 'image', data: { file: `base64://${base64}` } })),
      } }))
    }
    let server
    if (transport === 'forward-websocket') {
      server = new WebSocketServer({ port: Number(new URL(url).port), host: '127.0.0.1' })
      await once(server, 'listening')
      server.on('connection', peer => peer.on('message', frame => respond(peer, JSON.parse(frame))))
      t.after(async () => {
        for (const peer of server.clients) peer.terminate()
        await new Promise(resolve => server.close(resolve))
      })
    }
    // Exercise the public transport selector rather than a private session helper.
    const selected = adapterAt(url, { transport })
    t.after(() => selected.stop())
    const started = selected.start(async () => {})
    void started.catch(() => {})
    if (transport === 'reverse-websocket') await peerAt(t, url, respond)
    await started
    const target = { account, kind: 'group', id: '315320' }
    const guard = { isCurrent: () => true, allowsSource: async () => true }
    const result = await selected.readMessageImages(target, '17', guard)
    assert.equal(result?.length, 2)
    assert.deepEqual(result.map(row => row.base64), images)
    assert.equal(selected.isReady(), true)
    sourceImages = [Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 + 1 - png.length)]).toString('base64')]
    assert.equal(await selected.readMessageImages(target, '17', guard), undefined)
    assert.equal(selected.isReady(), true)
  })
}
