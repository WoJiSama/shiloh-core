import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentConsoleContext, AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { platformRecords } from '../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import type { PlatformHub } from '../../apps/server/bootstrap/platformHub.js'
import { createPlatformPlugins } from '../../apps/server/bootstrap/platformPlugins.js'

test('standard host serves only approved declarative packs and scopes page pins and receipts', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const authority = (ownerUserId: string) => new PlatformAuthority(db, { tenantId: 'native', ownerUserId, agentId: 'agent' })
  const one = authority('owner-one')
  const two = authority('owner-two')
  await one.bootstrap()
  await two.bootstrap()
  const controller = new AbortController()
  let current = true
  const context: AgentConsoleContext = {
    principal: { via: 'session', id: 'owner-session', username: null }, signal: controller.signal,
    isCurrent: () => current, ensureCurrent: () => { if (!current) throw new Error('revoked') },
  }
  const hub = (auth: PlatformAuthority) => ({
    auth, current: () => true, models: { allowsText: () => true },
    devices: { nodesList: () => ({ nodes: [{ deviceId: 'fixture', online: true }, { deviceId: 'idle', online: false }] }) },
  }) as unknown as PlatformHub
  async function invoke(auth: PlatformAuthority, operation: string, body: AgentConsoleJson = null, guard = context): Promise<AgentConsoleJson> {
    const service = createPlatformPlugins(hub(auth), db).find(item => item.operation === operation)
    assert.ok(service?.handle)
    const result = await service.handle({ method: service.method, pathname: service.path, body, query: {}, params: {} }, guard)
    assert.equal(result.kind, 'json')
    return result.value
  }
  const first = await invoke(one, 'plugins.list') as unknown as { pages: {id: string; pinned: boolean; enabled: boolean}[] }
  assert.equal(first.pages.length, 2)
  assert.ok(first.pages.every(page => page.enabled && !page.pinned))
  assert.deepEqual(await invoke(one, 'platform.pin', { id: 'inspection', pinned: true }), { id: 'inspection', pinned: true })
  const pinned = await invoke(one, 'plugins.list') as typeof first
  assert.equal(pinned.pages[0]?.pinned, true)
  const outsider = await invoke(two, 'plugins.list') as typeof first
  assert.equal(outsider.pages[0]?.pinned, false)
  const run = await invoke(one, 'plugins.invoke', { packId: 'inspection', capabilityId: 'inspection.count', input: { view: 'device' } })
  assert.ok(run && typeof run === 'object' && 'output' in run)
  assert.deepEqual(run.output, { metric: 'device', count: 1 })
  const batch = await invoke(one, 'plugins.invoke', { packId: 'batch-inspection', capabilityId: 'batch-inspection.overview', input: { scope: 'hub' } })
  assert.ok(batch && typeof batch === 'object' && 'status' in batch)
  assert.equal(batch.status, 'succeeded')
  const records = platformRecords(db, one.scope, 'plugin_records')
  assert.equal((await records.list('succeeded')).length, 2)
  assert.equal((await platformRecords(db, two.scope, 'plugin_records').list('succeeded')).length, 0)
  await assert.rejects(invoke(one, 'plugins.invoke', { packId: 'inspection', capabilityId: 'inspection.count', input: { view: 'device', executable: 'fixture' } }))
  await assert.rejects(invoke(one, 'plugins.invoke', { packId: 'inspection', capabilityId: 'hub.health', input: { view: 'device' } }))
  await assert.rejects(invoke(one, 'platform.pin', { id: 'unknown', pinned: true }))
  await assert.rejects(invoke(one, 'plugins.list', null, { ...context, principal: { ...context.principal, via: 'token' } }))
  const installation = await records.get('pack-inspection')
  assert.ok(installation)
  await records.put('pack-inspection', 'disabled', installation.value, installation.revision)
  const disabled = await invoke(one, 'plugins.list') as typeof first
  assert.equal(disabled.pages[0]?.enabled, false)
  assert.equal(disabled.pages[0]?.pinned, false)
  await assert.rejects(invoke(one, 'plugins.invoke', { packId: 'inspection', capabilityId: 'inspection.count', input: { view: 'device' } }))
  current = false
  await assert.rejects(invoke(one, 'platform.pin', { id: 'inspection', pinned: false }))
})
