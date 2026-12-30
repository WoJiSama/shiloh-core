import assert from 'node:assert/strict'
import test from 'node:test'
import type { PlatformModelMessage } from '../../apps/server/bootstrap/platformModels.js'
import { createPlatformConversation } from '../../apps/server/bootstrap/platformConversation.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { createSqlMemoryStorage } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

test('SQL conversation reconstructs scoped history, role, memory and a completed idempotent reply', async () => {
  const db = await openDatabase(':memory:')
  try {
    await migratePlatform(db, 'apply')
    const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent' })
    await auth.bootstrap()
    const signal = new AbortController().signal
    const owner = await auth.authenticatedOwner('console', 'session-owner', signal)
    const channel = await auth.authenticatedOwner('channel', '1234', signal)
    const memory = createSqlMemoryStorage(db, auth.scope)
    const calls: { text: string; messages: readonly PlatformModelMessage[] }[] = []
    const models = { allowsText: (value: string) => !value.includes('secret-test-token'),
      async chat(text: string, _signal: AbortSignal, messages: readonly PlatformModelMessage[] = []) {
        calls.push({ text, messages })
        return 'answer ' + text
      },
    }
    const options = { db, auth, memory, models, host: { persona: { personality: 'Base guidance' } },
      personas: { personas: [{ id: 'researcher', name: 'Researcher', personality: 'Research role' }, { id: 'coach', name: 'Coach' }],
        privateBinding: 'coach' }, bindings: { agents: [{ id: 'agent', personaId: 'researcher' }] }, now: () => 50 }
    const first = createPlatformConversation(options)
    const scene = { trustDomain: 'owner', ownerUserId: 'owner', agentId: 'agent', scopeKind: 'owner', scopeId: 'web:default' } as const
    const other = { ...scene, scopeId: 'web:unrelated' }
    for (const [scope, id, content] of [[scene, 'memory-one', '北京 this conversation'], [other, 'memory-two', '北京 other conversation']] as const) {
      await memory.longTerm.upsertEntry({ scope, id, kind: 'episode', epistemic: 'reported', content, now: 10,
        provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: 10 } })
    }
    const text = '北京'
    assert.equal(await first.replyWeb(owner, { id: 'default', text, turnId: 'turn-1' }, 'Owner'), 'answer 北京')
    assert.match(JSON.stringify(calls[0]), /Research role/u)
    assert.match(JSON.stringify(calls[0]), /this conversation/u)
    assert.doesNotMatch(JSON.stringify(calls[0]), /other conversation/u)
    const second = createPlatformConversation(options)
    assert.equal(await second.replyWeb(owner, { id: 'default', text, turnId: 'turn-1' }, 'Owner'), 'answer 北京')
    assert.equal(calls.length, 1)
    await assert.rejects(second.replyWeb(owner, { id: 'default', text: 'changed', turnId: 'turn-1' }, 'Owner'), /conflict/u)
    await second.replyWeb(owner, { id: 'default', text: 'next', turnId: 'turn-2' }, 'Owner')
    assert.ok(calls[1]?.messages.some(row => row.role === 'assistant' && row.content === 'answer 北京'))
    assert.equal((await second.history('default', { limit: 10 })).messages.length, 4)
    assert.equal((await second.rename('default', 'Updated title', owner)).session?.title, 'Updated title')
    assert.equal((await second.list({ limit: 20 })).sessions[0]?.title, 'Updated title')
    await second.bind('ws-coach', 'coach', 0, owner, 'Coaching')
    await assert.rejects(second.replyWeb(owner, { id: 'ws-coach', text: 'bad', personaId: 'researcher', revision: 1 }, 'Owner'), /conflict/u)
    await second.replyWeb(owner, { id: 'ws-coach', text: 'coach here', personaId: 'coach', revision: 1 }, 'Owner')
    assert.match(JSON.stringify(calls[2]), /Persona: Coach/u)
    assert.equal((await second.workspace()).sessions[0]?.title, 'Coaching')
    await second.replyExternal('external', channel, {
      nodeId: 'qq', messageId: '1', address: { accountId: '5678', conversationId: '1234', kind: 'direct' },
    })
    assert.match(JSON.stringify(calls[3]), /Persona: Coach/u)
    assert.doesNotMatch(JSON.stringify(calls[3]), /coach here|Updated title|this conversation/u)
    const migrated = { ...scene, scopeId: 'qq:account:5678:1234' }
    const migratedKey = serializeUnifiedScopeKey(migrated)
    await memory.working.appendMessage({ scope: migrated, id: 'migrated-message', senderId: 'owner', senderName: 'Owner',
      role: 'user', text: 'legacy private history', createdAt: 11, platformMessageId: 'legacy-delivery' })
    await memory.working.appendMessage({ scope: migrated, id: 'migrated-secret', senderId: 'owner', senderName: 'Owner',
      role: 'user', text: 'secret-test-token', createdAt: 12 })
    await memory.longTerm.upsertEntry({ scope: migrated, id: 'legacy-memory', content: '北京 legacy private memory', kind: 'episode',
      epistemic: 'reported', provenance: { sourceScopeKey: migratedKey, occurredAt: 11 }, now: 11 })
    const origin = { nodeId: 'qq', messageId: '2', address: { accountId: '5678', conversationId: '1234', kind: 'direct' } } as const
    const link = { nodeId: 'qq', accountId: '5678', conversationId: '1234', senderId: '1234', personaId: 'coach', scopeKey: migratedKey }
    const linked = (overrides: Partial<typeof link> = {}) => createPlatformConversation({ ...options,
      host: { ...options.host, channelHistoryLinks: [{ ...link, ...overrides }] } })
    await second.replyExternal('北京', channel, { ...origin, messageId: 'isolated' })
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /legacy private/u)
    const withLink = linked()
    await withLink.replyExternal('北京', channel, origin)
    assert.match(JSON.stringify(calls.at(-1)), /legacy private history/u)
    assert.match(JSON.stringify(calls.at(-1)), /legacy private memory/u)
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /secret-test-token/u)
    await assert.rejects(withLink.replyExternal('北京', channel, { ...origin, messageId: 'legacy-delivery' }), /conflict/u)
    const callsBeforeRetry = calls.length
    await withLink.replyExternal('北京', channel, origin)
    assert.equal(calls.length, callsBeforeRetry)
    assert.deepEqual((await memory.working.listRecentMessages(migrated)).map(row => row.id), ['migrated-message', 'migrated-secret'])
    await assert.rejects(withLink.replyExternal('北京', await auth.authenticatedOwner('channel', 'different', signal), origin), /not_found/u)
    assert.throws(() => linked({ personaId: 'researcher' }), /invalid_request/u)
    assert.throws(() => linked({ scopeKey: serializeUnifiedScopeKey({ ...migrated, ownerUserId: 'another' }) }), /invalid_request/u)
    assert.throws(() => linked({ scopeKey: 'public:agent:private:other' }), /invalid_request/u)
    assert.throws(() => linked({ scopeKey: serializeUnifiedScopeKey(scene) }), /invalid_request/u)
    const library = await withLink.personaLibrary()
    assert.equal(library.revision, '0')
    const updated = library.personas.map(row => row.id === 'coach' ? { ...row, name: 'Updated coach', tone: 'Measured tone' } : row)
    const saved = await withLink.savePersonaLibrary({ revision: library.revision, personas: updated, privateBinding: 'researcher' }, owner, () => {})
    assert.equal(saved.revision, '1')
    assert.equal((await linked().personas()).personas.find(row => row.id === 'coach')?.name, 'Updated coach')
    await assert.rejects(withLink.savePersonaLibrary({ revision: '0', personas: updated }, owner, () => {}), /conflict/u)
    await assert.rejects(withLink.savePersonaLibrary({ revision: '1', personas: updated.filter(row => row.id !== 'coach') }, owner, () => {}), /conflict/u)
    await withLink.replyExternal('北京', channel, { ...origin, messageId: 'new-assigned' })
    assert.match(JSON.stringify(calls.at(-1)), /Research role/u)
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /legacy private|coach here/u)
    await withLink.replyExternal('北京', channel, { ...origin, messageId: 'explicit-role' }, 'coach')
    assert.match(JSON.stringify(calls.at(-1)), /Updated coach|Measured tone/u)
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /legacy private|coach here/u)
    const iterator = second.watch('default', signal)
    assert.equal((await iterator.next()).value?.event, 'messages_changed')
    await iterator.return(undefined)

    const { record } = await memory.working.appendMessage({ scope: scene, senderId: 'agent', senderName: 'Shiloh',
      role: 'assistant', text: 'reminder', platformMessageId: 'jarvis-commitment:case:50',
      attachmentsJson: JSON.stringify({ notification: { settled: false } }), createdAt: 50 })
    const early = await second.history('default', { limit: 1 })
    assert.equal(early.messages[0]?.notification?.settled, false)
    await memory.working.updateMessageAttachments!(scene, record.id, JSON.stringify({
      notification: { deliveredChannels: ['webhook:first'], failedChannels: ['webhook:second'] },
    }), record.attachmentsJson)
    const replay = second.watch('default', signal, early.revision)
    const event = (await replay.next()).value
    assert.equal(event?.event, 'messages_changed')
    const final = await first.history('default', { limit: 1 })
    assert.equal(final.messages[0]?.id, record.id)
    assert.deepEqual(final.messages[0]?.notification?.deliveredChannels, ['webhook:first'])
    assert.deepEqual(final.messages[0]?.notification?.failedChannels, ['webhook:second'])
    assert.deepEqual(event?.data, { sessionId: 'default', lastSeq: record.seq, revision: final.revision, changedMessages: final.messages })
    await replay.return(undefined)
  } finally { await db.close() }
})
