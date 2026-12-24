import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createAgentBindingDirectory, createAgentRuntime } from '../dist/backend/core/index.js'
import { createCommitmentStore, COMMITMENT_LEASE_MS } from '../dist/backend/modules/commitments/infrastructure/commitmentStore.js'
import { agentBindingIdentity } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'

const account = { platform: 'qq', namespace: 'global', id: '985302001' }
const target = { account, kind: 'group', id: '984222001' }
const author = { ...account, id: '984222002' }
const logger = { info() {}, warn() {}, error() {} }
const hash = text => createHash('sha256').update(text).digest('hex')

async function waitFor(check, description) {
  const deadline = performance.now() + 8000
  while (performance.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(20)
  }
  assert.fail('Timed out awaiting ' + description)
}

async function fixture(t, { model, deliver, verify }) {
  const { storage, isCurrent } = await createAgentRedisFixture(t, 'core-scheduling')
  const connections = [{ id: 'qq', platform: 'qq', namespace: 'global', accountId: account.id }]
  const directory = agentId => createAgentBindingDirectory({ version: 1, connections,
    agents: [{ id: agentId, personaId: 'default' }],
    bindings: [{ agentId, kind: 'group', connectionId: 'qq', conversationId: target.id }],
  }, agentId)
  let bindings = directory('shiloh')
  let at = Date.UTC(2026, 10, 22, 11), ready = false, receive
  const history = new Map(), sent = [], calls = []
  const store = createCommitmentStore({ redis: storage, logger })
  const adapter = {
    id: 'qq', account, botUserId: account.id, botName: '希洛',
    async start(accept) { receive = accept; ready = true },
    stop() { ready = false },
    isReady: () => ready,
    async readMessage(scene, id, guard) {
      assert.deepEqual(scene, target)
      return guard.isCurrent() ? history.get(id) : undefined
    },
    async findOwnTextDelivery(scene, proof, guard) {
      assert.deepEqual(scene, target)
      return guard.isCurrent() && verify ? verify(proof) : undefined
    },
    actions: { async send(action, guard) {
      assert.deepEqual(action.target, target)
      await guard.ensureCurrent()
      assert.equal(guard.isCurrent(), true)
      const text = action.parts.filter(part => part.kind === 'text').map(part => part.text).join('')
      const attempt = { text, parts: action.parts, messageId: String(870003000 + sent.length), at }
      sent.push(attempt)
      return deliver ? deliver(attempt) : { state: 'sent', messageId: attempt.messageId }
    } },
  }
  const options = {
    storage, isExecutionCurrent: isCurrent, adapters: [adapter], logger, now: () => at, unifiedGroupChat: true,
    managementBindings: { list: () => bindings.listBindings(), resolve: scene => bindings.resolve(scene) },
    resolvePersona(scene) {
      const binding = bindings.resolve(scene)
      return binding && { binding, persona: { name: '希洛' }, systemContent: '' }
    },
    getSection: () => ({ wake: { batchWindowMs: 1000, probability: 0, proactiveProbability: 0 }, wakeGate: { enabled: false },
      reflection: { enabled: false }, lifeThreads: { enabled: false }, personProfile: { enabled: false },
      mood: { enabled: false }, userStyle: { enabled: false } }),
    getExecutionConfig: () => ({ useTools: true }),
    async YTapi(request) { calls.push(request); return model(request) },
  }
  let host = createAgentRuntime(options)
  t.after(() => host.stop())
  async function message(text, directedToAccount = false) {
    const messageId = String(870002000 + history.size)
    const message = { version: 1, conversation: target, sender: author, senderName: '成员', occurredAt: at, messageId, text,
      parts: [{ kind: 'text', text }], directedToAccount, mentions: directedToAccount ? [account] : [] }
    history.set(messageId, message)
    await receive({ kind: 'message', message })
    return message
  }
  function task(id, text, nextAt, groupSource) {
    const binding = bindings.resolve(target)
    return { id, group_id: target.id, creator_id: author.id, creator_name: '成员', intent: text,
      schedule: { kind: 'once', time: nextAt }, deliver: 'static', static_message: text, mentionCreator: false,
      expiry_at: 0, next_run_at: nextAt, status: 'active', last_run_at: 0, last_result: '', retry_count: 0,
      created_at: at, bot_id: account.id, scope: binding, bindingIdentity: agentBindingIdentity(binding),
      ...(groupSource ? { groupSource, sourceAt: groupSource.at } : {}) }
  }
  return {
    storage, store, calls, sent, message, task,
    get host() { return host },
    get at() { return at },
    set at(value) { at = value },
    async restart() { await host.stop(); host = createAgentRuntime(options); await host.start() },
    replaceBinding() { bindings = directory('replacement') },
    revokeSource(id) { history.delete(id) },
  }
}

test('due group reminders with a vanished source or a changed binding stop before dispatch', {
  skip: !redisAvailable, timeout: 20_000,
}, async t => {
  const h = await fixture(t, { model: () => assert.fail('no model turn'), deliver: () => assert.fail('no delivery') })
  await h.host.start()
  const source = await h.message('原活动时间的依据')
  const proof = { messageId: source.messageId, authorId: author.id, at: source.occurredAt }
  await h.store.createCommitment(h.task('vanished-source', '取消的来源', h.at + 1000, proof))
  await h.store.createCommitment(h.task('old-binding', '旧角色的任务', h.at + 2000))
  h.revokeSource(source.messageId)
  h.at += 1001
  await h.host.resumePendingWork()
  await waitFor(async () => (await h.store.getCommitment('vanished-source')).status === 'cancelled', 'source revocation')
  h.replaceBinding()
  h.at += 1000
  await h.host.resumePendingWork()
  await waitFor(async () => (await h.store.getCommitment('old-binding')).status === 'cancelled', 'binding revocation')
  assert.deepEqual(h.sent, [])
})

test('a process interrupted after dispatch leaves one recoverable proof and never sends again', {
  skip: !redisAvailable, timeout: 20_000,
}, async t => {
  const attempts = []
  const h = await fixture(t, {
    model: () => assert.fail('no model turn'),
    deliver: () => assert.fail('the old process already tried to send'),
    verify(proof) {
      attempts.push(proof)
      return { conversation: target, author: account, messageId: '870004000', occurredAt: proof.from }
    },
  })
  await h.store.createCommitment(h.task('in-flight-on-restart', '部署前已尝试派发', h.at))
  const [claimed] = await h.store.takeDueCommitments(h.at)
  const at = h.at
  assert.ok(await h.store.beginGroupDispatch(claimed, { at, sha256: hash('部署前已尝试派发'), nextCheckAt: at + 5000 }, () => true))
  h.at = at + COMMITMENT_LEASE_MS + 1
  await h.host.start()
  await waitFor(async () => (await h.store.getCommitment(claimed.id)).status === 'completed', 'pre-restart dispatch confirmed')
  assert.deepEqual(attempts, [{ sha256: hash('部署前已尝试派发'), from: at, until: at + 60_000 }])
  assert.equal((await h.store.getCommitment(claimed.id)).groupDispatch.messageId, '870004000')
  assert.deepEqual(h.sent, [])
})
