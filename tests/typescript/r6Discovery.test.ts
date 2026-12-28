import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { discoverSessionFiles, readSessionWindow } from '../../packages/core/control-plane/jobs/localSessionDiscovery.js'
import { createExternalSessions, EXTERNAL_SESSION_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExternalSessions.js'

const id = '01234567-89ab-cdef-0123-456789abcdef'
const dbId = '02234567-89ab-cdef-0123-456789abcdef'
const linkedId = '03234567-89ab-cdef-0123-456789abcdef'
const initial = { offset: 0, epoch: 0 }
const line = (value: unknown) => JSON.stringify(value) + '\n'

function fixture() {
  const temp = fs.realpathSync.native(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'session-exports-'))
  return { root, file: path.join(root, id + '.jsonl'), clean: () => fs.rmSync(root, { force: true, recursive: true }) }
}

test('discovery exposes only eligible IDs and rejects linked or sensitive lookups', () => {
  const { root, file, clean } = fixture()
  try {
    fs.writeFileSync(file, line({ role: 'user', content: 'hello' }))
    const db = path.join(root, dbId + '.jsonl')
    fs.writeFileSync(db, 'SQLite format 3\0binary')
    fs.writeFileSync(path.join(root, linkedId + '.jsonl.source'), '{}\n')
    fs.linkSync(path.join(root, linkedId + '.jsonl.source'), path.join(root, linkedId + '.jsonl'))
    fs.writeFileSync(path.join(root, 'readme.jsonl'), '{}\n')
    fs.mkdirSync(path.join(root, 'secrets'))
    const alias = path.join(root, 'alias')
    fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')

    assert.deepEqual(discoverSessionFiles(root), [{ sessionId: id }])
    assert.throws(() => discoverSessionFiles(alias), /invalid or unavailable/)
    assert.throws(() => discoverSessionFiles(path.join(root, 'secrets')), /invalid or unavailable/)
    assert.throws(() => readSessionWindow(root, '../' + id, false, initial), /^Error: Local session export is invalid or unavailable$/u)
    assert.throws(() => readSessionWindow(root, dbId, false, initial), /invalid or unavailable/)
    assert.throws(() => readSessionWindow(root, linkedId, false, initial), /invalid or unavailable/)
  } finally { clean() }
})

test('bounded windows preserve complete lines, independent projections and rotation', () => {
  const { root, file, clean } = fixture()
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(EXTERNAL_SESSION_SQL)
    const key = { workspaceId: 'ws', deviceId: 'node', profileId: 'profile', sessionId: id, provider: 'claude' } as const
    const store = createExternalSessions(db, { tenantId: 't', ownerUserId: 'u', principalId: 'p' }, () => 10)
    const publicLine = line({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: 'public' }] },
      cwd: '/private/path',
    })
    fs.writeFileSync(file, publicLine + '{')
    const index = readSessionWindow(root, id, false, initial)
    assert.deepEqual(JSON.parse(index.wire), { epoch: 0, start: 0, end: Buffer.byteLength(publicLine), count: 1 })
    store.ingest(key, index.wire, false, 0)
    assert.deepEqual(readSessionWindow(root, id, false, initial), index)

    const grant = store.grant({ ...key, content: true, model: false, expiresAt: 100 })
    const body = readSessionWindow(root, id, true, initial)
    assert.equal(body.offset, index.offset)
    assert.equal(body.fingerprint, index.fingerprint)
    assert(!body.wire.includes('hidden'))
    assert(!body.wire.includes('/private/path'))
    store.ingest(key, body.wire, true, grant)
    assert.equal(store.read(key, 'console')[0]?.summary, 'public')

    fs.appendFileSync(file, '}\n')
    const next = readSessionWindow(root, id, false, index)
    assert.equal(next.epoch, 0)
    assert.equal(next.offset, index.offset + 3)
    store.ingest(key, next.wire, false, grant)
    fs.writeFileSync(file, '{}\n')
    const truncated = readSessionWindow(root, id, false, next)
    assert.equal(truncated.epoch, 1)
    assert.equal(truncated.offset, 3)
    store.ingest(key, truncated.wire, false, grant)

    fs.renameSync(file, file + '.old')
    fs.writeFileSync(file, '{}\n')
    assert.equal(readSessionWindow(root, id, false, truncated).epoch, 2)
  } finally {
    db.close()
    clean()
  }
})

test('windows enforce record and byte limits and reject malformed exported lines', () => {
  const { root, file, clean } = fixture()
  try {
    fs.writeFileSync(file, '{}\n'.repeat(33))
    const first = readSessionWindow(root, id, false, initial)
    assert.equal(JSON.parse(first.wire).count, 32)
    assert.equal(JSON.parse(readSessionWindow(root, id, false, first).wire).count, 1)

    const large = line({ data: '.'.repeat(60 * 1024) })
    fs.writeFileSync(file, large.repeat(3))
    const two = readSessionWindow(root, id, false, initial)
    assert.equal(two.offset, Buffer.byteLength(large) * 2)
    assert.equal(JSON.parse(readSessionWindow(root, id, false, two).wire).count, 1)

    fs.writeFileSync(file, line({ data: '.'.repeat(64 * 1024) }))
    assert.throws(() => readSessionWindow(root, id, false, initial), /invalid or unavailable/)
    fs.writeFileSync(file, 'invalid\n')
    assert.throws(() => readSessionWindow(root, id, false, initial), /invalid or unavailable/)
    assert.throws(() => readSessionWindow(root, id, false, { offset: 1, epoch: 0 }), /invalid or unavailable/)
  } finally { clean() }
})
