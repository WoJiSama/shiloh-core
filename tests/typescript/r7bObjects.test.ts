import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createLocalObjectStore, LocalObjectStoreError } from '../../packages/core/control-plane/transfers/localObjectStore.js'

const actor = { tenantId: 'tenant', ownerUserId: 'owner', deviceId: 'phone' }
const desktop = { ...actor, deviceId: 'desktop' }
const stranger = { ...actor, ownerUserId: 'stranger' }
const anotherTenant = { ...actor, tenantId: 'different' }
const payload = Buffer.from('a local test file')
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const guard = () => {}
const errorCode = (code: string) => (error: unknown) => error instanceof LocalObjectStoreError && error.code === code

function fixture(t: TestContext, limits: Partial<Parameters<typeof createLocalObjectStore>[0]> = {}) {
  const base = mkdtempSync(join(tmpdir(), 'shiloh-objects-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'ephemeral-v2', 'objects')
  let time = 1_000_000
  const options = { root, now: () => time, minFreeBytes: 0, ...limits }
  const store = createLocalObjectStore(options)
  t.after(() => store.close())
  return { base, root, options, store, advance: (ms: number) => { time += ms } }
}

const request = (content = payload) => ({
  operation: 'upload' as const, name: '../original name.txt', size: content.length, sha256: hash(content),
})

async function* chunks(content = payload) {
  yield content
}

async function collect(stream: AsyncIterable<Uint8Array>) {
  const buffers = []
  for await (const chunk of stream) buffers.push(chunk)
  return Buffer.concat(buffers)
}

test('upload binds the operation to one device and publishes only to the same owner and tenant', async t => {
  const { root, store } = fixture(t)
  const issued = store.issue(actor, request())
  assert.match(issued.ticket, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(store.list(actor), [])
  await assert.rejects(store.upload(desktop, issued.objectId, issued.ticket, chunks(), guard), errorCode('invalid_object_ticket'))
  assert.throws(() => store.remove(actor, issued.objectId, issued.ticket), errorCode('invalid_object_ticket'))
  const object = await store.upload(actor, issued.objectId, issued.ticket, chunks(), guard)
  assert.deepEqual(store.list(desktop), [object])
  assert.deepEqual(store.list(stranger), [])
  assert.deepEqual(store.list(anotherTenant), [])
  assert.equal(object.name, '../original name.txt')
  assert.deepEqual(readdirSync(root).sort(), [object.objectId + '.body', object.objectId + '.meta'])
  await assert.rejects(store.upload(actor, issued.objectId, issued.ticket, chunks(), guard), errorCode('invalid_object_ticket'))
  assert.throws(() => store.issue(stranger, { operation: 'download', objectId: object.objectId }), errorCode('object_not_found'))
  const read = store.issue(desktop, { operation: 'download', objectId: object.objectId })
  const download = store.download(desktop, read.objectId, read.ticket, guard)
  assert.equal(download.size, payload.length)
  assert.deepEqual(await collect(download.stream), payload)
  assert.throws(() => store.download(desktop, read.objectId, read.ticket, guard), errorCode('invalid_object_ticket'))
})

test('integrity failures, revoked guards and expired tickets release upload reservations', async t => {
  const { store, root, advance } = fixture(t, { maxFileBytes: payload.length, maxConcurrentUploads: 1, ticketTtlMs: 10 })
  assert.throws(() => store.issue(actor, request(Buffer.alloc(payload.length + 1))), errorCode('object_size_limit'))
  let issued = store.issue(actor, request())
  assert.throws(() => store.issue(actor, request()), errorCode('object_upload_limit'))
  advance(10)
  await assert.rejects(store.upload(actor, issued.objectId, issued.ticket, chunks(), guard), errorCode('invalid_object_ticket'))
  issued = store.issue(actor, request())
  await assert.rejects(store.upload(actor, issued.objectId, issued.ticket, chunks(Buffer.alloc(payload.length)), guard), errorCode('object_integrity_mismatch'))
  assert.deepEqual(readdirSync(root), [])
  issued = store.issue(actor, request())
  let validations = 0
  await assert.rejects(store.upload(actor, issued.objectId, issued.ticket, chunks(), () => {
    if (++validations > 1) throw new Error('revoked')
  }), /revoked/)
  assert.deepEqual(readdirSync(root), [])
  const empty = Buffer.alloc(0)
  issued = store.issue(actor, request(empty))
  assert.equal((await store.upload(actor, issued.objectId, issued.ticket, chunks(empty), guard)).size, 0)
})

test('total and disk quotas include outstanding upload reservations', async t => {
  const { store } = fixture(t, { maxTotalBytes: payload.length })
  const write = store.issue(actor, request())
  assert.throws(() => store.issue(actor, request()), errorCode('object_total_quota'))
  await store.upload(actor, write.objectId, write.ticket, chunks(), guard)
  assert.throws(() => store.issue(actor, request()), errorCode('object_total_quota'))
  const exhausted = fixture(t, { minFreeBytes: Number.MAX_SAFE_INTEGER }).store
  assert.throws(() => exhausted.issue(actor, request()), errorCode('object_disk_quota'))
})

test('reopens surviving metadata, clears crash leftovers and synchronously removes expired files', async t => {
  const { root, store, options, advance } = fixture(t)
  const written = store.issue(actor, request())
  const object = await store.upload(actor, written.objectId, written.ticket, chunks(), guard)
  store.close()
  const orphan = '11223344-5566-7788-99aa-bbccddeeff00'
  writeFileSync(join(root, orphan + '.part'), 'unpublished')
  writeFileSync(join(root, orphan + '.body'), 'unpublished')
  writeFileSync(join(root, written.objectId + '.thumbnail'), 'preview')
  const reopened = createLocalObjectStore(options)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.list(desktop), [object])
  assert(!readdirSync(root).some(path => path.startsWith(orphan)))
  advance(7 * 24 * 60 * 60 * 1000)
  reopened.sweep()
  assert.deepEqual(readdirSync(root), [])
})

test('purge cancels pending uploads and removes only the requested owner objects', async t => {
  const { root, store } = fixture(t)
  const written = store.issue(actor, request())
  await store.upload(actor, written.objectId, written.ticket, chunks(), guard)
  const independent = store.issue(stranger, request())
  await store.upload(stranger, independent.objectId, independent.ticket, chunks(), guard)
  const pending = store.issue(actor, request())
  async function* uploading() {
    yield payload.subarray(0, 1)
    store.purge(actor)
    yield payload.subarray(1)
  }
  await assert.rejects(store.upload(actor, pending.objectId, pending.ticket, uploading(), guard), errorCode('object_upload_revoked'))
  assert.deepEqual(store.list(actor), [])
  assert.deepEqual(store.list(stranger).map(object => object.objectId), [independent.objectId])
  assert.deepEqual(readdirSync(root).sort(), [independent.objectId + '.body', independent.objectId + '.meta'])
  const deletion = store.issue(stranger, { operation: 'delete', objectId: independent.objectId })
  store.remove(stranger, deletion.objectId, deletion.ticket)
  assert.deepEqual(readdirSync(root), [])
})

test('rejects linked roots, changed roots and hard-linked bodies', async t => {
  const { base, root, store, options } = fixture(t)
  const external = join(base, 'external')
  mkdirSync(external)
  const linkedRoot = join(base, 'linked-root')
  symlinkSync(external, linkedRoot, 'junction')
  assert.throws(() => createLocalObjectStore({ ...options, root: linkedRoot }), errorCode('unsafe_object_store'))

  const write = store.issue(actor, request())
  await store.upload(actor, write.objectId, write.ticket, chunks(), guard)
  const body = join(root, write.objectId + '.body')
  const outsider = join(external, 'outsider')
  writeFileSync(outsider, payload)
  unlinkSync(body)
  linkSync(outsider, body)
  const read = store.issue(actor, { operation: 'download', objectId: write.objectId })
  assert.throws(() => store.download(actor, read.objectId, read.ticket, guard), errorCode('unsafe_object_file'))
  const deletion = store.issue(actor, { operation: 'delete', objectId: write.objectId })
  store.remove(actor, deletion.objectId, deletion.ticket)
  assert.deepEqual(readFileSync(outsider), payload)

  renameSync(root, root + '-parked')
  symlinkSync(external, root, 'junction')
  assert.throws(() => store.list(actor), errorCode('unsafe_object_store'))
  assert.deepEqual(readdirSync(external), ['outsider'])
})

test('refuses a body replaced between preflight and streaming and rechecks authorization during reads', async t => {
  const { root, store } = fixture(t)
  const content = Buffer.alloc(70 * 1024, 3)
  const write = store.issue(actor, request(content))
  await store.upload(actor, write.objectId, write.ticket, chunks(content), guard)
  const objectId = write.objectId
  const read = store.issue(actor, { operation: 'download', objectId })
  const opened = store.download(actor, objectId, read.ticket, guard)
  const body = join(root, objectId + '.body')
  const parked = join(root, 'parked')
  renameSync(body, parked)
  writeFileSync(body, Buffer.alloc(content.length, 7))
  await assert.rejects(collect(opened.stream), errorCode('object_integrity_mismatch'))
  unlinkSync(body)
  renameSync(parked, body)

  const second = store.issue(actor, { operation: 'download', objectId })
  let revoked = false
  const { stream } = store.download(actor, objectId, second.ticket, () => {
    if (revoked) throw new Error('revoked')
  })
  const iterator = stream[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value?.byteLength, 64 * 1024)
  revoked = true
  await assert.rejects(iterator.next(), /revoked/)
})
