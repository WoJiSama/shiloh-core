import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentRuntime } from '../dist/backend/core/agentRuntime.js'
import { agentChatCommandCatalog, parseAgentChatCommand } from '../dist/backend/modules/runtime/domain/agentChatCommand.js'
import { createAgentBindingDirectory } from '../dist/backend/modules/runtime/domain/agentBindings.js'

test('operation and status aliases have a single catalog entry and preserve arguments', () => {
  for (const [name, id, argument] of [
    ['观测日志', 'operations', '失败'],
    ['希洛调试', 'operations', ''],
    ['hespera调试', 'operations', ''],
    ['观测日志状态', 'observe', ''],
    ['消息管道状态', 'observe', ''],
  ]) {
    assert.deepEqual(agentChatCommandCatalog.filter(command => command.aliases.includes(name)).map(command => command.id), [id])
    assert.deepEqual(parseAgentChatCommand('#' + name + ' ' + argument), { id, name, argument })
  }
})

async function commandFixture(t, handle) {
  const account = { platform: 'qq', namespace: 'global', id: '19000001' }
  const target = { account, kind: 'group', id: '31000001' }
  const operator = '17000001'
  const directory = createAgentBindingDirectory({
    version: 1, agents: [{ id: 'daily', personaId: 'default' }],
    connections: [{ id: 'main', platform: account.platform, namespace: account.namespace, accountId: account.id }],
    bindings: [{ connectionId: 'main', kind: target.kind, conversationId: target.id, agentId: 'daily' }],
  }, 'fixture')
  const sources = new Map()
  let consume, pendingReply, ready = false
  const host = createAgentRuntime({
    storage: {
      async get() { return null },
      async set() { return 'OK' },
      async keys() { return [] },
      async eval(script) {
        if (script.includes('LRANGE') || script.includes('ZRANGE')) return []
        if (script.includes('LLEN') || script.includes("redis.call('EXISTS', root .. ':operation:'")) return 0
        return null
      },
    },
    adapters: [{
      id: 'main', account, botUserId: account.id, isReady: () => ready,
      start(callback) { consume = callback; ready = true },
      stop() { ready = false },
      async readMessage(_target, id) { return sources.get(id) },
      actions: {
        async send(action) {
          pendingReply.resolve(action.parts.map(part => part.text).join(''))
          return { state: 'sent', messageId: 'reply' }
        },
      },
    }],
    chatCommands: { operators: [operator], blocked: [], handle },
    resolvePersona(address) {
      const binding = directory.resolve(address)
      return binding && { binding, persona: { name: '测试角色' }, systemContent: '测试命令' }
    },
    getSection: () => ({ enabled: false }),
    getExecutionConfig: () => ({}),
    async YTapi() { assert.fail('diagnostic commands must not call a model') },
    logger: { info() {}, warn() {}, error() {} },
  })
  t.after(() => host.stop())
  await host.start()
  return async (text, id = operator) => {
    pendingReply = Promise.withResolvers()
    const messageId = String(sources.size + 1)
    const message = { version: 1, conversation: target, messageId, sender: { ...account, id },
      text, parts: [{ kind: 'text', text }], occurredAt: Date.now(), mentions: [], directedToAccount: false }
    sources.set(messageId, message)
    await consume({ kind: 'message', message })
    return await pendingReply.promise
  }
}

test('Core serves status for both operation aliases when the host has no handler', { timeout: 5000 }, async t => {
  const send = await commandFixture(t)
  for (const name of ['观测日志', '希洛调试']) assert.match(await send('#' + name), /接收连接 main\n会话 31000001/)
})

test('Core dispatches operation commands with arguments for authorized operators', { timeout: 5000 }, async t => {
  const calls = []
  const send = await commandFixture(t, async (command, context) => {
    assert.equal(context.isOperator(), true)
    calls.push(command)
    return '已查询运行记录。'
  })
  assert.equal(await send('#观测日志 失败'), '已查询运行记录。')
  assert.equal(await send('#希洛调试'), '已查询运行记录。')
  assert.match(await send('#观测日志', '17000002'), /仅限配置中授权的负责人/)
  assert.deepEqual(calls.map(({ name, argument }) => [name, argument]), [['观测日志', '失败'], ['希洛调试', '']])
})
