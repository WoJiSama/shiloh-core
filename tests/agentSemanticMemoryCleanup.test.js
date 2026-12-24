import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'
import { historicalVector, readPersistedSemanticState, seedPersistedSemanticState } from './helpers/semanticMemoryStorage.js'

const { createHistoricalSemanticCleanup, agentSemanticMemoryId } = await load('modules/memory/infrastructure/historicalSemanticCleanup.js')
const { semanticCleanupSelector } = await load('modules/memory/infrastructure/historicalSemanticFences.js')
const redisTest = { skip: !redisAvailable, timeout: 20_000 }, prefix = 'agent:semantic-memory:v1', fenceKey = prefix + ':cleanup', catalogKey = prefix + ':catalog'
const stateKey = id => prefix + ':state:' + id, providerId = 'a'.repeat(64), epoch = Date.now()
const account = { platform: 'fixture', namespace: 'cleanup-space', id: 'account-a' }
const deferred = () => Promise.withResolvers()
function scope({ agentId = 'writer', account: selected = account, id = 'room-a', kind = 'group' } = {}) { return { agentId, target: { account: selected, kind, id } } }
function row(id = 'old-row', overrides = {}) { return { messageId: id, authorId: 'subject-a', name: '本人', text: 'orchard original ' + id, at: epoch, ...overrides } }
function state(selected = scope(), rows = [row()]) { return { version: 1, id: agentSemanticMemoryId(selected), scope: selected, rows } }
function guard() { const controller = new AbortController(); return { controller, signal: controller.signal, isCurrent: () => !controller.signal.aborted, async ensureCurrent() { controller.signal.throwIfAborted() } } }
const selector = (overrides = {}) => ({ agentId: 'writer', account, subjectId: 'subject-a', through: epoch, ...overrides })
async function fixture(t, name, wrapped) {
  const redis = await createAgentRedisFixture(t, name), storage = wrapped ? wrapped(redis.storage) : redis.storage
  return { ...redis, storage, store: createHistoricalSemanticCleanup(storage),
    seed: (value, vectors) => seedPersistedSemanticState(redis.reader, redis.prefix, value, vectors),
    persisted: id => readPersistedSemanticState(redis.reader, redis.prefix, id),
    raw: key => redis.reader.get(redis.prefix + key), set: (key, value) => redis.reader.set(redis.prefix + key, value) }
}
test('purge removes original rows and inline or detached vectors while preserving unrelated data byte for byte', redisTest, async t => {
  const f = await fixture(t, 'semantic-cleanup-physical')
  const selected = state(scope(), [row('old', { vector: [1, 0], providerId }), row('fresh', { at: epoch + 1, vector: [0, 1], providerId }), row('other', { authorId: 'subject-b' })])
  const retired = state(scope({ id: 'unbound-old-room' }), [row('retired')])
  const otherAgent = state(scope({ agentId: 'research' })), otherAccount = state(scope({ account: { ...account, id: 'account-b' } }))
  const originalDetached = historicalVector(selected.rows[2])
  await f.seed(selected, { other: originalDetached })
  await f.seed(retired, { retired: 'unreadable historical vector bytes' })
  for (const value of [otherAgent, otherAccount]) await f.seed(value)
  const receipt = await f.store.purgeSubject(selector(), guard())
  assert.deepEqual(receipt, { usage: 'blocked', cleanup: 'completed', removedRows: 2, removedVectors: 2, removedPartitions: 1 })
  assert.equal(await f.persisted(retired.id), undefined)
  assert.deepEqual(await f.persisted(selected.id), { state: { ...selected, rows: selected.rows.slice(1) }, vectors: { other: originalDetached }, revision: 'b'.repeat(32) })
  for (const value of [otherAgent, otherAccount]) assert.deepEqual(JSON.parse(await f.raw(stateKey(value.id))), value)
  const catalog = JSON.parse(await f.raw(catalogKey)); assert.equal(catalog.entries.length, 3); assert.equal(catalog.entries.some(entry => entry.id === retired.id), false)
  const fence = await f.raw(fenceKey); assert.equal(fence.includes('subject-a'), false); assert.equal(fence.includes('account-a'), false)
  const restarted = createHistoricalSemanticCleanup(f.storage)
  const replay = await restarted.purgeSubject(selector({ through: epoch - 1 }), guard()); assert.equal(replay.removedRows, 0)
  assert.equal(await f.raw(stateKey(retired.id)), null)
  assert.deepEqual((await f.persisted(selected.id)).state.rows, selected.rows.slice(1))
  assert.equal(await f.raw(fenceKey), fence)
})

test('full target purge isolates conversation kinds and accounts while omitted target covers only this Agent and account subject', redisTest, async t => {
  const f = await fixture(t, 'semantic-cleanup-target')
  const a = state(), b = state(scope({ id: 'room-b' })), c = state(scope({ kind: 'channel' })), d = state(scope({ account: { ...account, namespace: 'other-space' } }))
  for (const value of [a, b, c, d]) await f.seed(value)
  assert.equal((await f.store.purgeSubject(selector({ target: a.scope.target }), guard())).removedRows, 1)
  assert.equal(await f.raw(stateKey(a.id)), null)
  for (const value of [b, c, d]) assert.deepEqual(JSON.parse(await f.raw(stateKey(value.id))), value)
  assert.equal((await f.store.purgeSubject(selector(), guard())).removedRows, 2); assert.deepEqual(JSON.parse(await f.raw(stateKey(d.id))), d)
})

test('concurrent cleanups retry stale state and never restore either subject or its vector', redisTest, async t => {
  const gate = deferred(), arrived = deferred(); let blocked = true
  t.after(() => gate.resolve())
  const f = await fixture(t, 'semantic-cleanup-cas')
  const original = state(scope(), [row('first'), row('second', { authorId: 'subject-b' }), row('fresh', { at: epoch + 1 })])
  const vectors = Object.fromEntries(original.rows.map(entry => [entry.messageId, historicalVector(entry)]))
  await f.seed(original, vectors)
  const stale = createHistoricalSemanticCleanup({ get: f.storage.get, async eval(script, options) {
    const result = await f.storage.eval(script, options)
    if (blocked && options.keys.includes(stateKey(original.id)) && !script.includes("redis.call('SET'")) { blocked = false; arrived.resolve(); await gate.promise }
    return result
  } })
  const cleaning = stale.purgeSubject(selector(), guard())
  await arrived.promise
  assert.equal((await f.store.purgeSubject(selector({ subjectId: 'subject-b' }), guard())).removedRows, 1)
  gate.resolve()
  assert.equal((await cleaning).removedRows, 1)
  const saved = await f.persisted(original.id)
  assert.deepEqual(saved.state.rows, original.rows.slice(2))
  assert.deepEqual(saved.vectors, { fresh: vectors.fresh })
  assert.notEqual(saved.revision, 'b'.repeat(32))
  assert.equal(JSON.parse(await f.raw(fenceKey)).entries.length, 2)
})

test('physical IO failure returns unknown only after publication and a later retry removes the raw row', redisTest, async t => {
  let failState = false
  const f = await fixture(t, 'semantic-cleanup-unknown', storage => ({ get: storage.get, async eval(script, options) {
    if (failState && options.keys.some(key => key.startsWith(prefix + ':state:'))) throw Error('fixture physical read/write failed')
    return storage.eval(script, options)
  } })), original = state(scope(), [row('old', { vector: [1, 0], providerId })])
  await f.seed(original); failState = true
  const receipt = await f.store.purgeSubject(selector(), guard()); assert.equal(receipt.cleanup, 'unknown'); assert.equal(receipt.usage, 'blocked')
  assert.ok(await f.raw(fenceKey)); assert.deepEqual((await f.persisted(original.id)).state, original)
  failState = false
  const retried = await f.store.purgeSubject(selector(), guard()); assert.equal(retried.cleanup, 'completed'); assert.equal(retried.removedRows, 1); assert.equal(await f.persisted(original.id), undefined)
})

test('publication failure and async authority rejection reject without a blocked receipt or raw changes', redisTest, async t => {
  let denyPublication = false
  const f = await fixture(t, 'semantic-cleanup-publication', storage => ({ get: storage.get, async eval(script, options) {
    if (denyPublication && options.keys.includes(fenceKey) && script.includes("redis.call('SET'")) throw Error('fixture fence publication failed')
    return storage.eval(script, options)
  } })), original = state(); await f.seed(original)
  const denied = guard(); denied.ensureCurrent = async () => { await delay(1); throw Error('fixture authorization denied') }
  await assert.rejects(() => f.store.purgeSubject(selector(), denied)); assert.equal(await f.raw(fenceKey), null); assert.deepEqual(JSON.parse(await f.raw(stateKey(original.id))), original)
  denyPublication = true
  await assert.rejects(() => f.store.purgeSubject(selector(), guard())); assert.equal(await f.raw(fenceKey), null); assert.deepEqual(JSON.parse(await f.raw(stateKey(original.id))), original)
  denyPublication = false; assert.equal((await f.store.purgeSubject(selector(), guard())).cleanup, 'completed')
})

test('cleanup authority cancellation gate physical writes and never return a completed receipt after revocation', redisTest, async t => {
  const gate = deferred(), reached = deferred(); let delayed = false
  const f = await fixture(t, 'semantic-cleanup-cancel', storage => ({ get: storage.get, async eval(script, options) {
    if (delayed && options.keys.some(key => key.startsWith(prefix + ':state:')) && !script.includes("redis.call('SET'")) { delayed = false; reached.resolve(); await gate.promise }
    return storage.eval(script, options)
  } })), original = state(); await f.seed(original)
  const authority = guard(); delayed = true
  const cleaning = f.store.purgeSubject(selector(), authority); await reached.promise; authority.controller.abort(); gate.resolve()
  await assert.rejects(() => cleaning); assert.deepEqual(JSON.parse(await f.raw(stateKey(original.id))), original); assert.ok(await f.raw(fenceKey))
})

test('bounded cleanup capacity rejects new selectors without evicting or advancing an old fixed timestamp', redisTest, async t => {
  const f = await fixture(t, 'semantic-cleanup-capacity'), entries = Array.from({ length: 4096 }, (_, index) => semanticCleanupSelector(selector({ subjectId: 'subject-' + index })))
  await f.set(fenceKey, JSON.stringify({ version: 1, entries }))
  const previous = await f.raw(fenceKey); await assert.rejects(() => f.store.purgeSubject(selector({ subjectId: 'new-subject' }), guard())); assert.equal(await f.raw(fenceKey), previous)
  assert.equal((await f.store.purgeSubject(selector({ subjectId: 'subject-0', through: epoch - 1 }), guard())).cleanup, 'completed'); assert.equal(await f.raw(fenceKey), previous)
})

test('an unchanged empty state stays cataloged while a matching partition that becomes empty retires', redisTest, async t => {
  const f = await fixture(t, 'semantic-cleanup-empty'), empty = state(scope({ id: 'empty-room' }), []), selected = state()
  await f.seed(empty); await f.seed(selected)
  const receipt = await f.store.purgeSubject(selector(), guard())
  assert.equal(receipt.removedPartitions, 1)
  assert.deepEqual(JSON.parse(await f.raw(stateKey(empty.id))), empty)
  assert.equal(await f.raw(stateKey(selected.id)), null)
  assert.deepEqual(JSON.parse(await f.raw(catalogKey)).entries.map(entry => entry.id), [empty.id])
})

test('invalid selectors, damaged fences and lost host leases cannot publish or disguise successful cleanup', redisTest, async t => {
  const f = await fixture(t, 'semantic-cleanup-invalid'), original = state(); await f.seed(original)
  for (const input of [selector({ through: -1 }), selector({ subjectId: '' }), selector({ agentId: '../bad' }), selector({ target: { ...scope().target, account: { ...account, id: 'other' } } })]) await assert.rejects(() => f.store.purgeSubject(input, guard()))
  assert.equal(await f.raw(fenceKey), null)
  await f.set(fenceKey, '{damaged'); await assert.rejects(() => f.store.purgeSubject(selector(), guard()))
  assert.equal(await f.raw(fenceKey), '{damaged'); assert.deepEqual(JSON.parse(await f.raw(stateKey(original.id))), original)
  await f.reader.del(f.prefix + fenceKey); await f.reader.set(f.prefix + 'agent:host-lease', 'lost-owner')
  await assert.rejects(() => f.store.purgeSubject(selector(), guard())); assert.equal(await f.raw(fenceKey), null); assert.deepEqual(JSON.parse(await f.raw(stateKey(original.id))), original)
})

test('an asynchronous authority rejection after publication must reject even when its synchronous observation remains true', redisTest, async t => {
  const f = await fixture(t, 'semantic-cleanup-async-revocation'), original = state()
  await f.seed(original)
  const authority = guard(); let checks = 0
  authority.ensureCurrent = async () => { if (++checks === 3) throw Error('one authoritative denial') }
  await assert.rejects(() => f.store.purgeSubject(selector(), authority))
  assert.ok(await f.raw(fenceKey)); assert.deepEqual(JSON.parse(await f.raw(stateKey(original.id))), original)
})
