import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { JarvisEventInput } from '../../packages/plugin-sdk/contracts/eventBus.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const event: JarvisEventInput = {
  id: 'delivery', category: 'webhook', source: 'test', title: 'private title', summary: 'private body',
  agentId: 'agent', trustDomain: 'owner', severity: 'info',
}

test('event IDs survive racing connections, indefinite delays and a restart without storing event content', async t => {
  const root = mkdtempSync(join(tmpdir(), 'delivery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const filename = join(root, 'hub.sqlite')
  const open = () => createSqliteUnifiedStorage({ filename })
  const a = open()
  const b = open()
  let count = 0, clock = 0
  function host(storage: typeof a, tenantId = 't') {
    return createJarvisEventBus({ storage, tenantId, now: () => clock,
      initialRules: [{ id: 'notify', action: 'notify_owner' }],
      onNotifyOwner() { count++ },
    })
  }
  try {
    const first = await Promise.all([host(a).publish(event), host(b).publish(event)])
    assert.equal(first.filter(row => !row.deduplicated).length, 1)
    assert.equal(count, 1)
    assert.doesNotMatch(JSON.stringify(b.database.prepare('SELECT * FROM event_deliveries').all()), /private|delivery"/)
  } finally {
    await a.close()
    await b.close()
  }
  clock += 86_400_000
  const c = open()
  try {
    assert.equal((await host(c).publish({ ...event, severity: 'critical', title: 'replayed' })).deduplicated, true)
    assert.equal((await host(c, 'other').publish(event)).deduplicated, false)
    assert.equal((await host(c).publish({ ...event, source: 'other' })).deduplicated, false)
    assert.equal(count, 3)
    const { id: _, ...anonymous } = event
    await assert.rejects(host(c).publish(anonymous), /Delivery id/)
    await assert.rejects(host(c).publish({ ...event, id: ' ' }), /identity/)
    const alert = { ...anonymous, category: 'device_alert' as const, dedupeKey: 'disk' }
    assert.equal((await host(c).publish(alert)).deduplicated, false)
    assert.equal((await host(c).publish(alert)).deduplicated, true)
    clock += 60_000
    assert.equal((await host(c).publish(alert)).deduplicated, false)
  } finally { await c.close() }
})

test('a partial event delivery is not silently retried after a listener failure', async t => {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  const bus = createJarvisEventBus({ storage })
  bus.subscribe(() => { throw new Error('uncertain outcome') })
  await bus.publish(event)
  assert.equal(storage.database.prepare('SELECT result FROM event_deliveries').get()?.result, 'partial')
  assert.equal((await createJarvisEventBus({ storage }).publish(event)).deduplicated, true)
})
