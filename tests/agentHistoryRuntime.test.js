import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAgentBindingDirectory, createAgentRuntime } from '../dist/backend/core/index.js'
import { createAgentHistoryStore, agentHistoryId } from '../dist/backend/modules/memory/infrastructure/agentHistoryStore.js'
import { createPersonMemoryStore } from '../dist/backend/modules/memory/infrastructure/personMemoryStore.js'
import { personMemoryAddress } from '../dist/backend/modules/memory/infrastructure/personMemoryContext.js'
import { createConversationMemoryStore, conversationMemoryId } from '../dist/backend/modules/memory/infrastructure/conversationMemoryStore.js'
import { agentPersonaScopeId, platformAccountKey } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'

const redisTest = { skip: !redisAvailable, timeout: 30_000 }
const sourceMarker = '仅供历史查询的原始证据'
const derivedMarker = '历史查证后模型派生正文'
const reply = `${derivedMarker}：当时的预算尚待确认。`
const oldTexts = Array.from({ length: 3 }, (_, index) => `${sourceMarker}-${index}：${'这是以前说过的预算资料。'.repeat(140)}证据结尾-${index}`)
const query = { question: '查证我以前说过的话', source: 'recent', keywords: [], user_id: 'requester', limit: 20 }
const section = () => ({ enabled: true, reflection: { enabled: false }, rhythm: { enabled: false }, mood: { enabled: false },
  personProfile: { enabled: false }, meme: { enabled: false }, userStyle: { enabled: false }, lifeThreads: { enabled: false },
  wake: { probability: 0, proactiveProbability: 0, batchWindowMs: 1000 },
  turn: { maxToolRounds: 10, minSendGapMs: 0, maxSendsPerTurn: 1 }, toolPolicy: { mode: 'open' } })
function call(name, args, id = name) {
  return { choices: [{ message: { content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }
}
function decodeHistory(content) {
  const value = JSON.parse(content)
  return value.kind === 'tool_outcome' ? JSON.parse(value.content) : value
}
async function waitFor(probe, label) {
  const until = performance.now() + 6500
  while (performance.now() < until) { const found = await probe(); if (found) return found; await delay(15) }
  assert.fail(typeof label === 'function' ? label() : label)
}
function historyResult(request) {
  const row = request.messages.findLast(message => message.role === 'tool' && message.name === 'chatHistoryTool')
  assert.ok(row, 'the real history tool response reaches the next model request')
  assert.ok(row.content.length > 4000, 'long evidence is not silently clipped at the generic 4000-character tool limit')
  const value = decodeHistory(row.content)
  assert.equal(value.status, 'found')
  assert.deepEqual(new Set(value.messages.map(message => message.message_id)), new Set(['old-0', 'old-1', 'old-2']))
  for (const [index, text] of oldTexts.entries()) assert.equal(value.messages.find(message => message.message_id === `old-${index}`).content, text)
  return value
}

async function fixture(t, options = {}) {
  const redis = await createAgentRedisFixture(t, 'history-runtime')
  const { reader, storage, prefix, isCurrent } = redis
  const account = { platform: 'fixture', namespace: 'history-tenant', id: 'robot' }
  const target = { account, kind: 'group', id: 'room' }, sender = { ...account, id: 'requester' }
  const config = { version: 1, agents: [{ id: 'role', personaId: 'default' }, { id: 'other', personaId: 'default' }],
    connections: [{ id: 'connection', platform: account.platform, namespace: account.namespace, accountId: account.id }],
    bindings: [{ connectionId: 'connection', kind: 'group', conversationId: target.id, agentId: 'role' }] }
  let directory = createAgentBindingDirectory(config, 'initial'), accept, host, attempts = 0, terminal = false, secondSeen = false
  const now = Date.now(), requests = [], sends = [], diagnostics = []
  const initialBinding = directory.resolve(target), address = personMemoryAddress(target)
  const identity = { botId: address.botId, personaId: agentPersonaScopeId(initialBinding.agentId) }
  const history = createAgentHistoryStore(storage), memory = createPersonMemoryStore({ redis: storage, now: () => now })
  const inboxKey = prefix + `agent:inbox:group-text:${platformAccountKey(account)}`
  const f = { ...redis, account, target, sender, identity, address, initialBinding, history, memory, requests, sends, diagnostics,
    get host() { return host }, get attempts() { return attempts }, get terminal() { return terminal }, get secondSeen() { return secondSeen },
    binding: () => directory.resolve(target),
    rebind() { directory = createAgentBindingDirectory({ ...config, bindings: [{ ...config.bindings[0], agentId: 'other' }] }, 'replacement') },
    async revoke(messageId = 'old-0') { await memory.revokeSource({ identity, scene: address.scene, messageId }) },
    async recall(messageId = 'old-0') { await accept({ kind: 'recall', target, messageId }) },
    async emit(id, text, directed = false, at = now) {
      await accept({ kind: 'message', message: { version: 1, conversation: target, sender, senderName: '本人',
        messageId: id, occurredAt: at, text, parts: [{ kind: 'text', text }], mentions: directed ? [account] : [], directedToAccount: directed } })
    },
    async idle() { return !await reader.lLen(inboxKey) },
    async settled() { return terminal && await f.idle() },
    async wait() { await waitFor(f.settled, () => `history turn does not settle: ${diagnostics.join('|')}`) },
    async trigger() { await f.emit('trigger', '查证我以前说过的话', true) },
    async assertEphemeral() {
      const narrative = await createConversationMemoryStore(storage).load(conversationMemoryId(initialBinding))
      assert.deepEqual(narrative?.episodes ?? [], [])
      for (const redisKey of await reader.keys(prefix + '*')) {
        if (await reader.type(redisKey) !== 'string') continue
        assert.doesNotMatch(await reader.get(redisKey), new RegExp(derivedMarker), `derived evidence leaked to ${redisKey.slice(prefix.length)}`)
      }
    },
  }
  host = createAgentRuntime({ storage, isExecutionCurrent: isCurrent, now: () => now,
    history: { enabled: true, retentionDays: 30, maxMessagesPerConversation: 1000 },
    useTextGroup: () => true,
    adapters: [{ id: 'connection', account, botUserId: account.id, botName: 'fixture', isReady: () => Boolean(accept),
      async start(consume) { accept = consume }, stop() {}, actions: { async send(action, guard) {
        if (!guard.isCurrent()) return { state: 'failed', code: 'cancelled' }
        sends.push(structuredClone(action)); return { state: 'sent', messageId: 'confirmed-history-reply' }
      } } }],
    logger: { info() {}, warn(text) { diagnostics.push(text) }, error(...args) { diagnostics.push(args.map(String).join(' ')) } },
    getSection: section, getExecutionConfig: () => ({ providers: 'openai', useTools: true }),
    resolvePersona(address) { const binding = directory.resolve(address); return binding && { binding, persona: { name: 'fixture' }, systemContent: '' } },
    async YTapi(request, _config, _signal, _current, ensureCurrent) {
      attempts++
      const hasHistory = request.messages.some(row => row.role === 'tool' && row.name === 'chatHistoryTool')
      if (hasHistory) {
        secondSeen = true
        if (options.beforeModel && attempts === 2) await options.beforeModel(f, request)
      }
      try { await ensureCurrent?.() } catch (error) { terminal = true; throw error }
      requests.push(structuredClone(request))
      if (requests.length === 1) return call('chatHistoryTool', query)
      if (options.beforeReply && requests.length === 2) await options.beforeReply(f, request)
      terminal = true
      return options.script ? options.script(f, requests.length, request) : { choices: [{ message: { content: reply } }] }
    },
  })
  t.after(async () => { await host.stop() })
  await host.start()
  for (const [index, text] of oldTexts.entries()) await f.emit(`old-${index}`, text, false, now - 60_000 + index)
  await waitFor(async () => (await history.read(agentHistoryId(initialBinding)))?.rows.length === 3 && await f.idle(), 'real Core history capture without a semantic backend')
  assert.equal(requests.length, 0, 'ordinary old sources do not wake the synthetic model')
  return f
}

test('Core explicit history works without embeddings, gives the model complete long JSON and keeps evidence and its reply ephemeral', redisTest, async t => {
  const f = await fixture(t)
  await f.trigger(); await f.wait()
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests[0].tools.some(tool => tool.function.name === 'chatHistoryTool'))
  historyResult(f.requests[1])
  assert.equal(f.sends.length, 1)
  assert.deepEqual(f.sends[0].parts, [{ kind: 'text', text: reply }])
  await f.assertEphemeral()
})

test('history grants are rechecked at the provider boundary and before sending after source revocation, recall or rebinding', redisTest, async t => {
  for (const mode of ['revoke-before-model', 'rebind-before-model', 'source-recall-before-reply', 'trigger-recall-before-reply']) await t.test(mode, async t => {
    const beforeModel = mode.endsWith('before-model') ? async (f, request) => {
      historyResult(request)
      if (mode.startsWith('revoke')) await f.revoke()
      else f.rebind()
    } : undefined
    const beforeReply = mode.endsWith('before-reply') ? async (f, request) => {
      historyResult(request)
      await f.recall(mode.startsWith('trigger') ? 'trigger' : 'old-0')
    } : undefined
    const f = await fixture(t, { beforeModel, beforeReply })
    await f.trigger(); await f.wait()
    assert.equal(f.secondSeen, true)
    assert.equal(f.requests.length, beforeModel ? 1 : 2)
    assert.equal(f.sends.length, 0)
    await f.assertEphemeral()
  })
})

test('binding replacement clears old recent rows before the new role can query history', redisTest, async t => {
  const f = await fixture(t, { terminalRound: 2, async script(_f, _round, request) {
    const result = decodeHistory(request.messages.findLast(row => row.role === 'tool' && row.name === 'chatHistoryTool').content)
    assert.equal(result.status, 'not_found'); assert.deepEqual(result.messages, [])
    return { choices: [{ message: { content: '' } }] }
  } })
  f.rebind(); await f.trigger(); await f.wait()
  assert.doesNotMatch(JSON.stringify(f.requests), new RegExp(sourceMarker))
  assert.equal(f.sends.length, 0)
})
