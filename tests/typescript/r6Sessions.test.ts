import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import type { ExternalSessionKey } from '../../packages/core/contracts/externalSession.js'
import { parseExternalSessionMessage } from '../../packages/core/contracts/externalSession.js'
import { createExternalSessions, EXTERNAL_SESSION_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExternalSessions.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner', principalId: 'principal' }
const key: ExternalSessionKey = {
  workspaceId: 'workspace', deviceId: 'device', profileId: 'profile', sessionId: 'session', provider: 'codex',
}

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(EXTERNAL_SESSION_SQL)
  let time = 10
  return { db, store: createExternalSessions(db, scope, () => time), advance: (next: number) => { time = next } }
}

function window(epoch: number, start: number, end: number, count: number, messages?: unknown[]) {
  return JSON.stringify({ epoch, start, end, count, messages })
}

test('external sessions accept minimal Rust windows, maintain independent cursors and deduplicate retries', () => {
  const { db, store } = fixture()
  try {
    assert.equal(store.generation(key), 0)
    assert.throws(() => store.ingest(key, '{"epoch":0,"start":0,"end":10,"count":1,"path":"local"}', false, 0), /schema/)
    assert.throws(() => store.ingest(key, window(0, 0, 10, 1, []), false, 0), /schema/)
    assert.throws(() => store.ingest(key, window(0, 0, 10, 1, []), true, 0), /consent/)
    const first = window(0, 0, 10, 1)
    store.ingest(key, first, false, 0)
    store.ingest(key, first, false, 0)
    store.ingest(key, window(0, 10, 10, 0), false, 0)
    assert.throws(() => store.ingest(key, window(0, 0, 12, 1), false, 0), /Conflicting/)
    assert.throws(() => store.ingest(key, window(0, 11, 12, 1), false, 0), /cursor/)
    assert.deepEqual(store.list(), [{ ...key, updatedAt: 10, count: 1, content: false, archived: false, briefing: false }])
    const generation = store.grant({ ...key, content: true, model: false, expiresAt: 100 })
    const both = window(0, 0, 20, 2, [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'second' }])
    store.ingest(key, both, true, generation)
    store.ingest(key, both, true, generation)
    store.ingest(key, window(0, 10, 20, 1), false, generation)
    store.ingest(key, window(1, 0, 0, 0), false, generation)
    store.ingest(key, window(1, 0, 10, 1), false, generation)
    assert.throws(() => store.ingest(key, window(0, 20, 30, 1), false, generation), /cursor/)
    store.ingest(key, window(1, 0, 10, 1, [{ role: 'user', content: 'after rotation' }]), true, generation)
    assert.equal(store.list()[0]?.count, 3)
    assert.equal(store.list()[0]?.summary, 'after rotation')
    assert.deepEqual(store.read(key, 'console').map(message => message.summary), ['first', 'second', 'after rotation'])
    store.setDisplay(key, { archived: true, briefing: true })
    assert.deepEqual(store.list()[0], { ...key, updatedAt: 10, count: 3, summary: 'after rotation', content: true, archived: true, briefing: true })
    assert.equal(createExternalSessions(db, { ...scope, principalId: 'another' }, () => 10).list().length, 0)
  } finally { db.close() }
})

test('only explicit public text is projected from recognized provider envelopes', () => {
  const values = [
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Codex' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: 'Claude' }] } },
    { role: 'assistant', content: [{ type: 'text', private: true, text: 'hidden' }, { type: 'text', text: 'agy' }] },
    { type: 'message', role: 'user', content: 'IDE' },
  ]
  assert.deepEqual(values.map(value => parseExternalSessionMessage(value)?.summary), ['Codex', 'Claude', 'agy', 'IDE'])
  for (const value of [
    { type: 'tool_result', message: { role: 'assistant', content: 'hidden' } },
    { type: 'reasoning', role: 'assistant', content: 'hidden' },
    { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: 'hidden' } },
    { role: 'assistant', phase: 'commentary', content: 'hidden' },
    { role: 'tool', content: 'hidden' },
    { role: 'system', content: 'hidden' },
    { type: 'user', message: { role: 'assistant', content: 'hidden' } },
    { role: 'assistant', content: [{ type: 'tool_use', text: 'hidden' }] },
  ]) assert.equal(parseExternalSessionMessage(value), undefined)
})

test('workspace consent scopes disclosure and revocation and deletion invalidate pending generations', () => {
  const { db, store, advance } = fixture()
  try {
    const body = window(0, 0, 10, 1, [{ role: 'assistant', content: 'public' }])
    const generation = store.grant({ ...key, content: true, model: false, expiresAt: 20 })
    assert.equal(store.hasGrant(key, 'console'), true)
    assert.equal(store.hasGrant(key, 'model'), false)
    assert.equal(store.hasGrant({ ...key, deviceId: 'other' }, 'console'), false)
    assert.equal(store.hasGrant({ ...key, profileId: 'other' }, 'console'), false)
    store.ingest(key, body, true, generation)
    assert.equal(store.read(key, 'model').length, 0)
    const model = store.grant({ ...key, content: true, model: true, expiresAt: 30 })
    assert.equal(store.read(key, 'model').length, 1)
    advance(30)
    assert.deepEqual(store.read(key, 'console'), [])
    assert.equal(store.list()[0]?.summary, undefined)
    assert.throws(() => store.ingest(key, body, true, model), /consent/)
    const revoked = store.revoke(key)
    assert.equal(db.prepare('SELECT messages FROM external_session_windows').get()?.messages, null)
    assert.throws(() => store.ingest(key, body, true, model), /consent/)
    assert.equal(store.generation(key), revoked)
    assert.equal(store.list()[0]?.count, 1)
    const last = store.grant({ ...key, content: true, model: true, expiresAt: 100 })
    store.ingest(key, window(0, 10, 20, 1, [{ role: 'user', content: 'again' }]), true, last)
    assert.equal(store.read(key, 'model').length, 1)
    store.delete(key)
    assert.deepEqual(store.list(), [])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM external_session_windows').get()?.n, 0)
    assert.throws(() => store.ingest(key, body, true, last), /consent/)
  } finally { db.close() }
})

test('receipt transaction can roll back all writes to the projection', () => {
  const { db, store } = fixture()
  try {
    db.exec('BEGIN IMMEDIATE')
    store.ingest(key, window(0, 0, 10, 1), false, 0)
    assert.equal(store.list().length, 1)
    db.exec('ROLLBACK')
    assert.deepEqual(store.list(), [])
  } finally { db.close() }
})
