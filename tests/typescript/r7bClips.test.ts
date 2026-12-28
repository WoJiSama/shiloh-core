import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createClipboardStore } from '../../packages/core/control-plane/transfers/clipboardStore.js'

const ttl = 7 * 24 * 60 * 60 * 1000
const a = { tenantId: 'test', ownerUserId: 'owner', deviceId: 'desktop' }
const b = { ...a, deviceId: 'mobile' }
const id = (index: number) => 'c08c9235-f1b2-42b3-ba1b-' + index.toString().padStart(12, '0')
const manual = (index: number, text = 'test clipboard text') => ({
  action: 'publish', entryId: id(index), sourceApp: 'Example editor', mode: 'manual', text,
})

function fixture(t: { after: (fn: () => void) => unknown }) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r7b-clips-'))
  const root = path.join(dir, 'ephemeral-v2', 'clipboard')
  let now = 1_800_000_000_000
  const options = { root, now: () => now, allowsText: (text: string) => !text.includes('blocked by policy') }
  let store = createClipboardStore(options)
  t.after(() => {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    root,
    get store() { return store },
    reopen() { store.close(); store = createClipboardStore(options) },
    advance(ms: number) { now += ms },
    pull(actor = a, cursor = 0) {
      const result = store.handle(actor, { action: 'pull', cursor })
      assert.ok('entries' in result)
      return result
    },
  }
}

test('clipboard persists immutable, owner-scoped history and per-device opt-in', t => {
  const f = fixture(t)
  const auto = { ...manual(1), mode: 'auto' }
  assert.equal(f.pull().auto, false)
  assert.throws(() => f.store.handle(a, auto), { statusCode: 403 })
  f.store.handle(a, { action: 'setAuto', enabled: true })
  f.store.handle(a, auto)
  f.store.handle(a, auto)
  assert.throws(() => f.store.handle(a, { ...auto, text: 'changed' }), { statusCode: 409 })
  f.reopen()
  assert.equal(f.pull().auto, true)
  const page = f.pull(b)
  assert.equal(page.auto, false)
  assert.deepEqual(page.entries, [{
    entryId: id(1), deviceId: a.deviceId, sourceApp: auto.sourceApp, text: auto.text, createdAt: 1_800_000_000_000,
  }])
  assert.deepEqual(f.pull(b, page.cursor).entries, [])
  assert.deepEqual(f.pull({ ...a, tenantId: 'other' }).entries, [])
  assert.deepEqual(f.pull({ ...a, ownerUserId: 'other' }).entries, [])
  f.store.revoke(a)
  assert.equal(f.pull().auto, false)
  assert.throws(() => f.store.handle(a, { ...auto, entryId: id(2) }), { statusCode: 403 })
})

test('clipboard deletion survives offline replay and TTL cleanup', t => {
  const f = fixture(t)
  f.store.handle(a, manual(1))
  const first = f.pull(b)
  f.store.handle(b, { action: 'delete', entryId: id(1) })
  f.store.handle(a, manual(1))
  f.store.handle(b, { action: 'delete', entryId: id(2) })
  f.store.handle(a, manual(2))
  assert.deepEqual(f.pull(b, first.cursor).tombstones, [id(1), id(2)])
  f.advance(ttl)
  f.store.sweep()
  f.reopen()
  f.store.handle(a, manual(1))
  f.store.handle(a, manual(2))
  assert.deepEqual(f.pull().entries, [])
  assert.deepEqual(f.pull().tombstones, [])
  f.store.handle(a, manual(3))
  f.advance(ttl)
  f.store.sweep()
  assert.deepEqual(f.pull().tombstones, [id(3)])
  f.advance(ttl)
  f.store.sweep()
  assert.deepEqual(f.pull().tombstones, [])
  f.store.handle(a, manual(3))
  assert.deepEqual(f.pull().entries, [])
})

test('owner forget clears text and all device grants', t => {
  const f = fixture(t)
  const privateText = 'unique synthetic clipboard sample for physical erasure'
  f.store.handle(a, manual(1, privateText))
  f.store.handle(a, { action: 'setAuto', enabled: true })
  f.store.handle(b, { action: 'setAuto', enabled: true })
  const other = { ...a, ownerUserId: 'unrelated' }
  f.store.handle(other, manual(1, 'other sample'))
  f.store.clearOwner(a)
  f.reopen()
  assert.deepEqual(f.pull().tombstones, [id(1)])
  assert.deepEqual(f.pull().entries, [])
  assert.equal(f.pull(a).auto, false)
  assert.equal(f.pull(b).auto, false)
  assert.equal(f.pull(other).entries.length, 1)
  assert.equal(fs.readFileSync(path.join(f.root, 'clipboard.sqlite')).includes(privateText), false)
})

test('clipboard validates input and bounds size of encoded pull pages', t => {
  const f = fixture(t)
  assert.throws(() => f.store.handle(a, { ...manual(1), sourceApp: 'org.keepassxc.KeePassXC' }), { statusCode: 403 })
  assert.throws(() => f.store.handle(a, manual(1, 'api_key=synthetic-value')), { statusCode: 403 })
  assert.throws(() => f.store.handle(a, manual(1, 'blocked by policy')), { statusCode: 403 })
  assert.throws(() => f.store.handle(a, manual(1, '🧰'.repeat(16385))), { statusCode: 400 })
  assert.throws(() => f.pull(a, -1), { statusCode: 400 })
  assert.throws(() => f.pull(a, 1), { statusCode: 409 })
  for (let index = 0; index < 13; index++) f.store.handle(a, manual(index, '\u0001'.repeat(65536)))
  let cursor = 0
  const seen: string[] = []
  for (;;) {
    const page = f.pull(b, cursor)
    assert.ok(page.entries.length > 0)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1024 * 1024)
    seen.push(...page.entries.map(entry => entry.entryId))
    cursor = page.cursor
    if (!page.more) break
  }
  assert.deepEqual(seen, Array.from({ length: 13 }, (_, index) => id(index)))
})

test('clipboard rejects traversal and linked directory roots', t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r7b-clips-links-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'target')
  fs.mkdirSync(target)
  const link = path.join(dir, 'link')
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  const options = { now: Date.now, allowsText: () => true }
  assert.throws(() => createClipboardStore({ ...options, root: link }), /Unsafe clipboard directory/)
  assert.throws(() => createClipboardStore({ ...options, root: dir + '/target/../clipboard' }), /Unsafe clipboard directory/)
  assert.deepEqual(fs.readdirSync(target), [])
})
