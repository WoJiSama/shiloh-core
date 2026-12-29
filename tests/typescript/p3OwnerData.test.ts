import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentConsoleContext, AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import type { PlatformHub } from '../../apps/server/bootstrap/platformHub.js'
import { createPlatformOwnerData } from '../../apps/server/bootstrap/platformOwnerData.js'
import { createSqlMemoryStorage } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedScope.js'

test('owner console returns scoped SQL memory, loops, commitments and private living state', async () => {
  const db = await openDatabase(':memory:')
  try {
    await migratePlatform(db, 'apply')
    const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent' })
    await auth.bootstrap()
    const own = createSqlMemoryStorage(db, auth.scope)
    const other = createSqlMemoryStorage(db, { tenantId: 'other-tenant', ownerUserId: 'owner', actorUserId: 'owner' })
    const qualified: UnifiedScopeKey = { trustDomain: 'owner', ownerUserId: 'owner', agentId: 'agent', scopeKind: 'owner', scopeId: 'web:default' }
    const publicScope: UnifiedScopeKey = { trustDomain: 'public', agentId: 'agent', scopeKind: 'group', scopeId: 'public' }
    for (const [store, scope, id] of [[own, qualified, 'visible'], [own, publicScope, 'public'], [other, qualified, 'elsewhere']] as const) {
      const now = Date.now()
      await store.longTerm.upsertEntry({ id, scope, content: '北京 ' + id, kind: 'episode', epistemic: 'reported',
        provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: now }, now })
      await store.living.createOpenLoop({ id, scope, agentId: 'agent', subjectId: 'person', topic: id, followUpAfter: now, expiresAt: now + 60_000, now })
      await store.commitments.create({ id, target: scope, agentId: 'agent', trustDomain: scope.trustDomain, createdBy: 'owner',
        kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: id, payloadJson: '{}', scheduleAt: now, now })
    }
    await own.living.updateInnerState('agent', 20, current => ({ ...current, currentThought: 'synthetic-key-secret' }))
    await own.living.saveJournalEntry({ agentId: 'agent', id: 'journal', dayKey: '2026-12-29', entryText: 'owner diary', createdAt: 20 })
    await other.living.saveJournalEntry({ agentId: 'agent', id: 'journal', dayKey: '2026-12-29', entryText: 'other diary', createdAt: 20 })
    const hub = { memory: own, auth, models: { allowsText: (text: string) => !text.includes('synthetic-key-secret') } } as PlatformHub
    const services = createPlatformOwnerData(hub)
    const context: AgentConsoleContext = { principal: { id: 'subject', via: 'session', username: 'Owner' },
      signal: new AbortController().signal, ensureCurrent() {}, isCurrent: () => true }
    const get = async (operation: string, query: Record<string, string> = {}, ctx = context) => {
      const service = services.find(item => item.operation === 'jarvis.' + operation + '.read')!
      const result = await service.handle!({ method: 'GET', pathname: service.path, query, params: {}, body: null }, ctx)
      assert.equal(result.kind, 'json')
      return (result as Extract<typeof result, { kind: 'json' }>).value
    }
    const ids = async (operation: string, field: string, query?: Record<string, string>) => {
      const view = await get(operation, query) as Record<string, { id: string }[]>
      return view[field]?.map(row => row.id)
    }
    assert.deepEqual(await ids('memories', 'memories', { q: '北京' }), ['visible'])
    assert.deepEqual(await ids('memories', 'memories', { trustDomain: 'public', scopeId: 'public' }), [])
    assert.deepEqual(await ids('open-loops', 'openLoops'), ['visible'])
    assert.deepEqual(await ids('approvals', 'approvals'), ['visible'])
    assert.match(JSON.stringify(await get('inner-life')), /withheld/u)
    assert.match(JSON.stringify(await get('journal', { dayKey: '2026-12-29' })), /owner diary/u)
    await assert.rejects(get('journal', {}, { ...context, principal: { ...context.principal, via: 'token' } }), /forbidden/u)
    const mutate = async (operation: string, id: string, body: AgentConsoleJson = null, query: Record<string, string> = {}, ctx = context) => {
      const service = services.find(item => item.operation === 'jarvis.' + operation)!
      const result = await service.handle!({ method: service.method, pathname: service.path, query, params: { id }, body }, ctx)
      assert.equal(result.kind, 'json')
      return (result as Extract<typeof result, { kind: 'json' }>).value
    }
    await assert.rejects(mutate('memories.write', 'public', { content: 'forbidden' }), /not_found/u)
    await assert.rejects(mutate('memories.delete', 'elsewhere'), /not_found/u)
    await assert.rejects(mutate('memories.write', 'visible', { content: 'synthetic-key-secret' }), /invalid_request/u)
    await assert.rejects(mutate('memories.write', 'visible', { content: '天津', expectedVersion: 2 }), /conflict/u)
    await mutate('memories.write', 'visible', { content: '天津', expectedVersion: 1 })
    assert.deepEqual(await ids('memories', 'memories', { q: '北京' }), [])
    assert.deepEqual(await ids('memories', 'memories', { q: '天津' }), ['visible'])
    const generation = await own.longTerm.getDeletionGeneration!('agent')
    await mutate('memories.delete', 'visible', null, { expectedVersion: '2', expectedDeletionGeneration: String(generation) })
    assert.equal(await own.longTerm.getDeletionGeneration!('agent'), generation + 1)
    assert.deepEqual(await ids('memories', 'memories', { q: '天津' }), [])
    assert.equal((await own.longTerm.getEntry('visible'))?.content, '')
    await assert.rejects(mutate('memories.write', 'visible', { content: 'resurrect' }), /not_found/u)
    await assert.rejects(mutate('open-loops.status', 'public', { status: 'resolved' }), /not_found/u)
    await assert.rejects(mutate('open-loops.status', 'visible', { status: 'dismissed', expectedDeletionGeneration: generation }), /conflict/u)
    await mutate('open-loops.status', 'visible', { status: 'dismissed' })
    assert.deepEqual(await ids('open-loops', 'openLoops', { status: 'expired' }), ['visible'])
    await assert.rejects(mutate('open-loops.status', 'visible', { status: 'resolved' }), /conflict/u)
  } finally { await db.close() }
})
