import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises'
import { createStandaloneJarvisRuntime, type StandaloneJarvisRuntimeOptions } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { formatQqOwnerAlerts } from '../../apps/server/bootstrap/standaloneQqAlerts.js'
import type { AgentBindingSnapshot } from '../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import type { AgentDiagnosticEvent } from '../../packages/plugin-sdk/contracts/agentDiagnostics.js'
import type { KernelModelRequest, KernelToolContext, KernelToolDefinition, KernelToolExecutionTelemetry, KernelTurnFailure, KernelTurnInput } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { JarvisMcpServerSetting } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createCapabilityExtensionRegistry } from '../../packages/plugin-sdk/modules/extensions/infrastructure/capabilityExtensionRegistry.js'
import { mountCoreCapabilityExtensionsFromLegacyTools } from '../../packages/core/control-plane/extensions/infrastructure/coreCapabilityCatalog.js'
import { createQqExtensionRegistryFromLegacyTools } from '../../apps/server/modules/extensions/infrastructure/qqExtensionBridge.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { defaultToolCategory } from '../../apps/server/modules/runtime/domain/invocationStats.js'
import { createAgentDiagnostics } from '../../plugins/channel-qq/modules/runtime/infrastructure/agentDiagnostics.js'
import { createAgentFailureAlerts, type AlertBatch } from '../../apps/server/modules/runtime/infrastructure/agentFailureAlerts.js'
import { createAgentInvocationStats } from '../../apps/server/modules/runtime/infrastructure/agentInvocationStats.js'
import { openAgentOperationJournal, parseAgentDiagnosticEvent } from '../../plugins/channel-qq/modules/runtime/infrastructure/agentOperationJournal.js'
import { DEFAULT_JARVIS_SETTINGS } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import type { AgentMcpTools, AgentMcpToolsOptions } from '../../packages/core/control-plane/tools/infrastructure/agentMcpTools.js'

const agentId = 'shiloh'
const ownerUserId = '10001'
const timestamp = Date.parse('2026-12-07T00:00:00Z')
const endpoint = 'https://provider.example.test/v1/chat/completions'
const secret = 'fixture-provider-credential'
const argumentText = 'private tool argument'
const errorText = 'private exception detail'
const promptText = 'Please inspect this private request'
const logger = { info() {}, warn() {}, error() {} }
const ownerScope = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const groupScope = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: '20001' } satisfies UnifiedScopeKey
const account = { platform: 'qq', namespace: 'global', id: '30001' }
const ownerBinding: AgentBindingSnapshot = {
  source: 'configured', id: 'qq-owner-binding', revision: '1', connectionId: 'primary-qq', agentId, personaId: 'default',
  target: { account, kind: 'private', id: ownerUserId },
}
const groupBinding: AgentBindingSnapshot = {
  ...ownerBinding, id: 'qq-group-binding', agentId: 'group-agent', target: { account, kind: 'group', id: groupScope.scopeId },
}

function turn(turnId: string, input: Partial<KernelTurnInput> = {}): KernelTurnInput {
  return { turnId, platform: 'qq', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner', text: promptText,
    directlyAddressed: true, occurredAt: Date.now(), accountId: account.id, connectionId: ownerBinding.connectionId, ...input }
}

type ToolCall = string | { name: string; args: string }

function modelReply(...tools: ToolCall[]): Response {
  return Response.json({
    choices: [{
      message: tools.length ? { tool_calls: tools.map((tool, index) => ({
        id: `call-${index}`, type: 'function',
        function: typeof tool === 'string' ? { name: tool, arguments: '{}' } : { name: tool.name, arguments: tool.args },
      })) } : { content: 'Finished the check.' },
      finish_reason: tools.length ? 'tool_calls' : 'stop',
    }],
  })
}

function modelWithTools(tools: () => readonly ToolCall[]): typeof fetch {
  return async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as KernelModelRequest
    return messages.some(({ role }) => role === 'tool') ? modelReply() : modelReply(...tools())
  }
}

function legacyTool(name: string, execute: AgentTool['execute']): AgentTool {
  return { name, description: name, parameters: { type: 'object', properties: {}, required: [] }, execute }
}

function legacyContext(context: KernelToolContext): AgentToolContext {
  return {
    binding: context.scope.scopeKind === 'group' ? groupBinding : ownerBinding,
    actor: { kind: 'user', user: { ...account, id: context.senderId } },
    signal: context.signal ?? new AbortController().signal, isCurrent: context.isCurrent, ensureCurrent: context.ensureCurrent,
  }
}

function kernelTool(name: string, riskTier: KernelToolDefinition['riskTier'], execute: KernelToolDefinition['execute']): KernelToolDefinition {
  return { name, riskTier, description: name, parameters: { type: 'object' }, readOnly: riskTier === 'L0_READ', timeoutMs: 20, execute }
}

function mcpHandle(name: string, tools: readonly AgentTool[], reload: AgentMcpTools['reload'] = async () => {}): AgentMcpTools {
  return {
    registry: { custom: tools }, status: () => [{ name, state: 'ready', tools: tools.map(({ name: tool }) => tool) }],
    getDeferredDefinitions: () => [], reload, async close() {},
  }
}

async function alertFixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'shiloh-v2-alerts-'))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timestamp })
  const events: AgentDiagnosticEvent[] = []
  const deliveries: { batch: AlertBatch; text: string }[] = []
  const alerts = createAgentFailureAlerts({ channel: 'qq', logger,
    async deliver(batch) {
      deliveries.push({ batch, text: formatQqOwnerAlerts(batch) })
      return { state: 'confirmed' }
    },
  })
  // The durable writer requires POSIX modes and directory fsync.
  const journal = process.platform === 'win32' ? undefined : await openAgentOperationJournal({ dataDir })
  const writes: { keys: string[]; arguments: string[] }[] = []
  const invocations = createAgentInvocationStats({ async eval(_script, request) { writes.push(request); return 1 } })
  const diagnostics = createAgentDiagnostics({ logger, onFailure: alerts.report, sink: {
    async append(event, observe) {
      events.push(event)
      await invocations.record(event)
      return journal?.append(event, observe) ?? true
    },
  } })
  let runtime: ReturnType<typeof createStandaloneJarvisRuntime> | undefined
  t.after(async () => {
    await runtime?.close()
    await diagnostics.flush()
    await alerts.close()
    await journal?.close()
    for (const event of events) parseAgentDiagnosticEvent(event)
    const exported = JSON.stringify({ events, deliveries, writes })
    for (const value of [secret, argumentText, errorText, promptText, endpoint]) assert.ok(!exported.includes(value), value)
    await rm(dataDir, { recursive: true, force: true })
  })

  return {
    diagnostics, events, deliveries, writes, dataDir,
    async advance(ms = 1) {
      await diagnostics.flush()
      t.mock.timers.tick(ms)
      await settle()
    },
    runtime(options: Partial<StandaloneJarvisRuntimeOptions>) {
      runtime = createStandaloneJarvisRuntime({ dataDir, agentId, ownerUserId, diagnostics,
        resolveChatBackend: () => ({ apiUrl: endpoint, apiKey: secret, model: 'fixture' }),
        fetch: async () => assert.fail('Unexpected request'),
        resolveDiagnosticScope(platform, scope, source) {
          if (platform !== 'qq' || source?.accountId !== account.id || source.connectionId !== ownerBinding.connectionId) return
          return { kind: 'conversation', binding: scope.scopeKind === 'group' ? groupBinding : ownerBinding }
        },
        ...options,
      })
      return runtime
    },
  }
}

test('all five tool families record on the same QQ turn, journal actual invocations, and alert the owner', async t => {
  const fixture = await alertFixture(t)
  const music = legacyTool('searchMusicTool', async () => ({ status: 'failed', content: argumentText }))
  const parser = legacyTool('webParserTool', async () => { throw new Error(errorText) })
  const registry = createQqExtensionRegistryFromLegacyTools({ tools: [music], buildLegacyContext: legacyContext })
  assert.deepEqual(mountCoreCapabilityExtensionsFromLegacyTools({ registry, tools: [parser], buildLegacyContext: legacyContext }),
    ['core-web-reading'])
  const deviceId = `pc-${'x'.repeat(58)}`
  const deviceNames = ['inspect_storage_a', 'inspect_storage_b', secret]
  const deviceTools = deviceNames.map(name => buildDeviceKernelToolName(deviceId, name))
  assert.ok(deviceTools.every(name => name.length > 80))
  const runtime = fixture.runtime({
    extensionRegistry: registry,
    hostMcp: mcpHandle('inventory', [legacyTool('inspect', async () => ({ status: 'failed', content: errorText }))]),
    webSearch: async () => { throw new Error(errorText) },
    fetch: modelWithTools(() => [
      { name: 'jarvis_web_search', args: JSON.stringify({ query: argumentText }) }, 'jarvis_memory_search',
      music.name, parser.name, 'mcp_inventory_inspect', ...deviceTools, 'jarvis_current_time',
    ]),
  })
  const gateway = runtime.deviceGateway
  const ticket = gateway.issuePairingTicket({ deviceId, name: 'Desktop', platform: 'windows_pc', ownerUserId })
  const device = await gateway.authenticateConnection({
    type: 'auth_hello', deviceId, token: ticket.token, version: '1.0.0',
    capabilities: deviceNames.map(name => ({ name, description: 'Inspect a resource', parameters: { type: 'object' },
      declaredRiskTier: 'L0_READ', readOnly: true })),
  }, {
    send(frame) {
      if (frame.type === 'invoke_tool') {
        gateway.handleDeviceFrame(deviceId, { type: 'tool_result', requestId: frame.requestId, status: 'failed', content: errorText })
      }
    },
    close() {},
  })
  assert.ok(device.ok)
  const result = await runtime.kernel.runTurn(turn('families'))
  assert.equal(result.status, 'completed')
  assert.equal(result.toolCallsExecuted, 9)
  await fixture.advance()

  const { events, deliveries, writes } = fixture
  assert.equal(events.length, 9)
  assert.equal(new Set(events.map(row => row.traceId)).size, 1)
  assert.ok(events.every(row => row.stage === 'tool' && row.scope.kind === 'conversation' &&
    row.scope.binding.id === ownerBinding.id && row.durationMs === 0))
  assert.deepEqual(events.slice(0, 5).map(row => [row.operation, row.code]), [
    ['jarvis_web_search', 'tool_returned_failed'], ['jarvis_memory_search', 'tool_threw'],
    ['searchMusicTool', 'tool_returned_failed'], ['webParserTool', 'tool_threw'], ['mcp_inventory_inspect', 'tool_returned_failed'],
  ])
  assert.equal(events[1]?.errorKind, 'TypeError')
  assert.equal(events[3]?.errorKind, 'Error')
  assert.equal(events[7]?.operation, 'redacted')
  assert.equal(events[8]?.code, 'completed')
  const deviceOperations = events.slice(5, 7).map(row => row.operation)
  assert.equal(new Set(deviceOperations).size, 2)
  assert.ok(deviceOperations.every(operation => /^device__[A-Za-z0-9_.-]{72}$/u.test(operation)))
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0]!.batch.alerts.length, 8)
  const { text } = deliveries[0]!
  assert.match(text, /^【助手运行告警】/u)
  assert.match(text, /公开联网搜索失败/u)
  assert.match(text, /调用 MCP 工具失败/u)
  assert.match(text, /调用设备工具失败/u)
  for (const operation of deviceOperations) assert.ok(text.includes(`操作标识 ${operation}`))

  assert.equal(writes.length, 8)
  assert.ok(writes.every(write => write.keys.length === 6))
  assert.ok(writes.some(write => write.arguments[0] === 'tool:mcp_inventory_inspect'))
  assert.deepEqual(['jarvis_web_search', 'shiloh_discover_tools', 'mcp_inventory_inspect', deviceOperations[0]!].map(defaultToolCategory),
    ['内置工具', '内置工具', 'MCP 工具', '设备工具'])
  if (process.platform !== 'win32') {
    const operationsDir = join(fixture.dataDir, 'operations')
    const files = (await readdir(operationsDir)).filter(file => file.endsWith('.ndjson'))
    assert.equal(files.length, 1)
    const ndjson = (await readFile(join(operationsDir, files[0]!), 'utf8')).trim().split('\n')
    assert.deepEqual(ndjson.map(line => parseAgentDiagnosticEvent(JSON.parse(line))), events)
  }
})

test('settings MCP open, probe, disconnect and sync failures are readable and do not count as tool invocations', async t => {
  const fixture = await alertFixture(t)
  const server = { name: 'catalog', transport: 'http', enabled: true, baseUrl: 'https://mcp.example.test',
    trustDomain: 'owner', defaultRiskTier: 'L0_READ' } satisfies JarvisMcpServerSetting
  let onConnectionFailure: AgentMcpToolsOptions['onConnectionFailure']
  let retrying = false
  const runtime = fixture.runtime({
    env: {
      SHILOH_JOB_AGENTS: JSON.stringify([{ agentId: 'indexer', profileId: 'local', specialization: 'Index', operations: ['session.index'] }]),
      get MCP_UNAVAILABLE_TOKEN(): string { throw new Error(errorText) },
    },
    async openMcpTools(options) {
      const [name] = Object.keys(options?.servers ?? {})
      assert.ok(name)
      if (name === 'broken') {
        options?.onConnectionFailure?.(name, 'mcp_connection_failed')
        throw new Error(`Open failed: ${secret}`)
      }
      onConnectionFailure = options?.onConnectionFailure
      return {
        ...mcpHandle(name, [], async () => { if (!retrying) throw new TypeError(`Probe failed: ${secret}`) }),
        status: () => [{ name, state: retrying ? 'retrying' : 'ready', tools: [] }],
      }
    },
  })
  const service = runtime.services.find(({ operation }) => operation === 'jarvis.settings.write')!
  async function saveSettings(version: number, mcpServers: readonly JarvisMcpServerSetting[]) {
    const response = await service.handle!({
      method: service.method, pathname: service.path, params: {}, query: {},
      body: { expectedVersion: version, settings: { ...DEFAULT_JARVIS_SETTINGS, mcpServers } } as unknown as AgentConsoleJson,
    }, { principal: { id: ownerUserId, username: 'owner', via: 'token' },
      signal: new AbortController().signal, isCurrent: () => true, ensureCurrent() {} })
    assert.equal(response.kind, 'json')
  }

  await saveSettings(0, [{ ...server, name: 'broken' }, server])
  assert.equal(runtime.mcpBridge.listServers().find(({ name }) => name === 'broken')?.state, 'unavailable')
  assert.equal((await runtime.mcpBridge.probeServer('catalog'))?.errorMessage, 'Could not reload MCP server tools')
  retrying = true
  assert.equal((await runtime.mcpBridge.probeServer('catalog'))?.state, 'retrying')
  assert.ok(onConnectionFailure)
  onConnectionFailure('catalog', 'mcp_connection_lost')
  await saveSettings(1, [{ ...server, authTokenEnv: 'MCP_UNAVAILABLE_TOKEN' }])
  await fixture.advance()
  assert.deepEqual(fixture.events.map(row => [row.operation, row.code, row.errorKind]), [
    ['mcp.broken', 'mcp_settings_open_failed', 'Error'],
    ['mcp.catalog', 'mcp_settings_probe_failed', 'TypeError'],
    ['mcp.catalog', 'mcp_settings_probe_failed', undefined],
    ['mcp.catalog', 'mcp_connection_lost', undefined],
    ['mcp_settings_sync', 'mcp_settings_sync_failed', 'Error'],
  ])
  assert.equal(fixture.writes.length, 0)
  assert.equal(fixture.deliveries.length, 1)
  const { text } = fixture.deliveries[0]!
  assert.match(text, /连接控制台配置的 MCP 服务失败/u)
  assert.match(text, /探测控制台配置的 MCP 服务状态失败/u)
  assert.match(text, /MCP 工具服务连接已断开/u)
  assert.match(text, /同步控制台 MCP 服务失败/u)
})

test('a read-only timeout alerts immediately, a write timeout waits, and caller cancellation never alerts', async t => {
  const fixture = await alertFixture(t)
  let notifyStarted: () => void = () => {}
  const waitForDeadline: KernelToolDefinition['execute'] = async (_input, context) => {
    assert.ok(context.signal)
    notifyStarted()
    return new Promise(() => {})
  }
  const abort = new AbortController()
  const tools = [
    kernelTool('read_check', 'L0_READ', waitForDeadline),
    kernelTool('write_check', 'L1_SAFE_WRITE', waitForDeadline),
    kernelTool('cancelled_check', 'L0_READ', async () => {
      abort.abort(new Error(errorText))
      return { status: 'failed', content: errorText }
    }),
  ]
  let selected = 'write_check'
  const runtime = fixture.runtime({ fetch: modelWithTools(() => [selected]),
    extensionRegistry: createCapabilityExtensionRegistry([{
      manifest: { id: 'fixture-checks', name: 'Fixture checks', version: '1.0.0',
        category: 'productivity', description: 'Read and write checks', defaultRiskTier: 'L0_READ', enabledByDefault: true },
      tools,
    }]),
  })

  async function timeout(name: string) {
    selected = name
    const started = new Promise<void>(resolve => { notifyStarted = resolve })
    const result = runtime.kernel.runTurn(turn(name))
    await started
    await fixture.advance(20)
    assert.equal((await result).status, 'completed')
    await fixture.advance()
  }
  await timeout('write_check')
  assert.equal(fixture.deliveries.length, 0)
  selected = 'cancelled_check'
  assert.equal((await runtime.kernel.runTurn(turn(selected, { signal: abort.signal }))).status, 'aborted')
  await fixture.advance()
  assert.equal(fixture.deliveries.length, 0)

  await timeout('read_check')
  assert.deepEqual(fixture.events.map(row => [row.operation, row.code, row.outcome, row.durationMs, row.details?.result]), [
    ['write_check', 'tool_timeout', 'unknown', 20, 'confirmation_pending'],
    ['cancelled_check', 'tool_cancelled', 'cancelled', 0, undefined],
    ['read_check', 'tool_timeout', 'failed', 20, 'discarded'],
  ])
  assert.ok(fixture.events.filter(row => row.code === 'tool_timeout').every(row => row.errorKind === 'TimeoutError'))
  assert.equal(fixture.deliveries.length, 1)
  assert.deepEqual(fixture.deliveries[0]?.batch.alerts.map(({ operation }) => operation), ['read_check', 'write_check'])
  await fixture.advance(30 * 60_000)
  assert.equal(fixture.deliveries.length, 1)
})

test('approved L2 failures, exceptions and timeouts reach QQ, and successful approvals only reach the journal', async t => {
  const fixture = await alertFixture(t)
  let requested = 'throw'
  let notifyStarted: () => void = () => {}
  const tool = kernelTool('approved_action', 'L2_CONFIRM_REQUIRED', async ({ mode }) => {
    if (mode === 'throw') throw new Error(errorText)
    if (mode === 'timeout') {
      notifyStarted()
      return new Promise(() => {})
    }
    if (mode === 'failed') return { status: 'failed', content: errorText }
    if (mode === 'unknown') return { status: 'unknown', content: errorText }
    return { status: 'succeeded', content: 'Done' }
  })
  const runtime = fixture.runtime({
    extensionRegistry: createCapabilityExtensionRegistry([{
      manifest: { id: 'fixture-actions', name: 'Fixture actions', version: '1.0.0', category: 'productivity',
        description: 'Approved actions', defaultRiskTier: 'L2_CONFIRM_REQUIRED', enabledByDefault: true },
      tools: [tool],
    }]),
    fetch: modelWithTools(() => [{ name: tool.name, args: JSON.stringify({ mode: requested, privateValue: argumentText }) }]),
  })
  for (const mode of ['throw', 'unknown', 'timeout', 'failed', 'succeeded']) {
    requested = mode
    const turnResult = await runtime.kernel.runTurn(turn(mode))
    assert.equal(turnResult.status, 'awaiting_approval')
    const { commitmentId } = turnResult.pendingApprovals[0]!
    const started = new Promise<void>(resolve => { notifyStarted = resolve })
    const execution = runtime.kernel.approvePendingAction(commitmentId, { approvedBy: ownerUserId })
    if (mode === 'timeout') {
      await started
      await fixture.advance(20)
    }
    const result = await execution
    assert.equal(result.status, mode === 'failed' ? 'failed' : mode === 'succeeded' ? 'executed' : 'unknown')
  }
  await fixture.advance()
  assert.deepEqual(fixture.events.map(({ stage, code, outcome, errorKind }) => [stage, code, outcome, errorKind]), [
    ['tool', 'tool_threw', 'unknown', 'Error'],
    ['tool', 'tool_returned_unknown', 'unknown', undefined],
    ['tool', 'tool_timeout', 'unknown', 'TimeoutError'],
    ['tool', 'tool_returned_failed', 'failed', undefined],
    ['tool', 'completed', 'succeeded', undefined],
  ])
  assert.ok(fixture.events.every(({ scope }) => scope.kind === 'conversation' && scope.binding.id === ownerBinding.id))
  assert.equal(fixture.deliveries.length, 1)
  assert.deepEqual(fixture.deliveries[0]?.batch.alerts.map(({ code }) => code),
    ['tool_returned_failed', 'tool_threw', 'tool_returned_unknown', 'tool_timeout'])
})

test('QQ preflight warnings are journaled in the bound group and ride along with the next failure', async t => {
  const fixture = await alertFixture(t)
  let calls: ToolCall[] = [
    { name: 'jarvis_memory_search', args: `invalid ${argumentText}` },
    'tool_does_not_exist',
  ]
  const runtime = fixture.runtime({ fetch: modelWithTools(() => calls) })
  const groupTurn = (id: string) => turn(id, { scope: groupScope, senderId: '10002', senderName: 'Member' })
  assert.equal((await runtime.kernel.runTurn(groupTurn('preflight'))).toolCallsExecuted, 0)
  const preflight = { step: 'normalization', result: 'not_dispatched' } as const
  assert.deepEqual(fixture.events.map(({ code, details }) => [code, details]), [
    ['tool_args_invalid', preflight], ['tool_unknown_name', preflight],
  ])

  // The standalone public resolver hides device tools. Exercise the kernel's dispatch fence directly.
  const denied = { ...kernelTool('restricted_device', 'L0_READ', async () => assert.fail('Dispatch denied')), deviceTool: true }
  const kernel = createAgentKernel({ storage: runtime.storage, defaultModel: 'fixture', baseSystemPrompt: 'Fixture',
    toolResolver: () => [denied],
    modelProvider: {
      async *streamCompletion(request) {
        if (request.messages.some(({ role }) => role === 'tool')) yield { type: 'text_delta', delta: 'Done' }
        else yield { type: 'tool_call_delta', index: 0, id: 'denied', name: denied.name, argumentsDelta: '{}' }
      },
    },
    onToolExecution(event) {
      assert.deepEqual([event.code, event.riskTier, event.phase, event.durationMs], ['tool_permission_denied', 'L0_READ', 'turn', 0])
      fixture.diagnostics.withScope({ kind: 'conversation', binding: groupBinding }, 'kernel_turn', () =>
        fixture.diagnostics.emitFailure({ stage: 'tool', operation: event.toolName, outcome: event.outcome, code: event.code,
          durationMs: event.durationMs, details: preflight }))
    },
  })
  assert.equal((await kernel.runTurn(groupTurn('denied'))).toolCallsExecuted, 0)
  await fixture.advance()
  assert.equal(fixture.deliveries.length, 0)
  assert.equal(fixture.events.length, 3)

  calls = ['jarvis_memory_search']
  assert.equal((await runtime.kernel.runTurn(groupTurn('actual-failure'))).status, 'completed')
  await fixture.advance()
  assert.ok(fixture.events.every(({ scope }) => scope.kind === 'conversation' && scope.binding.agentId === groupBinding.agentId))
  assert.equal(fixture.deliveries.length, 1)
  const { batch, text } = fixture.deliveries[0]!
  assert.deepEqual(batch.alerts.map(({ code }) => code), ['tool_threw', 'tool_args_invalid', 'tool_unknown_name', 'tool_permission_denied'])
  assert.equal(text.match(/出现警告/gu)?.length, 3)
  assert.match(text, /不是合法 JSON 对象/u)
  assert.match(text, /当前信任域或安全策略拒绝执行/u)
})

test('model HTTP and transport failures send one alert each, and an independent turn failure still alerts', async t => {
  const fixture = await alertFixture(t)
  let status = 429
  const runtime = fixture.runtime({
    fetch: async () => assert.fail('Kernel requests should use the direct fetch'),
    fetchDirect: async () => {
      if (status === 0) throw new Error(errorText)
      return new Response(`provider body: ${secret} ${errorText}`, { status })
    },
  })
  for (const httpStatus of [429, 500, 0]) {
    status = httpStatus
    assert.equal((await runtime.kernel.runTurn(turn(`model-${httpStatus}`))).status, 'failed')
    await fixture.advance(5_000)
  }
  const { events, deliveries } = fixture
  assert.deepEqual(events.map(row => [row.stage, row.operation, row.code, row.httpStatus, row.durationMs]), [
    ['model', 'kernel_model', 'http_error', 429, 0],
    ['model', 'kernel_model', 'http_error', 500, 0],
    ['model', 'kernel_model', 'kernel_model_failed', undefined, 0],
  ])
  assert.ok(events.every(row => row.scope.kind === 'conversation' && row.scope.binding.id === ownerBinding.id))
  assert.equal(new Set(events.map(row => row.traceId)).size, 3)
  assert.deepEqual(deliveries.map(({ batch }) => batch.alerts.length), [1, 1, 1])
  assert.match(deliveries[0]!.text, /AgentKernel 模型流失败[\s\S]*HTTP 状态 429/u)
  assert.match(deliveries[1]!.text, /HTTP 状态 500/u)

  t.mock.method(runtime.storage.working, 'appendMessage', async () => { throw new Error(errorText) })
  assert.equal((await runtime.kernel.runTurn(turn('storage-failure', { platform: 'web' }))).status, 'failed')
  await fixture.advance(5_000)
  assert.deepEqual(events.slice(3).map(row => [row.stage, row.operation, row.code, row.scope.kind, row.errorKind]),
    [['runtime', 'kernel_turn', 'kernel_turn_failed', 'host', 'Error']])
  assert.match(deliveries[3]!.text, /AgentKernel 对话回合失败/u)
})

test('exhausting tool rounds with an empty summary alerts for the turn only', async t => {
  const fixture = await alertFixture(t)
  const runtime = fixture.runtime({ fetch: async (_url, init) => {
    const { tools } = JSON.parse(String(init?.body)) as KernelModelRequest
    return tools?.length ? modelReply('jarvis_current_time') : Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] })
  } })
  const result = await runtime.kernel.runTurn(turn('round-limit'))
  assert.equal(result.status, 'failed')
  assert.equal(result.toolCallsExecuted, 6)
  await fixture.advance()
  assert.equal(fixture.events.filter(row => row.code === 'completed').length, 6)
  assert.equal(fixture.events.at(-1)?.operation, 'kernel_turn')
  assert.equal(fixture.events.at(-1)?.code, 'tool_round_limit')
  assert.equal(fixture.deliveries.length, 1)
  assert.deepEqual(fixture.deliveries[0]?.batch.alerts.map(({ code }) => code), ['tool_round_limit'])
  assert.match(fixture.deliveries[0]!.text, /单轮工具调用次数达到上限/u)
})

test('provider preserves numeric HTTP status and the reason for model deadlines or caller aborts', async () => {
  const request: KernelModelRequest = { model: 'fixture', stream: true, messages: [] }
  const consume = async (stream: AsyncIterable<unknown>) => { for await (const _ of stream) { /* Drain the stream. */ } }
  const forbidden = createOpenAiStreamingProvider({ endpointUrl: endpoint,
    fetch: async () => new Response(errorText, { status: 401 }),
  })
  await assert.rejects(consume(forbidden.streamCompletion(request)), { httpStatus: 401 })

  const abortingFetch: typeof fetch = async (_url, init) => {
    const signal = init?.signal
    assert.ok(signal)
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Transport aborted', 'AbortError')), { once: true })
    })
  }
  const deadline = createOpenAiStreamingProvider({ endpointUrl: endpoint, fetch: abortingFetch, timeoutMs: 10 })
  await Promise.all([delay(20), assert.rejects(consume(deadline.streamCompletion(request)), { name: 'TimeoutError' })])
  const caller = createOpenAiStreamingProvider({ endpointUrl: endpoint, fetch: abortingFetch, timeoutMs: 5_000 })
  const abort = new AbortController()
  const pending = consume(caller.streamCompletion(request, { signal: abort.signal }))
  await settle()
  abort.abort(new Error(errorText))
  await assert.rejects(pending, { name: 'AbortError', message: errorText })
})

test('approval telemetry keeps the approval phase and a throwing observer leaves the receipt intact', async t => {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  const events: KernelToolExecutionTelemetry[] = []
  const failures: KernelTurnFailure[] = []
  const thrown = new Error(errorText)
  const tool = kernelTool('approve_and_throw', 'L2_CONFIRM_REQUIRED', async () => { throw thrown })
  const kernel = createAgentKernel({ storage, defaultModel: 'fixture', baseSystemPrompt: 'Fixture', now: () => timestamp,
    toolResolver: () => [tool],
    onToolExecution(event) {
      events.push(event)
      throw new Error('Observer unavailable')
    },
    onTurnFailure: failure => { failures.push(failure) },
    modelProvider: {
      async *streamCompletion(request) {
        if (request.messages.some(({ role }) => role === 'tool')) yield { type: 'text_delta', delta: 'Done' }
        else yield { type: 'tool_call_delta', index: 0, id: 'approval', name: tool.name, argumentsDelta: '{}' }
      },
    },
  })
  const input = turn('approve-and-throw', { occurredAt: timestamp })
  const result = await kernel.runTurn(input)
  assert.equal(result.status, 'awaiting_approval')
  assert.equal(events.length, 0)
  const { commitmentId } = result.pendingApprovals[0]!
  assert.equal((await kernel.approvePendingAction(commitmentId, { approvedBy: ownerUserId })).status, 'unknown')
  assert.equal((await storage.commitments.get(commitmentId))?.status, 'unknown')
  assert.deepEqual([...events], [{ turnId: input.turnId, platform: 'qq', phase: 'approval', toolName: tool.name, scope: ownerScope,
    riskTier: 'L2_CONFIRM_REQUIRED', outcome: 'unknown', code: 'tool_threw', durationMs: 0, error: thrown }])
  assert.deepEqual(failures, [])

  t.mock.method(storage.commitments, 'create', async () => { throw thrown })
  assert.equal((await kernel.runTurn(turn('approval-create-failed', { occurredAt: timestamp }))).status, 'failed')
  assert.equal(events[1]?.code, 'tool_approval_failed')
  assert.equal(events[1]?.phase, 'turn')
  assert.equal(events[1]?.error, thrown)
  assert.deepEqual(failures, [{ turnId: 'approval-create-failed', platform: 'qq', failedTools: [], occurredAt: timestamp,
    errorCode: 'turn_failed', durationMs: 0, error: thrown }])
})
