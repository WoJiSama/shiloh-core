import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createPlatformPreferences, readPlatformNotificationPolicy } from '../../apps/server/bootstrap/platformPreferences.js'
import type { AgentConsoleContext, AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const owner = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
const context: AgentConsoleContext = { principal: { id: 'owner', username: null, via: 'session' },
  signal: new AbortController().signal, isCurrent: () => true, ensureCurrent() {} }

async function fixture(t: TestContext) {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const documents = new ScopedDocuments(db, owner)
  const preferences = createPlatformPreferences({ documents, allowsText: text => !text.includes('private-value'),
    now: () => Date.parse('2026-12-01T00:00:00Z'), async resolveExperienceScope(session, persona) {
      return session === 'session' && persona === 'persona' ? 'trusted-scope' : undefined
    } })
  const call = async (operation: string, body: AgentConsoleJson = null, query = {}) => {
    const service = preferences.services.find(item => item.operation === operation)!
    const result = await service.handle!({ body, query, pathname: service.path, params: {}, method: service.method }, context)
    assert(result.kind === 'json')
    return result.value as Record<string, AgentConsoleJson>
  }
  return { documents, preferences, call }
}

test('notification defaults, configured local morning and optimistic settings', async t => {
  const { call, documents } = await fixture(t)
  const defaultPolicy = await readPlatformNotificationPolicy(documents, Date.parse('2026-12-01T00:00:00Z'))
  assert.equal(defaultPolicy.localTime, '08:00')
  assert.equal(defaultPolicy.morningTime, '08:00')
  assert.equal(defaultPolicy.quiet, false)
  assert.equal((await readPlatformNotificationPolicy(documents, Date.parse('2026-12-01T16:00:00Z'))).quiet, true)
  const input = { alerts: true, morningBrief: true, morningTime: '08:30', accountSwitch: 'ask', revision: 0 }
  const outcomes = await Promise.allSettled([call('notifications.change', input), call('notifications.change', input)])
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal((await call('notifications.read')).revision, 1)
  assert.equal((await readPlatformNotificationPolicy(documents)).morningTime, input.morningTime)
  const { schema, version, updatedAt, ...settings } = (await call('jarvis.settings.read')).settings as Record<string, AgentConsoleJson>
  await call('jarvis.settings.write', { expectedVersion: version!, settings: { ...settings, doNotDisturb: true } })
  assert.equal((await readPlatformNotificationPolicy(documents)).quiet, true)
})

test('experience stays in its resolved role scope and archives repeatedly unhelpful material', async t => {
  const { call } = await fixture(t)
  const query = { sessionId: 'session', personaId: 'persona' }
  const value = await call('experience.update', {
    action: 'save', proposal: { bucket: 'global_pref', summary: 'Summarize decisions', criteria: {} },
  }, query)
  const id = (value.drafts as { id: string }[])[0]!.id
  await call('experience.update', { action: 'decision', id, approve: true }, query)
  assert.deepEqual((await call('experience.read')).entries, [])
  await assert.rejects(call('experience.read', null, { ...query, sessionId: 'unverified' }))
  for (const executionId of ['execution1', 'execution1', 'execution2']) {
    await call('experience.update', { action: 'feedback', id, executionId, helpful: false }, query)
  }
  assert.equal(((await call('experience.read', null, query)).entries as { bucket: string }[])[0]?.bucket, 'cold_archive')
})

test('CLI experience matches the actual host, excludes archived or unrelated lessons and respects the byte cap', async t => {
  const { documents, preferences } = await fixture(t)
  await documents.save('experience', 'owner', { drafts: [], entries: [
    { bucket: 'global_pref', summary: 'x'.repeat(400), criteria: {} },
    { bucket: 'global_pref', summary: 'global', criteria: {} },
    { bucket: 'cold_archive', summary: 'old', criteria: {} },
    { bucket: 'env_stack', summary: 'wrong platform', criteria: { environment: { platform: 'other' } } },
    { bucket: 'env_stack', summary: 'local only', criteria: { environment: { platform: process.platform, tool: 'codex' } } },
    { bucket: 'repo_lesson', summary: 'repo', criteria: { repositoryId: 'workspace', keywords: ['check'] } },
    { bucket: 'repo_lesson', summary: 'different repo', criteria: { repositoryId: 'other', keywords: ['check'] } },
  ] }, 0)
  const target = { deviceId: 'device', tool: 'codex' as const, permission: 'read-only' as const, workspaceId: 'workspace', includeExperience: true }
  const claim = { runId: 'run', stepId: 'step', leaseId: 'lease', leaseUntilMs: Date.now() + 2000,
    blackboard: { trigger: {}, input: [], shared: [] }, node: { id: 'node', label: 'label', kind: 'cli' as const, goal: 'Check this', target } }
  assert.deepEqual(await preferences.experience(claim), ['repo', 'local only', 'global'])
  target.includeExperience = false
  assert.deepEqual(await preferences.experience(claim), [])
})

test('clipboard tracks revisions and tombstones in owner documents', async t => {
  const { call } = await fixture(t)
  const entryId = '02480000-abcd-1111-aaaa-0123456789ab'
  await assert.rejects(call('transfers.clipboard', { action: 'publish', mode: 'manual', entryId, sourceApp: 'editor', text: 'private-value' }))
  await call('transfers.clipboard', { action: 'publish', mode: 'manual', entryId, sourceApp: 'editor', text: 'synthetic clip' })
  const pull = await call('transfers.clipboard', { action: 'pull', cursor: 0 })
  assert.equal((pull.entries as { text: string }[])[0]?.text, 'synthetic clip')
  await call('transfers.clipboard', { action: 'delete', entryId })
  assert.deepEqual((await call('transfers.clipboard', { action: 'pull', cursor: 1 })).tombstones, [entryId])
})
