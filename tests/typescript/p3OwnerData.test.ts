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

test('owner console returns scoped SQL memory and commitments', async () => {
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
      await store.commitments.create({ id, target: scope, agentId: 'agent', trustDomain: scope.trustDomain, createdBy: 'owner',
        kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: id, payloadJson: '{}', scheduleAt: now, now })
    }
    await own.living.updateInnerState('agent', 20, current => ({ ...current, currentThought: 'synthetic-key-secret' }))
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
    assert.deepEqual(await ids('approvals', 'approvals'), ['visible'])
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

    const token = { ...context, principal: { ...context.principal, via: 'token' as const } }
    await assert.rejects(get('commitments', {}, token), /forbidden/u)
    assert.deepEqual(await ids('commitments', 'commitments'), ['visible'])
    await assert.rejects(mutate('commitments.retry', 'visible', { expectedVersion: 1 }), /conflict/u)
    await assert.rejects(mutate('commitments.cancel', 'public', { expectedVersion: 1 }), /not_found/u)
    await mutate('commitments.cancel', 'visible', { expectedVersion: 1 })
    assert.equal((await own.commitments.get('visible'))?.status, 'cancelled')

    const now = Date.now()
    await own.longTerm.upsertEntry({ id: 'note', scope: qualified, content: 'one private note', kind: 'episode',
      epistemic: 'reported', provenance: { sourceScopeKey: serializeUnifiedScopeKey(qualified), occurredAt: now }, now })
    const archive = { status: 'archived', expectedVersion: 1 }
    await assert.rejects(mutate('memories.status', 'note', archive, {}, token), /forbidden/u)
    await assert.rejects(mutate('memories.status', 'public', archive), /not_found/u)
    await mutate('memories.status', 'note', archive)
    assert.deepEqual(await ids('memories', 'memories', { status: 'archived' }), ['note'])
    await assert.rejects(mutate('memories.write', 'note', { content: 'hidden' }), /conflict/u)
    await mutate('memories.status', 'note', { status: 'active', expectedVersion: 2 })

    const request = { confirmed: true, limit: 1 }
    await assert.rejects(mutate('memories.backfill', '', request), /unavailable/u)
    const outbound: string[] = []
    let revoke = true
    Object.assign(hub, { conversation: { memoryScope: async (session: string) => session === 'default' ? qualified : publicScope } })
    Object.assign(hub.models, {
      ownerEmbeddingConfigured: true,
      async ownerQueryEmbedding(text: string) {
        outbound.push(text)
        if (revoke) await db.execute('UPDATE platform_users SET policy_revision=policy_revision+1')
        return { queryEmbedding: [1, 0], embeddingModel: 'test' }
      },
    })
    await assert.rejects(mutate('memories.backfill', '', request, {}, token), /forbidden/u)
    await assert.rejects(mutate('memories.backfill', '', { ...request, sessionId: 'wrong' }), /not_found/u)
    assert.deepEqual(outbound, [])
    await assert.rejects(mutate('memories.backfill', '', request), /Authorization denied|forbidden/u)
    assert.equal((await own.longTerm.getEntry('note'))?.embedding, null)
    revoke = false
    assert.deepEqual(await mutate('memories.backfill', '', { ...request, sessionId: 'default' }),
      { ok: true, attempted: 1, embedded: 1 })
    assert.deepEqual(outbound, ['one private note', 'one private note'])
    assert.deepEqual((await own.longTerm.getEntry('note'))?.embedding, [1, 0])
    await own.longTerm.upsertEntry({ id: 'replacement', scope: qualified, content: 'a replacement', kind: 'episode',
      epistemic: 'reported', provenance: { sourceScopeKey: serializeUnifiedScopeKey(qualified), occurredAt: now },
      supersedesId: 'note', now })
    await assert.rejects(mutate('memories.delete', 'note'), /conflict/u)
    assert.deepEqual(await ids('memories', 'memories', { status: 'superseded' }), ['note'])
  } finally { await db.close() }
})
