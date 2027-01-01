import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { AgentTool } from '../../packages/plugin-sdk/contracts/agentTool.js'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { createQqExtensionRegistryFromLegacyTools } from '../../apps/server/core/index.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createServerOpsNode } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'

function createOwnerAuth(): AgentConsoleAuthPort {
  const principal: AgentConsolePrincipal = { id: 'owner-qq', username: 'owner', via: 'token' }
  return {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === 'phase7-token' ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent() { return true },
  }
}

function sseResponse(payloads: readonly Record<string, unknown>[]): Response {
  const body = payloads.map(p => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('Phase 7 E2E: QQ Owner shares Web memory & approves L2 device actions; QQ Group isolates domain & uses opt-in extensions', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shiloh-p7-e2e-'))
  const dataDir = path.join(dir, 'data')
  const frontendDir = path.join(dir, 'fe')
  mkdirSync(frontendDir, { recursive: true })
  writeFileSync(path.join(frontendDir, 'index.html'), '<!doctype html><title>Hespera</title>')

  let restartExecuted = 0
  let diceCalled = 0
  const seenRequests: Array<{ messages: Array<{ role: string; content: string }>; tools?: Array<{ function: { name: string } }> }> = []

  const legacyTools: AgentTool[] = [
    {
      name: 'diceRollTool',
      description: 'Roll a standard tabletop dice expression.',
      parameters: { type: 'object', properties: { expr: { type: 'string' } }, required: ['expr'], additionalProperties: false },
      async execute(input) {
        diceCalled++
        return { status: 'succeeded', content: `掷骰结果(${String(input.expr)}): 18` }
      },
    },
  ]
  const extensionRegistry = createQqExtensionRegistryFromLegacyTools({
    tools: legacyTools,
    buildLegacyContext: ctx => ({
      binding: {
        source: 'configured',
        id: 'ext-test',
        revision: 'rev-1',
        agentId: 'shiloh',
        personaId: 'default',
        connectionId: 'qq-main',
        target: { account: { platform: 'qq', namespace: 'global', id: '10000' }, kind: 'group', id: ctx.scope.scopeId },
      },
      actor: { kind: 'user', user: { platform: 'qq', namespace: 'global', id: ctx.senderId } },
      signal: ctx.signal ?? new AbortController().signal,
      isCurrent: ctx.isCurrent,
      ensureCurrent: ctx.ensureCurrent,
    }),
  })

  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    agentId: 'shiloh',
    ownerUserId: 'owner-qq',
    extensionRegistry,
    resolveChatBackend: () => ({ apiUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-key', model: 'mock-model' }),
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>
        tools?: Array<{ function: { name: string } }>
      }
      seenRequests.push(body)
      const lastUser = [...body.messages].reverse().find(m => m.role === 'user')?.content ?? ''
      const hasToolResult = body.messages.some(m => m.role === 'tool')
      if (lastUser.includes('重启服务') && !hasToolResult) {
        const expectedRestartTool = buildDeviceKernelToolName('ops-p7', 'service_restart')
        const restartTool = body.tools?.find(t => t.function.name === expectedRestartTool)?.function.name
        assert.ok(restartTool, 'Owner QQ turn must see connected device service_restart tool')
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_restart', type: 'function', function: { name: restartTool, arguments: '{"unit":"shiloh-agent.service"}' } }] }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ])
      }
      if (lastUser.includes('掷骰') && !hasToolResult) {
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_dice', type: 'function', function: { name: 'diceRollTool', arguments: '{"expr":"1d20"}' } }] }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ])
      }
      if (hasToolResult) {
        const toolContent = [...body.messages].reverse().find(m => m.role === 'tool')?.content ?? ''
        return sseResponse([
          { choices: [{ delta: { content: `完成：${toolContent}` }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ])
      }
      return sseResponse([
        { choices: [{ delta: { content: `已收到：${lastUser}` }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ])
    }) as typeof fetch,
  })
  runtime.start()

  const host = createStandaloneAgentConsole({
    frontendDir,
    host: '127.0.0.1',
    port: 0,
    authority: { signal: new AbortController().signal, isCurrent: () => true },
    bindings: { list: () => [], resolve: () => undefined },
    auth: createOwnerAuth(),
    services: runtime.services,
    allowsResponse: () => true,
  })
  const detachWs = runtime.wsDeviceServer.attachToHttpServer(host.server)
  const address = await host.listen()
  const baseUrl = `http://127.0.0.1:${address.port}`
  const wsUrl = `ws://127.0.0.1:${address.port}/ws/devices`

  const api = async (route: string, body?: unknown, method?: string) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        'x-console-token': 'phase7-token',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, json: await res.json() }
  }

  let opsNode: ReturnType<typeof createServerOpsNode> | undefined
  try {
    // 1. Verify /api/jarvis/extensions exposes mounted QQ extension packs
    const extRes = await api('/api/jarvis/extensions')
    assert.equal(extRes.status, 200)
    assert.equal(extRes.json.available, true)
    assert.ok(extRes.json.extensions.some((e: { id: string }) => e.id === 'qq-dice'))

    // 2. Pair and connect a live ServerOpsNode over WS
    const pair = await api('/api/jarvis/devices/pair', {
      deviceId: 'ops-p7', name: 'Ops P7', platform: 'linux_server', ttlMs: 60_000,
    })
    opsNode = createServerOpsNode({
      deviceId: 'ops-p7',
      name: 'Ops P7',
      platform: 'linux_server',
      agentId: 'shiloh',
      version: '1.0.0',
      token: pair.json.pairingCode,
      allowlist: { allowedUnits: ['shiloh-agent.service'] },
      runCommand: async (cmd, args) => {
        if (cmd === 'systemctl' && args[0] === 'restart') {
          restartExecuted++
          return { stdout: 'restarted ok', stderr: '' }
        }
        return { stdout: '', stderr: '' }
      },
      connectTransport: handlers => createWsDeviceClientTransport({ url: wsUrl, ...handlers }),
    })
    assert.equal(await opsNode.connect(), true)

    // 3. Owner stores secret preference in Web working memory -> QQ Owner private turn sees it & requests L2 restart -> approves in QQ!
    await runtime.storage.working.appendMessage({
      scope: { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'owner', scopeId: 'web:default' },
      senderId: 'owner-qq',
      senderName: 'Owner',
      role: 'user',
      text: 'Web 端提醒：我的密码箱代号是 ALPHA-99',
      createdAt: 1000,
    })

    const ownerReplies: string[] = []
    const ownerTurn = await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'private',
      conversationId: 'owner-qq',
      senderId: 'owner-qq',
      senderName: 'Owner',
      text: '帮我重启服务 shiloh-agent.service',
      occurredAt: 2000,
      sendReply: async t => { ownerReplies.push(t); return { state: 'sent', messageId: 'owner-reply' } },
    })
    assert.equal(ownerTurn.handled, true)
    assert.equal(ownerTurn.replied, true)
    assert.equal(restartExecuted, 0, 'L2 restart must NOT run before Owner approval')
    assert.ok(seenRequests[0]?.messages.some(m => m.content.includes('ALPHA-99')), 'QQ Owner turn must share Web working memory')
    const approvalMsg = ownerReplies[0] ?? ''
    assert.match(approvalMsg, /待确认操作/u)

    // Owner approves directly in QQ private chat!
    const approveReplies: string[] = []
    const approveOutcome = await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'private',
      conversationId: 'owner-qq',
      senderId: 'owner-qq',
      senderName: 'Owner',
      text: '批准',
      occurredAt: 3000,
      sendReply: async t => { approveReplies.push(t); return { state: 'sent', messageId: 'approve-reply' } },
    })
    assert.equal(approveOutcome.handled, true)
    assert.equal(approveOutcome.approvalAction, 'approve')
    assert.equal(restartExecuted, 1, 'L2 restart must execute exactly once after QQ Owner approval')
    assert.match(approveReplies[0] ?? '', /已批准并执行/u)

    // 4. QQ Group casual chatter (addressed_only) -> handled silently, NO model call!
    const beforeGroupCalls = seenRequests.length
    const groupReplies: string[] = []
    const ambient = await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'group',
      conversationId: 'group-888',
      senderId: 'stranger-1',
      senderName: '路人甲',
      text: '今天天气真不错啊',
      mentionedBot: false,
      occurredAt: 4000,
      sendReply: async t => { groupReplies.push(t); return { state: 'sent', messageId: 'unexpected-group-reply' } },
    })
    assert.equal(ambient.handled, true)
    assert.equal(ambient.replied, false)
    assert.equal(seenRequests.length, beforeGroupCalls, 'Ambient group chatter must NOT invoke main LLM')
    assert.equal(groupReplies.length, 0)

    // 5. QQ Group addressed turn -> uses public qq-dice extension, ZERO owner memory leak, ZERO device tools!
    const groupAddressed = await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'group',
      conversationId: 'group-888',
      senderId: 'stranger-1',
      senderName: '路人甲',
      text: 'Hespera 帮我掷骰 1d20',
      mentionedBot: true,
      occurredAt: 5000,
      sendReply: async t => { groupReplies.push(t); return { state: 'sent', messageId: 'group-reply' } },
    })
    assert.equal(groupAddressed.handled, true)
    assert.equal(groupAddressed.replied, true)
    assert.equal(groupAddressed.trustDomain, 'public')
    assert.equal(diceCalled, 1)
    assert.match(groupReplies[0] ?? '', /18/u)

    const groupReq = seenRequests[beforeGroupCalls]!
    assert.ok(!groupReq.messages.some(m => m.content.includes('ALPHA-99')), 'Owner secret MUST NEVER leak into QQ group prompt')
    assert.ok(!(groupReq.tools ?? []).some(t => t.function.name.includes('device__') || t.function.name.includes('jarvis_device_')),
      'Device tools MUST NEVER be exposed in QQ group turns')
  } finally {
    opsNode?.disconnect('test_done')
    detachWs()
    await host.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
