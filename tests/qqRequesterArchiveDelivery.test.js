import assert from 'node:assert/strict'
import test from 'node:test'
import { sha, waitFor } from './helpers/requesterArchiveFixture.mjs'
import { account, compiled, createOneBotConnection, occurredAt, sender, socketFixture, success, target, requesterArchive } from './helpers/oneBotFileDeliveryFixture.mjs'

const { createQqRequesterArchiveDeliveryPort } = await import(compiled('adapters/qqRequesterArchiveDelivery.js'))
const { withDeliveryGuard, queuedDeliveryAllowed } = await import(compiled('modules/messaging/infrastructure/deliveryScope.js'))

const { action, message } = requesterArchive

function bridgeFixture(stage) {
  const stages = [], contexts = []; let released = 0
  return { stages, contexts, released: () => released, bridge: { async stage(value, context) {
    stages.push(value); contexts.push(context)
    return stage ? stage(value, context) : { nativeUrl: 'http://127.0.0.1:4242/zip/' + 'a'.repeat(64), async release() { released++ } }
  }, async close() {} } }
}
function direct(options = {}) {
  const f = options.fixture ?? bridgeFixture(), reads = [], sends = []
  const send = createQqRequesterArchiveDeliveryPort({ account, connectionId: 'zip-local', bridge: f.bridge,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.allowsText ? { allowsText: options.allowsText } : {}),
    async readApi(native, params, scope) { reads.push({ native, params, scope }); return options.read ? options.read(reads.length, scope) : message() },
    async sendApi(native, params, scope) { sends.push({ native, params, scope }); return options.send ? options.send(params, scope) : success() },
  })
  return { ...f, reads, sends, send }
}

test('source is verified around staging and native upload, with TEMP-compatible original private sender parameters', async () => {
  const order = [], f = bridgeFixture(async value => {
    order.push('stage'); assert.equal(value.mime, 'application/zip')
    return { nativeUrl: 'http://127.0.0.1:4242/zip/' + 'a'.repeat(64), async release() { order.push('release') } }
  })
  const d = direct({ fixture: f, read() { order.push('get_msg'); return message() }, send(params, scope) {
    order.push('upload_private_file'); assert.equal(scope.timeoutMs, 600000); assert.equal(scope.isCurrent(), true)
    assert.equal(queuedDeliveryAllowed(), true); assert.deepEqual(Object.keys(params), ['user_id', 'file', 'name'])
    return success()
  } })
  assert.deepEqual(await d.send(action()), { state: 'uploaded', fileId: 'native-file-17' })
  assert.deepEqual(order, ['get_msg', 'stage', 'get_msg', 'upload_private_file', 'get_msg', 'release'])
  assert.equal(d.sends.length, 1); assert.equal(d.sends[0].params.user_id, sender.id); assert.equal(d.sends[0].params.group_id, undefined)
  assert.ok(d.reads.every(row => row.native === 'get_msg' && row.params.message_id === 71 && row.scope.timeoutMs === 1500))
})

test('only genuine private native file_id proves uploaded; handler ambiguity remains unknown without fallback', async () => {
  const responses = [
    [success(), 'uploaded'], [{ status: 'ok', retcode: 0, data: { message_id: 1 } }, 'unknown'],
    [{ status: 'ok', retcode: 0, data: { file_id: null } }, 'unknown'], [{ status: 'ok', retcode: 0, data: { file_id: 'has space' } }, 'unknown'],
    [{ status: 'ok', retcode: 0, data: { file_id: 'file', user_id: '999999' } }, 'unknown'],
    [{ status: 'ok', retcode: 0, data: { file_id: 'file', group_id: target.id } }, 'unknown'],
    [{ status: 'failed', retcode: 1200, message: 'secret native error' }, 'unknown'], [{ status: 'failed', retcode: 1400 }, 'failed'],
    [{ state: 'failed', code: 'onebot_disconnected' }, 'failed'], [undefined, 'unknown'],
  ]
  for (const [response, state] of responses) {
    const d = direct({ send: () => response }); assert.equal((await d.send(action())).state, state)
    assert.equal(d.sends.length, 1); assert.equal(d.released(), 1)
  }
})

test('all source identity mismatches, self requests and private or cross-binding targets fail before upload', async () => {
  for (const extra of [{ group_id: '999999' }, { user_id: '999999' }, { sender: { user_id: '999999' } }, { message_id: 72 },
    { self_id: '999999' }, { time: occurredAt / 1000 + 1 }, { message_type: 'private' }, { message_sent_type: 'self' }]) {
    const d = direct({ read: () => message(extra) }); assert.equal((await d.send(action())).state, 'failed'); assert.equal(d.stages.length, 0); assert.equal(d.sends.length, 0)
  }
  for (const mutate of [a => { a.target.kind = 'private' }, a => { a.binding.connectionId = 'other' }, a => { a.source.sender = account },
    a => { a.source.messageId = '2147483648' }, a => { a.source.messageId = '071' }, a => { a.target.account.id = '999999' }, a => { delete a.binding },
    a => { a.archive.name = '../owned.zip' }]) {
    const d = direct(), value = action(); mutate(value); assert.equal((await d.send(value)).state, 'failed'); assert.equal(d.reads.length, 0)
  }
})

test('source body changes before dispatch fail; changes after dispatch freeze as unknown', async () => {
  for (const changedAt of [2, 3]) {
    const d = direct({ read: count => message(count >= changedAt ? { message: 'changed' } : {}) })
    assert.equal((await d.send(action())).state, changedAt === 2 ? 'failed' : 'unknown')
    assert.equal(d.sends.length, changedAt === 2 ? 0 : 1); assert.equal(d.released(), 1)
  }
})

test('Core neutral source text digest rejects a replacement already present at the adapter first read', async () => {
  const expected = action(); expected.source.textSha256 = sha(Buffer.from('magnet request'))
  const unchanged = direct({ read: () => message({ raw_message: 'ignored raw native text' }) })
  assert.equal((await unchanged.send(expected)).state, 'uploaded'); assert.equal(unchanged.reads.length, 3)
  const changed = direct({ read: () => message({ message: [{ type: 'text', data: { text: 'same identity, replacement source' } }] }) })
  assert.equal((await changed.send(expected)).state, 'failed'); assert.equal(changed.reads.length, 1)
  assert.equal(changed.stages.length, 0); assert.equal(changed.sends.length, 0)
})

test('source digest uses the same CQ decoding as Core and rejects malformed, wrong and getter digests', async () => {
  const expected = action(); expected.source.textSha256 = sha(Buffer.from('magnet [request] & raw'))
  const cq = direct({ read: () => message({ message: '[CQ:reply,id=12][CQ:at,qq=123456789]magnet &#91;request&#93; &amp; raw', raw_message: 'not neutral text' }) })
  assert.equal((await cq.send(expected)).state, 'uploaded')
  for (const digest of ['0'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', undefined, 123]) {
    const value = action(); value.source.textSha256 = digest
    const d = direct(); assert.equal((await d.send(value)).state, 'failed'); assert.equal(d.stages.length, 0); assert.equal(d.sends.length, 0)
    if (digest !== '0'.repeat(64)) assert.equal(d.reads.length, 0)
  }
  let accessed = false
  const value = action(); Object.defineProperty(value.source, 'textSha256', { enumerable: true, get() { accessed = true; throw Error('secret') } })
  const d = direct(); assert.equal((await d.send(value)).state, 'failed'); assert.equal(accessed, false); assert.equal(d.reads.length, 0)
})

test('host filename policy is checked before preparation and again before native dispatch', async () => {
  const denied = direct({ allowsText: () => false })
  assert.equal((await denied.send(action())).state, 'failed'); assert.equal(denied.stages.length, 0); assert.equal(denied.reads.length, 0)
  let allowed = true, finish, released = 0
  const f = bridgeFixture(() => new Promise(resolve => { finish = resolve })), d = direct({ fixture: f, allowsText: name => allowed && name.endsWith('.zip') })
  const pending = d.send(action()); await waitFor(() => finish); allowed = false
  finish({ nativeUrl: 'http://127.0.0.1/private', async release() { released++ } })
  assert.equal((await pending).state, 'failed'); assert.equal(d.sends.length, 0); assert.equal(released, 1)
})

test('source and binding mutations during stage cancel prepared uploads; late leases are released', async () => {
  for (const mutate of [a => { a.source.sender.id = '999999' }, a => { a.source.occurredAt++ }, a => { a.binding.revision = 'r2' },
    a => { a.target.id = '999999' }, a => { a.archive.name = 'replacement.zip' }]) {
    let finish, releases = 0
    const f = bridgeFixture(() => new Promise(resolve => { finish = resolve })), d = direct({ fixture: f }), value = action(), pending = d.send(value)
    await waitFor(() => finish); mutate(value)
    assert.equal((await pending).state, 'failed'); assert.equal(d.sends.length, 0)
    finish({ nativeUrl: 'http://127.0.0.1/late', async release() { releases++ } }); await waitFor(() => releases === 1)
  }
})

test('one active plus four waiting covers source read and staging; cancelled queued work frees slots', async () => {
  let finish
  const d = direct({ read: count => count === 1 ? new Promise(resolve => { finish = resolve }) : message() }), first = d.send(action())
  await waitFor(() => finish)
  const controllers = Array.from({ length: 4 }, () => new AbortController()), pending = controllers.map(c => d.send(action(), { signal: c.signal }))
  assert.deepEqual(await d.send(action()), { state: 'failed', code: 'requester_archive_busy' }); assert.equal(d.stages.length, 0)
  controllers[0].abort(); assert.equal((await pending[0]).state, 'failed')
  const extra = new AbortController(), replacement = d.send(action(), { signal: extra.signal })
  controllers.slice(1).forEach(c => c.abort()); extra.abort()
  assert.ok((await Promise.all([...pending.slice(1), replacement])).every(row => row.state === 'failed'))
  finish(message()); assert.equal((await first).state, 'uploaded'); assert.equal(d.sends.length, 1)
})

test('each queued archive retains its authorization scope after the previous caller is revoked', async () => {
  let finish, firstCurrent = true
  const d = direct({ send: () => d.sends.length === 1 ? new Promise(resolve => { finish = resolve }) : success() })
  const first = withDeliveryGuard(() => firstCurrent, () => d.send(action())); await waitFor(() => finish)
  const second = withDeliveryGuard(() => true, () => d.send(action())); firstCurrent = false
  assert.equal((await first).state, 'unknown'); assert.equal((await second).state, 'uploaded')
  assert.equal(d.sends.length, 2); finish(success())
})

test('abort after dispatch and native deadline freeze without retries and release resources', async () => {
  for (const mode of ['abort', 'timeout']) {
    let started = false
    const controller = new AbortController(), d = direct({ ...(mode === 'timeout' ? { timeoutMs: 70 } : {}), send() { started = true; return new Promise(() => {}) } })
    const pending = d.send(action(), { signal: controller.signal }); await waitFor(() => started)
    if (mode === 'abort') controller.abort()
    assert.equal((await pending).state, 'unknown'); assert.equal(d.sends.length, 1); assert.equal(d.released(), 1)
  }
})

test('hostile getters, Proxy AbortSignals and oversized native sources return closed failures', async () => {
  for (const guard of [{ get signal() { throw Error('secret') } }, { get isCurrent() { throw Error('secret') } }, { signal: new Proxy(new AbortController().signal, {}) }]) {
    const d = direct(); await assert.doesNotReject(async () => assert.equal((await d.send(action(), guard)).state, 'failed')); assert.equal(d.reads.length, 0)
  }
  const d = direct({ read: () => message({ message: 'a'.repeat(131073) }) })
  assert.equal((await d.send(action())).state, 'failed'); assert.equal(d.sends.length, 0)
})

test('requester archives accept descriptor-safe records and callable guards wrapped in transparent Proxies', async () => {
  let propertyReads = 0, checks = 0
  const descriptorOnly = value => new Proxy(value, {
    get() { propertyReads++; throw Error('unexpected property read') },
  })
  const d = direct({ read() {
    const response = message()
    return { ...response, data: descriptorOnly(response.data) }
  } })
  const guard = new Proxy(() => { checks++; return true }, {})
  assert.equal((await d.send(descriptorOnly(action()), { isCurrent: guard })).state, 'uploaded')
  assert.equal(propertyReads, 0)
  assert.ok(checks > 0)
  assert.equal(d.sends.length, 1)
  assert.equal(d.released(), 1)
})

for (const transport of ['forward-websocket', 'reverse-websocket']) {
  test(`${transport} disconnect after native dispatch returns unknown and never retries`, { timeout: 8000 }, async t => {
    const b = bridgeFixture(), f = await socketFixture(t, transport, requesterArchive, { bridge: b.bridge }, (_request, socket) => { socket.terminate(); return undefined })
    assert.equal((await f.adapter.actions.sendRequesterArchive(action())).state, 'unknown')
    assert.equal(f.requests.filter(row => row.action === 'upload_private_file').length, 1); assert.equal(b.released(), 1)
  })

  test(`${transport} stopping during staging invalidates the captured original socket before upload`, { timeout: 8000 }, async t => {
    let finish, released = 0
    const b = bridgeFixture(() => new Promise(resolve => { finish = resolve })), f = await socketFixture(t, transport, requesterArchive, { bridge: b.bridge }, success)
    const pending = f.adapter.actions.sendRequesterArchive(action()); await waitFor(() => finish); f.adapter.stop()
    assert.equal((await pending).state, 'failed')
    finish({ nativeUrl: 'http://127.0.0.1/late', async release() { released++ } }); await waitFor(() => released === 1)
    assert.equal(f.requests.some(row => row.action === 'upload_private_file'), false)
  })
}

test('OneBot requester archive port is absent without explicit bridge configuration', async () => {
  const adapter = createOneBotConnection({ connection: { id: 'zip-local', account }, url: 'ws://127.0.0.1:31415', onDisconnect() {}, onReconnect() {}, onError() {}, onEventError() {} })
  try { assert.equal(Object.hasOwn(adapter.actions, 'sendRequesterArchive'), false) } finally { adapter.stop() }
})
