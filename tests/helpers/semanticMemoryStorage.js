import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const historicalPrefix = 'agent:semantic-memory:v1:'

/** A detached historical entry with a fixed encoded [1, 0] payload. */
export function historicalVector(row) {
  const source = [row.messageId, row.authorId, row.name, row.text, row.at, row.peerId ?? null]
  const digest = createHash('sha256').update(JSON.stringify(source)).digest('hex')
  return `${'a'.repeat(64)}:${digest}:AAAAAAAA8D8AAAAAAAAAAA==`
}

/** Write the old Redis layout directly, without any retired indexing or capture API. */
export async function seedPersistedSemanticState(reader, prefix, state, vectors = {}) {
  const root = prefix + historicalPrefix
  const catalogKey = root + 'catalog'
  const catalog = JSON.parse(await reader.get(catalogKey) ?? '{"version":1,"entries":[]}')
  assert.ok(!catalog.entries.some(entry => entry.id === state.id))
  catalog.entries.push({ id: state.id, scope: state.scope })
  const writes = reader.multi().set(catalogKey, JSON.stringify(catalog)).set(root + 'state:' + state.id, JSON.stringify(state))
  if (Object.keys(vectors).length) {
    writes.hSet(root + 'vectors:' + state.id, vectors).set(root + 'vector-revision:' + state.id, 'b'.repeat(32))
  }
  await writes.exec()
}

/** Inspect physical rows and vector fields even when a cleanup fence hides them from the store. */
export async function readPersistedSemanticState(reader, prefix, id) {
  const root = prefix + historicalPrefix
  const [source, vectorFields, revision] = await reader.multi().get(root + 'state:' + id)
    .hGetAll(root + 'vectors:' + id).get(root + 'vector-revision:' + id).exec()
  const vectors = Object.fromEntries(Object.entries(vectorFields))
  const ids = Object.keys(vectors)
  assert.equal(ids.length > 0, revision !== null)
  if (source === null) {
    assert.equal(ids.length, 0)
    return undefined
  }
  const state = JSON.parse(source)
  const rowIds = new Set(state.rows.map(row => row.messageId))
  assert.ok(ids.every(messageId => rowIds.has(messageId)), 'detached vectors must have a retained original row')
  return { state, vectors, revision }
}
