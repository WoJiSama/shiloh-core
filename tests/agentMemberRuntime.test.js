import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAgentBindingDirectory, createAgentRuntime } from '../dist/backend/core/index.js'
import { platformAccountKey } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'

const redisTest = { skip: !redisAvailable, timeout: 30_000 }

async function waitFor(probe, label) {
  const until = Date.now() + 6000
  while (Date.now() < until) { if (await probe()) return; await delay(15) }
  assert.fail(typeof label === 'function' ? label() : label)
}

function modelCall(name, args, id) {
  return { choices: [{ message: { content: '', tool_calls: [{ id: `member-call-${id}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } }] }
}

async function fixture(t, execute, options = {}) {
  const { reader, storage, prefix, isCurrent } = await createAgentRedisFixture(t, 'member-runtime')
  const account = { platform: 'fixture', namespace: 'tenant', id: 'robot' }
  const target = { account, kind: 'group', id: 'room' }
  const member = { user: { ...account, id: 'member' }, displayName: '小林', role: 'admin', profile: {
    nickname: '林', conversationName: '小林', title: '单人资料专用称号', level: '17', joinedAt: 1_700_000_000_000,
    lastSpokeAt: 1_700_000_100_000, mutedUntil: 1_700_000_200_000, gender: 'unknown', age: 31, region: '合成地区',
  } }
  const config = { version: 1, agents: [{ id: 'role', personaId: 'default' }, { id: 'other', personaId: 'default' }],
    connections: [{ id: 'connection', platform: account.platform, namespace: account.namespace, accountId: account.id }],
    bindings: [{ connectionId: 'connection', kind: target.kind, conversationId: target.id, agentId: 'role' }] }
  let directory = createAgentBindingDirectory(config, 'initial'), accept, completed = false, executionError
  const requests = [], reads = [], lists = [], sends = [], errors = []
  const now = Date.now(), source = { version: 1, conversation: target, sender: { ...account, id: 'requester' },
    messageId: 'trigger', occurredAt: now, text: '请通知小林集合', parts: [{ kind: 'text', text: '请通知小林集合' }], mentions: [account], directedToAccount: true }
  const readSnapshot = () => ({ target: structuredClone(target), observedAt: Date.now(), member: structuredClone(member) })
  const listSnapshot = () => ({ target: structuredClone(target), observedAt: Date.now(), complete: true, members: [structuredClone(member)] })
  const transport = async (action, guard) => {
    if (!guard.isCurrent()) return { state: 'failed', code: 'cancelled' }
    sends.push(structuredClone(action))
    return options.receipt ?? { state: 'sent', messageId: `confirmed-${sends.length}` }
  }
  const host = createAgentRuntime({
    storage, isExecutionCurrent: isCurrent, now: () => now, useTextGroup: () => true, groupTextTools: () => ['mcp_memberProbe'],
    adapters: [{ id: 'connection', account, botName: 'fixture', botUserId: account.id, isReady: () => Boolean(accept),
      async start(consume) { accept = consume }, stop() {},
      async readMessage(_target, id) { return id === source.messageId ? structuredClone(source) : undefined },
      async readConversationMember(selected, user, guard) {
        reads.push({ target: structuredClone(selected), user: structuredClone(user), guard })
        return options.read ? options.read(selected, user, guard, readSnapshot) : readSnapshot()
      },
      async listConversationMembers(selected, guard) {
        lists.push({ target: structuredClone(selected), guard })
        return options.list ? options.list(selected, guard, listSnapshot) : listSnapshot()
      },
      actions: { send: transport, sendBundle: transport },
    }],
    logger: { info() {}, warn() {}, error(...args) { errors.push(args.map(String).join(' ')) } },
    resolvePersona(address) { const binding = directory.resolve(address); return binding && { binding, persona: { name: 'fixture' }, systemContent: '' } },
    getSection: () => ({ enabled: true, reflection: { enabled: false }, rhythm: { enabled: false },
      wake: { batchWindowMs: 1000, proactiveProbability: 0, probability: 0 },
      turn: { minSendGapMs: 0, maxSendsPerTurn: 1 },
      toolPolicy: { mode: 'open' } }),
    getExecutionConfig: () => ({ providers: 'openai', useTools: true }),
    toolRegistry: { builtIn: [{ name: 'mcp_memberProbe', description: 'Synthetic member capability probe',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      async execute(_input, context) {
        try { await execute(context) } catch (error) { executionError = error; throw error } finally { completed = true }
        return { status: 'succeeded', content: '合成成员能力检查完成' }
      },
    }] },
    async YTapi(request) {
      requests.push(structuredClone(request))
      return completed ? { choices: [{ message: { content: '' } }] } : modelCall('mcp_memberProbe', {}, requests.length)
    },
  })
  t.after(async () => { options.release?.(); await host.stop() })
  await host.start()
  return { target, account, member, requests, reads, lists, sends,
    get executionError() { return executionError },
    async emit() { await accept({ kind: 'message', message: structuredClone(source) }) },
    async settled() { return completed && !await reader.lLen(prefix + `agent:inbox:group-text:${platformAccountKey(account)}`) },
    async wait() { await waitFor(this.settled, () => `member turn did not settle: ${errors.join('|')}`) },
    rebind() { directory = createAgentBindingDirectory({ ...config, bindings: [{ ...config.bindings[0], agentId: 'other' }] }, 'replacement') },
    recall: () => accept({ kind: 'recall', target, messageId: 'trigger' }),
  }
}

test('Core member capabilities bind the group/account, minimize list profiles and expire the scoped reader', redisTest, async t => {
  await t.test('user turn projects snapshots, revokes saved capabilities', async t => {
    let saved, run
    run = await fixture(t, async context => {
      saved = context
      assert.deepEqual(context.binding.target, run.target)
      assert.deepEqual(context.actor, { kind: 'user', user: { ...run.account, id: 'requester' } })
      assert.equal(context.request.messageId, 'trigger')
      const listed = await context.listMembers()
      assert.deepEqual(listed.target, run.target)
      assert.deepEqual(listed.members, [{ ...run.member, profile: { nickname: '林', conversationName: '小林' } }])
      const selected = await context.readMember('member')
      assert.deepEqual(selected.member, run.member)
    })
    await run.emit(); await run.wait()
    assert.equal(run.executionError, undefined)
    assert.equal(run.reads.length, 1)
    for (const read of run.reads) {
      assert.deepEqual(read.target, run.target)
      assert.deepEqual(read.user, { ...run.account, id: 'member' })
      assert.ok(read.guard.signal instanceof AbortSignal)
    }
    assert.deepEqual(run.lists[0].target, run.target)
    assert.ok(run.lists[0].guard.signal instanceof AbortSignal)
    assert.equal(run.sends.length, 0)
    assert.equal(saved.signal.aborted, true)
    await assert.rejects(saved.readMember('member'), /失效/u)
    await assert.rejects(saved.listMembers(), /失效/u)
    assert.equal(run.reads.length, 1); assert.equal(run.lists.length, 1); assert.equal(run.sends.length, 0)
  })
})

test('late member results after rebinding or source recall never reach a tool', redisTest, async t => {
  for (const mode of ['rebind', 'recall']) await t.test(mode, async t => {
    let release, guard, received = false, attemptedSend = false
    const held = new Promise(resolve => { release = resolve })
    const run = await fixture(t, async context => {
      const result = await context.readMember('member')
      received = Boolean(result)
      attemptedSend = true
    }, { release, async read(_target, _user, check, snapshot) {
      guard = check
      await held // Simulate a platform that does not cooperate with AbortSignal.
      const late = snapshot(); late.member.profile.title = '迟到成员资料不得进入模型'
      return late
    } })
    await run.emit(); await waitFor(() => guard, 'member read starts')
    if (mode === 'rebind') run.rebind()
    else await run.recall()
    await waitFor(() => guard.signal.aborted, 'member request is cancelled')
    assert.equal(guard.isCurrent(), false)
    release(); await run.wait()
    assert.match(run.executionError.message, /失效/u)
    assert.equal(received, false); assert.equal(attemptedSend, false)
    assert.equal(run.sends.length, 0)
    assert.doesNotMatch(JSON.stringify(run.requests), /迟到成员资料不得进入模型/u)
  })
})

test('Core rejects foreign, stale, incomplete and duplicate member snapshots before they reach a tool', redisTest, async t => {
  let listMutation = value => value, memberMutation = value => value, run
  run = await fixture(t, async context => {
    assert.ok(await context.listMembers()); assert.ok(await context.readMember('member'))
    const badLists = [
      ['other group', value => ({ ...value, target: { ...value.target, id: 'other-room' } })],
      ['other account', value => ({ ...value, target: { ...value.target, account: { ...value.target.account, id: 'other-robot' } } })],
      ['foreign namespace', value => ({ ...value, members: [{ ...value.members[0], user: { ...value.members[0].user, namespace: 'other-tenant' } }] })],
      ['stale observation', value => ({ ...value, observedAt: Date.now() - 6000 })],
      ['incomplete roster', value => ({ ...value, complete: false })],
      ['duplicate identity', value => ({ ...value, members: [value.members[0], structuredClone(value.members[0])] })],
    ]
    for (const [label, mutate] of badLists) {
      listMutation = mutate
      assert.equal(await context.listMembers(), undefined, label)
    }
    listMutation = value => value
    assert.ok(await context.listMembers())
    const badMembers = [
      ['other group', value => ({ ...value, target: { ...value.target, id: 'other-room' } })],
      ['foreign namespace', value => ({ ...value, member: { ...value.member, user: { ...value.member.user, namespace: 'other-tenant' } } })],
      ['other subject', value => ({ ...value, member: { ...value.member, user: { ...value.member.user, id: 'other-member' } } })],
      ['stale observation', value => ({ ...value, observedAt: Date.now() - 6000 })],
    ]
    for (const [label, mutate] of badMembers) {
      memberMutation = mutate
      assert.equal(await context.readMember('member'), undefined, label)
    }
    memberMutation = value => value
    assert.ok(await context.readMember('member'))
  }, { list: (_target, _guard, snapshot) => listMutation(snapshot()), read: (_target, _user, _guard, snapshot) => memberMutation(snapshot()) })
  await run.emit(); await run.wait()
  assert.equal(run.executionError, undefined)
  assert.equal(run.sends.length, 0)
})
