import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import type { KernelToolContext, KernelTurnInput } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import { createCrossDeviceOrchestrator } from '../../packages/core/control-plane/devices/infrastructure/crossDeviceOrchestrator.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'replay-agent'
const ownerUserId = 'replay-owner'
const timestamp = 1_700_000_000_000
const reminder = { title: 'Check', delaySeconds: 60 }

const scope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } as const
const request: KernelTurnInput = {
  turnId: 'turn', platform: 'web', clientTurnId: 'same-id', text: 'Remind me', scope, senderId: ownerUserId,
  senderName: 'Owner', occurredAt: timestamp, directlyAddressed: true,
}

function fixture(t: TestContext, filename = ':memory:') {
  let clock = timestamp
  const now = () => clock
  const storage = createSqliteUnifiedStorage({ filename, now: timestamp })
  t.after(() => storage.close())
  const services = { agentId, ownerUserId, storage, now }
  const tool = createJarvisBuiltinTools(services).find(tool => tool.name === 'jarvis_reminder_create')!
  let calls = 0
  const kernel = createAgentKernel({
    storage, now, baseSystemPrompt: 'fixture', defaultModel: 'fixture', toolResolver: () => [tool],
    modelProvider: {
      async *streamCompletion({ messages }) {
        const last = messages.at(-1)
        if (last?.role === 'tool') {
          yield { type: 'text_delta', delta: (JSON.parse(last.content!) as { id: string }).id }
          return
        }
        yield { type: 'tool_call_delta', index: 0, id: `call-${++calls}`, name: tool.name, argumentsDelta: JSON.stringify(reminder) }
      },
    },
  })
  return { ...services, tool, kernel, calls: () => calls, advance() { clock += 5000 } }
}

test('Web replay returns the original reminder without another model turn or duplicate messages', async t => {
  const f = fixture(t)
  const chat = createStandaloneJarvisConsoleServices(f).find(service => service.operation === 'jarvis.chat.stream')!
  async function send(sessionId: string, clientTurnId?: string) {
    const response = await chat.handle!({
      method: 'POST', pathname: chat.path, params: {}, query: {},
      body: { sessionId, text: 'Remind me', ...(clientTurnId ? { clientTurnId } : {}) },
    }, {
      principal: { id: ownerUserId, username: 'Owner', via: 'token' },
      signal: new AbortController().signal, isCurrent: () => true, ensureCurrent() {},
    })
    assert.ok('kind' in response && response.kind === 'sse')
    for await (const frame of response.stream) {
      if (frame.event === 'turn_complete') {
        const { result } = frame.data as unknown as { result: { status: string; replyText: string } }
        assert.equal(result.status, 'completed')
        return result.replyText
      }
    }
    return assert.fail('missing turn result')
  }

  const first = await send('default', 'same-id')
  f.advance()
  assert.equal(await send('default', 'same-id'), first)
  assert.equal(f.calls(), 1)
  assert.equal((await f.storage.health()).workingMessages, 2)
  assert.equal((await f.storage.commitments.get(first))?.scheduleAt, timestamp + 60_000)
  assert.notEqual(await send('second', 'same-id'), first)
  assert.notEqual(await send('default', 'new-id'), first)
  assert.notEqual(await send('default'), await send('default'))
  assert.equal((await f.storage.commitments.list({ agentId })).length, 5)
})

test('device reminder replay is scoped to the device and conversation even for concurrent requests', async t => {
  const f = fixture(t)
  const delivered: string[] = []
  const gateway: ReturnType<typeof createDeviceNodeGateway> = { ...createDeviceNodeGateway({ now: f.now }),
    async sendToDevice(_deviceId, frame) { delivered.push(frame.type); return true },
    listConnectedDevices: () => ['desktop', 'phone'].map(deviceId => ({
      deviceId, ownerUserId, name: deviceId, platform: 'custom' as const, version: '1.0.0',
      connectedAt: timestamp, lastHeartbeatAt: timestamp, capabilities: [],
    })),
  }
  const devices = createCrossDeviceOrchestrator({ ...f, gateway })
  const send = async (deviceId: string, sessionId?: string) => (await devices.handleClientPrompt(deviceId, {
    prompt: 'Remind me', requestId: 'same-id', ...(sessionId ? { sessionId } : {}),
  })).reply
  const [first, concurrent] = await Promise.all([send('desktop', 'default'), send('desktop', 'default')])
  assert.equal(concurrent, first)
  f.advance()
  assert.equal(await send('desktop', 'default'), first)
  assert.equal(delivered.filter(type => type === 'client_reply').length, 3)
  for (const name of ['ui_notify', 'companion_bubble', 'client_stream_delta']) {
    assert.equal(delivered.filter(type => type === name).length, 1, name)
  }
  assert.notEqual(await send('phone', 'default'), first)
  assert.notEqual(await send('desktop', 'second'), first)
  assert.equal(await send('desktop'), await send('desktop'))
  assert.equal(f.calls(), 4)
  assert.equal((await f.storage.health()).workingMessages, 8)
  assert.equal((await f.storage.commitments.list({ agentId })).length, 4)
})

test('replay survives SQLite reopen and rechecks attachments, message visibility and current authority', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-replay-'))
  const filename = join(dir, 'unified.sqlite')
  const original = fixture(t, filename)
  const input = { ...request, attachments: [{ kind: 'image', base64: 'YQ==' }] as const }
  const first = await original.kernel.runTurn(input)
  assert.equal(first.status, 'completed')
  await original.storage.close()
  const restarted = fixture(t, filename)
  t.after(async () => {
    await restarted.storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const retry = { ...input, turnId: 'second-turn' }
  assert.equal((await restarted.kernel.runTurn(retry)).replyText, first.replyText)
  assert.equal((await restarted.kernel.runTurn({ ...retry, text: 'Changed' })).status, 'failed')
  assert.equal((await restarted.kernel.runTurn({ ...retry, attachments: [{ kind: 'image', base64: 'Yg==' }] })).status, 'failed')
  assert.equal((await restarted.kernel.runTurn({ ...retry, isCurrent: () => false })).status, 'aborted')
  assert.equal((await restarted.kernel.runTurn({ ...retry, async ensureCurrent() { throw new Error('expired') } })).status, 'aborted')
  assert.equal((await restarted.storage.health()).workingMessages, 2)
  await restarted.storage.working.purgeSubject(agentId, ownerUserId, scope)
  const blocked = await restarted.kernel.runTurn(retry)
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.replyText, '')
  assert.equal(restarted.calls(), 0)
})

test('a second runtime cannot execute an in-flight request or a pre-upgrade request of uncertain outcome', async t => {
  const f = fixture(t)
  const second = createAgentKernel({ storage: f.storage, now: f.now, baseSystemPrompt: '', defaultModel: 'unused',
    modelProvider: { streamCompletion() { return assert.fail('unexpected model retry') } } })
  const stream = f.kernel.streamTurn(request)
  await stream.next()
  const duplicate = await second.runTurn(request)
  assert.equal(duplicate.status, 'failed')
  assert.match(duplicate.errorMessage ?? '', /处理中|仍在处理/u)
  await stream.return(duplicate)
  await f.storage.working.appendMessage({ scope, senderId: ownerUserId, senderName: 'Owner', role: 'user', text: 'Earlier',
    attachmentsJson: JSON.stringify({ clientTurnId: 'legacy' }), createdAt: timestamp })
  const old = await second.runTurn({ ...request, clientTurnId: 'legacy' })
  assert.match(old.errorMessage ?? '', /未确认/u)
  assert.equal((await f.storage.health()).workingMessages, 1)
})

test('a known failure before dispatch can retry once without duplicating the user message', async t => {
  const f = fixture(t)
  let requests = 0
  const kernel = createAgentKernel({ storage: f.storage, now: f.now, baseSystemPrompt: '', defaultModel: 'fixture',
    modelProvider: { async *streamCompletion() {
      if (!requests++) throw new Error('model unavailable')
      yield { type: 'text_delta', delta: 'Ready' }
    } } })
  assert.equal((await kernel.runTurn(request)).status, 'failed')
  assert.equal((await kernel.runTurn(request)).replyText, 'Ready')
  assert.equal((await kernel.runTurn(request)).replyText, 'Ready')
  assert.equal(requests, 2)
  assert.deepEqual((await f.storage.working.listRecentMessages(scope)).map(row => row.role), ['user', 'assistant'])
})

test('a failed turn after a possibly dispatched write cannot start another model or tool execution', async t => {
  const f = fixture(t)
  let writes = 0, modelCalls = 0
  const kernel = createAgentKernel({ storage: f.storage, now: f.now, baseSystemPrompt: '', defaultModel: 'fixture',
    toolResolver: () => [{ name: 'save', description: 'Sample write', riskTier: 'L1_SAFE_WRITE', parameters: {},
      async execute() { writes++; throw new Error('write receipt lost') } }],
    modelProvider: { async *streamCompletion() {
      if (++modelCalls > 1) throw new Error('interrupted')
      yield { type: 'tool_call_delta', index: 0, id: 'save', name: 'save', argumentsDelta: '{}' }
    } } })
  assert.equal((await kernel.runTurn(request)).status, 'failed')
  const replay = await kernel.runTurn(request)
  assert.equal(replay.status, 'failed')
  assert.match(replay.errorMessage ?? '', /未确认/u)
  assert.equal(modelCalls, 2)
  assert.equal(writes, 1)
  assert.equal((await f.storage.health()).workingMessages, 1)
})

test('replay returns the existing approval and never recreates one that has been resolved', async t => {
  const f = fixture(t)
  const kernel = createAgentKernel({ storage: f.storage, now: f.now, baseSystemPrompt: '', defaultModel: 'fixture',
    toolResolver: () => [{ name: 'review', description: 'Needs approval', riskTier: 'L2_CONFIRM_REQUIRED', parameters: {},
      async execute() { return assert.fail('approval required') } }],
    modelProvider: { async *streamCompletion({ tools }) {
      if (tools?.length) yield { type: 'tool_call_delta', index: 0, id: 'check', name: 'review', argumentsDelta: '{}' }
      else yield { type: 'text_delta', delta: 'Please review.' }
    } } })
  const first = await kernel.runTurn(request)
  assert.equal(first.status, 'awaiting_approval')
  const replay = await kernel.runTurn({ ...request, turnId: 'duplicate' })
  assert.deepEqual(replay.pendingApprovals, first.pendingApprovals)
  await f.storage.commitments.reject(first.pendingApprovals[0]!.commitmentId, 'not needed', f.now())
  assert.equal((await kernel.runTurn({ ...request, turnId: 'after-rejection' })).status, 'failed')
  assert.equal((await f.storage.commitments.list({ agentId })).length, 1)
})

test('reminder replay keys preserve QQ compatibility and distinguish senders and reminder arguments', async t => {
  const f = fixture(t)
  const base: KernelToolContext = {
    turnId: 'qq:legacy', platform: 'qq', trustDomain: 'owner', senderId: ownerUserId, senderName: 'Owner',
    scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' },
    taskFirst: true, isCurrent: () => true, async ensureCurrent() {},
  }
  const create = async (input: Record<string, unknown>, context: KernelToolContext) => {
    const receipt = await f.tool.execute(input, context)
    assert.equal(receipt.status, 'succeeded')
    return (JSON.parse(receipt.content) as { id: string }).id
  }
  const qq = await f.storage.commitments.get(await create(reminder, base))
  assert.equal(qq?.idempotencyKey, 'qq-reminder:2149cdc31f02c6b71350d5c231194d5b6d6a048d76fa57327e8cd5341d5d0a9e')
  const web = { ...base, platform: 'web', clientTurnId: 'same-id' }
  const first = await create(reminder, web)
  assert.notEqual(await create(reminder, { ...web, senderId: 'another' }), first)
  const task = { title: 'Check', cronExpr: '*/15 * * * *' }
  const recurring = await create(task, web)
  f.advance()
  assert.equal(await create(task, web), recurring)
  const ids = new Set([first, recurring])
  for (const change of [{ note: 'Review' }, { title: 'Report' }, { delaySeconds: 30 }, { scheduleAtIso: '2026-01-02T20:03:04Z' }]) {
    ids.add(await create({ ...reminder, ...change }, web))
  }
  assert.equal(ids.size, 6)
})
