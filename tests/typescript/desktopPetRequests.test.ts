import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createPlatformConversation } from '../../apps/server/bootstrap/platformConversation.js'
import { createSqlMemoryStorage } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { createPlatformPet } from '../../apps/server/bootstrap/platformPet.js'
import { ModelChatTimeoutError } from '../../apps/server/bootstrap/platformModels.js'
import type { PetAction, PetReply } from '../../packages/core/contracts/deviceProtocolV2.js'
import { parseDeviceProtocolV2Frame } from '../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { AccountRouteError } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { AccountBudgetError } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'

const action = { type: 'pet_action', requestId: 'request-one', action: 'chat', message: 'Explain the result.' } as const
const deviceId = 'test-device'

function fixture(t: TestContext, chat: () => Promise<string>) {
  let transferAllowed = true
  let handle!: (deviceId: string, frame: PetAction) => Promise<PetReply>
  const scope = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
  const signal = new AbortController().signal
  const pet = createPlatformPet({
    db: { one: async () => ({ record_id: deviceId, state_code: 'pet', revision_no: 1, updated_ms: 1, payload_json: '{}' }) },
    auth: { scope, authenticatedOwner: async () => ({ source: 'device', signal }) },
    signal,
    devices: {
      transferAllowed: () => transferAllowed,
      petDevices: () => [deviceId],
      onPet: (callback: typeof handle) => { handle = callback },
      sendPet: () => true,
    },
    allowsText: () => true,
    conversation: { workspace: async () => ({ sessions: [] }),
      sessionBinding: async (id: string) => {
        assert.equal(id, 'default')
        return { personaId: 'default', revision: 0 }
      }, replyWeb: chat },
    inbox: () => ({ active: 0, pending: [], online: 1 }),
  } as unknown as Parameters<typeof createPlatformPet>[0])
  t.after(() => pet.close())
  return { pet, send: (frame: PetAction) => handle(deviceId, frame), revoke: () => { transferAllowed = false } }
}

test('duplicate pet request IDs share an in-flight operation and replay its result', { timeout: 10_000 }, async t => {
  let start!: () => void
  let finish!: (message: string) => void
  const started = new Promise<void>(resolve => { start = resolve })
  const reply = new Promise<string>(resolve => { finish = resolve })
  let calls = 0
  const { pet, send, revoke } = fixture(t, () => { calls += 1; start(); return reply })
  const original = send(action)
  await started
  assert.equal(pet.busy(), true)
  const duplicate = send(action)
  assert.equal((await send({ ...action, requestId: 'another-request' })).errorCode, 'busy')
  assert.equal((await send({ ...action, message: 'Changed payload.' })).errorCode, 'invalid_request')
  finish('😀'.repeat(5_000))
  const result = await original
  assert.equal(result.truncated, true)
  assert.equal(result.message.length, 3000)
  assert.deepEqual(parseDeviceProtocolV2Frame(JSON.stringify(result)), result)
  assert.deepEqual(await duplicate, result)
  assert.deepEqual(await send(action), result)
  assert.equal(calls, 1)
  assert.equal(pet.busy(), false)
  assert.equal(pet.retain(), true)
  revoke()
  assert.equal((await send(action)).errorCode, 'unauthorized')
})

test('a timeout after dispatch remains unknown in the ledger and reaches the desktop without resubmission', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent' })
  await auth.bootstrap()
  const owner = await auth.authenticatedOwner('device', deviceId, new AbortController().signal)
  let calls = 0
  const conversation = createPlatformConversation({ db, auth, host: {}, memory: createSqlMemoryStorage(db, auth.scope),
    models: { allowsText: () => true, async chat() {
      calls++
      throw new ModelChatTimeoutError('provider_usage_unknown')
    } } })
  const input = { id: 'default', text: action.message, turnId: action.requestId }
  const { send } = fixture(t, () => conversation.replyWeb(owner, input, 'Owner'))
  const result = await send(action)
  assert.equal(result.errorCode, 'timeout')
  assert.deepEqual(await send(action), result)
  const status = await conversation.turnStatus(owner, input.id, input.turnId)
  assert.equal(status.state, 'unknown')
  assert.equal(status.retryable, false)
  const reconnected = fixture(t, () => conversation.replyWeb(owner, input, 'Owner'))
  const uncertain = await reconnected.send(action)
  assert.equal(uncertain.errorCode, 'turn_unknown')
  assert.deepEqual(parseDeviceProtocolV2Frame(JSON.stringify(uncertain)), uncertain)
  assert.equal(calls, 1)
})

test('pet chat reports safe structured Hub and model failures', async t => {
  const cases = [
    [new AccountRouteError('no_route'), 'no_model'],
    [new AccountBudgetError('budget_exhausted'), 'budget_exhausted'],
    [new AccountRouteError('provider_rejected', 'rate_limited'), 'rate_limited'],
    [new AccountRouteError('provider_rejected', 'unauthorized'), 'unauthorized'],
    [new DOMException('private provider response', 'TimeoutError'), 'timeout'],
    [new ModelChatTimeoutError('provider_usage_unknown'), 'timeout'],
    [new Error('private provider response'), 'unavailable'],
  ] as const
  for (const [error, code] of cases) {
    const { send } = fixture(t, async () => { throw error })
    const response = await send(action)
    assert.equal(response.ok, false)
    assert.equal(response.errorCode, code)
    assert.doesNotMatch(response.message, /private provider response/u)
  }
})
