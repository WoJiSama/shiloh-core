import assert from 'node:assert/strict'
import test from 'node:test'
import { createDrafts } from '../../apps/server/bootstrap/platformDrafts.js'
import type { AuthorizationContext } from '../../packages/core/contracts/authorization.js'
import { AccountBudgetError } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

test('a paid invalid channel proposal is retained and an unknown model outcome freezes the request', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const actor: AuthorizationContext = {
    tenantId: 'native', ownerUserId: 'owner', actorUserId: 'owner', principalId: 'owner', agentId: 'hespera',
    source: 'channel', role: 'owner', trustDomain: 'owner', policyRevision: 1, grantGeneration: 1,
    signal: new AbortController().signal,
  }
  const documents = new ScopedDocuments(db, actor)
  const unexpectedWorkflow = async () => { throw new Error('Channel drafts cannot execute workflows') }
  const engine = { get: unexpectedWorkflow, save: unexpectedWorkflow, trigger: unexpectedWorkflow }
  const policy = { read: async () => ({ mode: 'review' as const, revision: 1 }) }
  let startModel: () => void
  let timeOutModel: () => void
  const modelStarted = new Promise<void>(resolve => { startModel = resolve })
  const modelTimeout = new Promise<void>(resolve => { timeOutModel = resolve })
  let calls = 0
  const makeDraft = () => createDrafts(engine, {
    allowsText: () => true,
    endpointRefs: ['config:model:fixture'],
    privateChannels: async () => [],
    async chat(prompt: string) {
      calls++
      if (prompt === 'Over budget') {
        if (calls === 3) throw new AccountBudgetError('budget_exhausted')
        return JSON.stringify({ steps: ['Review'] })
      }
      if (prompt === 'Unknown') {
        startModel()
        await modelTimeout
        throw new DOMException('Model response timed out', 'TimeoutError')
      }
      return 'A proposal without JSON'
    },
  }, policy, documents, () => {})
  const bad = { prompt: 'Invalid', requestId: 'message-invalid' }
  await assert.rejects(makeDraft()(actor, bad), { code: 'invalid_request', message: 'Invalid proposal JSON' })
  await assert.rejects(makeDraft()(actor, bad), { code: 'invalid_request', message: 'Invalid proposal JSON' })
  assert.equal(calls, 1)
  const row = await db.one<{ payload_json: string }>('SELECT payload_json FROM platform_documents WHERE document_kind=?', ['lane_draft'])
  assert(row)
  const saved = JSON.parse(row.payload_json)
  assert.equal(saved.response, 'A proposal without JSON')
  assert.equal(saved.parseError, 'Invalid proposal JSON')
  const unknown = { prompt: 'Unknown', requestId: 'message-timeout' }
  const timeout = assert.rejects(makeDraft()(actor, unknown), { reason: 'uncertain' })
  await modelStarted
  await assert.rejects(makeDraft()(actor, unknown), { code: 'conflict', message: 'Draft model outcome is pending or unknown' })
  timeOutModel!()
  await timeout
  await assert.rejects(makeDraft()(actor, unknown), { reason: 'uncertain' })
  assert.equal(calls, 2)
  const unbilled = { prompt: 'Over budget', requestId: 'message-over-budget' }
  await assert.rejects(makeDraft()(actor, unbilled), { code: 'budget_exhausted' })
  const created = await makeDraft()(actor, unbilled)
  assert.equal(created.graph.nodes[1]?.goal, 'Review')
  assert.deepEqual(await makeDraft()(actor, unbilled), created)
  assert.equal(calls, 4)
})
