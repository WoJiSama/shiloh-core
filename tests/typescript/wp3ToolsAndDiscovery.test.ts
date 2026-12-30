import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { KernelModelRequest, KernelStreamEvent, KernelToolContext, KernelToolDefinition, KernelTurnInput, ModelStreamChunk, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { DeviceNodeGateway, DeviceToolDescriptor } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort } from '../../packages/core/contracts/deviceOta.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  CORE_CAPABILITY_MANIFESTS, QQ_VERTICAL_MANIFESTS, adaptLegacyAgentToolsToExtension, categorizeLegacyQqTool,
  createCapabilityExtensionRegistry, createQqExtensionRegistryFromLegacyTools, mountCoreCapabilityExtensionsFromLegacyTools,
  resolveQqExtensionScopePolicy,
} from '../../apps/server/core/index.js'
import { createCrossDeviceOrchestrator } from '../../packages/core/control-plane/devices/infrastructure/crossDeviceOrchestrator.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { DEFAULT_QQ_KERNEL_SETTINGS } from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'wp3-agent'
const ownerUserId = 'owner-wp3'
const ownerScope = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const publicScope = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group-wp3' } satisfies UnifiedScopeKey
const timestamp = Date.UTC(2026, 11, 6)
const now = () => timestamp
const dispatchName = 'jarvis_device_dispatch_task'
const discoveryName = 'shiloh_discover_tools'

function turn(overrides: Partial<KernelTurnInput> = {}): KernelTurnInput {
  return {
    turnId: 'wp3-turn', platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner',
    directlyAddressed: true, text: 'Check status', occurredAt: timestamp, ...overrides,
  }
}

function kernelToolContext(overrides: Partial<KernelToolContext> = {}): KernelToolContext {
  return {
    turnId: 'wp3-turn', platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner',
    trustDomain: 'owner', taskFirst: true, isCurrent: () => true, async ensureCurrent() {}, ...overrides,
  }
}

function buildLegacyContext(context: KernelToolContext): AgentToolContext {
  const { scope, platform, senderId } = context
  const identity = { platform, namespace: 'fixture' }
  return {
    binding: {
      source: 'configured', id: scope.scopeId, revision: '1', agentId, personaId: 'default', connectionId: platform,
      target: { account: { ...identity, id: agentId }, kind: scope.scopeKind === 'group' ? 'group' : 'private', id: scope.scopeId },
    },
    actor: { kind: 'user', user: { ...identity, id: senderId } },
    signal: context.signal ?? new AbortController().signal,
    isCurrent: context.isCurrent,
    ensureCurrent: context.ensureCurrent,
  }
}

function legacyTool(name: string, effect?: AgentTool['effect']): AgentTool {
  return {
    name, description: `Legacy ${name}`, parameters: { type: 'object', properties: {}, required: [] },
    ...(effect === undefined ? {} : { effect }),
    async execute(_input, context) { return { status: 'succeeded', content: context.binding.target.account.platform } },
  }
}

function readTool(name: string, extra: Partial<KernelToolDefinition> = {}): KernelToolDefinition {
  return {
    name, description: name, parameters: { type: 'object' }, riskTier: 'L0_READ', readOnly: true,
    async execute() { return { status: 'succeeded', content: name } },
    ...extra,
  }
}

function storageFixture(t: TestContext) {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: timestamp })
  t.after(() => storage.close())
  return storage
}

function kernelFixture(t: TestContext, modelProvider: StreamingModelProvider, overrides: Partial<AgentKernelOptions> = {}) {
  return createAgentKernel({
    storage: storageFixture(t), modelProvider, defaultModel: 'fixture', baseSystemPrompt: 'WP3 fixture', now, ...overrides,
  })
}

function toolCall(name: string, args: Record<string, unknown> = {}, index = 0): ModelStreamChunk {
  return { type: 'tool_call_delta', index, id: `call-${name}-${index}`, name, argumentsDelta: JSON.stringify(args) }
}

function toolNames(request?: KernelModelRequest): string[] {
  return request?.tools?.map(tool => tool.function.name) ?? []
}

function discoveryResult(event: KernelStreamEvent) {
  assert.ok(event.type === 'tool_call_result' && event.name === discoveryName)
  assert.equal(event.status, 'succeeded')
  return JSON.parse(event.content) as { tools: { name: string; summary: string }[]; remaining: number }
}

const coreToolNames = [
  'webParserTool', 'fileTextTool', 'excelWorkbookTool', 'githubRepoTool', 'modrinthTool',
  'textImageTool', 'aiMindMapTool', 'bananaTool', 'googleImageEditTool', 'googleImageAnalysisTool',
]

test('extension capture preserves risk flags and legacy adaptation combines metadata with overrides', () => {
  const manifest = CORE_CAPABILITY_MANIFESTS[0]!
  const registry = createCapabilityExtensionRegistry([{
    manifest,
    tools: [readTool('existing_read', { reversible: false }), readTool('existing_write', { readOnly: false, reversible: true })],
  }])
  const extension = adaptLegacyAgentToolsToExtension({
    manifest: { ...manifest, id: 'legacy-fixture' },
    tools: [legacyTool('default_read'), legacyTool('unclassified'), legacyTool('read_effect', 'read'), legacyTool('explicit_read')],
    riskTierOverrides: { read_effect: 'L1_SAFE_WRITE', explicit_read: 'L1_SAFE_WRITE' },
    readOnlyOverrides: { unclassified: false, read_effect: false, explicit_read: true },
    reversibleOverrides: { unclassified: false, explicit_read: true },
    buildLegacyContext,
  })
  registry.mount(extension)
  const flags = Object.fromEntries(registry.resolveTools({ scope: ownerScope, platform: 'web' }).tools
    .map(({ name, readOnly, reversible }) => [name, [readOnly, reversible]]))
  assert.deepEqual(flags, {
    existing_read: [true, false], existing_write: [false, true], default_read: [true, undefined],
    unclassified: [false, false], read_effect: [true, undefined], explicit_read: [true, true],
  })
})

test('core packs resolve across owner and public platforms under QQ policy and preserve QQ vertical categorization', async () => {
  const tools = [...coreToolNames, 'searchInformationTool', 'rollDiceTool'].map(name => legacyTool(name))
  const qqManifests = structuredClone(QQ_VERTICAL_MANIFESTS)
  const registry = createQqExtensionRegistryFromLegacyTools({ tools, buildLegacyContext })
  assert.deepEqual(registry.listManifests().map(({ id }) => id), ['qq-dice'])
  for (const name of coreToolNames) assert.equal(categorizeLegacyQqTool(name), null)
  assert.deepEqual(mountCoreCapabilityExtensionsFromLegacyTools({ registry, tools, buildLegacyContext }), [
    'core-web-reading', 'core-documents', 'core-knowledge', 'core-creative',
  ])
  assert.deepEqual(mountCoreCapabilityExtensionsFromLegacyTools({ registry, tools, buildLegacyContext }), [])
  assert.deepEqual(QQ_VERTICAL_MANIFESTS, qqManifests)

  const settings = { ...DEFAULT_QQ_KERNEL_SETTINGS, defaultGroupExtensions: [] }
  const writes = new Set(['textImageTool', 'aiMindMapTool', 'bananaTool', 'googleImageEditTool'])
  for (const platform of ['web', 'qq', 'device', 'dingtalk']) {
    for (const scope of [ownerScope, publicScope]) {
      const { tools: resolved } = registry.resolveTools({ scope, platform, policy: resolveQqExtensionScopePolicy(settings, scope) })
      const expected = platform === 'qq' ? [...coreToolNames, 'rollDiceTool'] : coreToolNames
      assert.deepEqual(resolved.map(({ name }) => name).sort(), [...expected].sort())
      const parser = resolved.find(({ name }) => name === 'webParserTool')!
      assert.equal((await parser.execute({}, kernelToolContext({ platform, scope, trustDomain: scope.trustDomain }))).content, platform)
      for (const tool of resolved.filter(({ name }) => name !== 'rollDiceTool')) {
        assert.equal(tool.riskTier, writes.has(tool.name) ? 'L1_SAFE_WRITE' : 'L0_READ')
        assert.equal(tool.readOnly === true, !writes.has(tool.name))
      }
    }
  }
})

test('core mounting skips tool names reserved by other packs even when those packs are inactive', () => {
  const registry = createCapabilityExtensionRegistry([{
    manifest: { ...CORE_CAPABILITY_MANIFESTS[0]!, id: 'existing-parser', allowedPlatforms: ['qq'], enabledByDefault: false },
    tools: [readTool('webParserTool')],
  }])
  const tools = ['webParserTool', 'excelWorkbookTool', 'excelWorkbookTool', 'searchInformationTool'].map(name => legacyTool(name))
  assert.deepEqual(mountCoreCapabilityExtensionsFromLegacyTools({ registry, tools, buildLegacyContext }), ['core-documents'])
  assert.deepEqual(registry.resolveTools({ platform: 'web', scope: ownerScope }).tools.map(({ name }) => name), ['excelWorkbookTool'])
  assert.deepEqual(registry.get('existing-parser')?.tools.map(({ name }) => name), ['webParserTool'])
})

test('the standalone Jarvis resolver exposes core packs to owner Web and public QQ turns', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wp3-runtime-'))
  const registry = createCapabilityExtensionRegistry()
  mountCoreCapabilityExtensionsFromLegacyTools({ registry, tools: coreToolNames.map(name => legacyTool(name)), buildLegacyContext })
  const requests: KernelModelRequest[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId, ownerUserId, extensionRegistry: registry, now,
    resolveChatBackend: () => ({ apiUrl: 'https://chat.example.test/v1', model: 'fixture' }),
    async fetch(_url, init) {
      const request = JSON.parse(String(init?.body)) as KernelModelRequest
      requests.push(request)
      const body = JSON.stringify({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] })
      return new Response(`data: ${body}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  try {
    assert.equal((await runtime.kernel.runTurn(turn())).status, 'completed')
    assert.equal((await runtime.kernel.runTurn(turn({ turnId: 'wp3-qq', scope: publicScope, platform: 'qq', senderId: 'member' }))).status, 'completed')
    assert.equal(requests.length, 2)
    for (const request of requests) {
      assert.deepEqual(toolNames(request).filter(name => coreToolNames.includes(name)).sort(), [...coreToolNames].sort())
      assert.ok(!toolNames(request).includes(discoveryName))
    }
  } finally {
    await runtime.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

const desktop = { deviceId: 'studio-pc', name: 'Studio\u0085\u202ePC', platform: 'windows_pc', ownerUserId } as const

async function pairDesktop(gateway: DeviceNodeGateway, capabilities: readonly DeviceToolDescriptor[] = []) {
  const ticket = gateway.issuePairingTicket(desktop)
  const connection = await gateway.authenticateConnection({
    type: 'auth_hello', deviceId: desktop.deviceId, token: ticket.token, version: '1.0.0', capabilities,
  }, { send() {}, close() {} })
  assert.equal(connection.ok, true)
}

test('projected device descriptions include sanitized identity and retain an existing prefix', async () => {
  const gateway = createDeviceNodeGateway({ now })
  await pairDesktop(gateway, [
    { name: 'disk', description: 'Read\u0000\ndisk space', parameters: {}, declaredRiskTier: 'L0_READ', readOnly: true },
    { name: 'status', description: '[设备: Existing label] Show status\r\nnow', parameters: {} },
  ])
  const [disk, status] = gateway.projectKernelTools({ ownerUserId })
  assert.equal(disk?.description, '[设备: Studio PC (studio-pc, windows_pc)] Read disk space')
  assert.equal(status?.description, '[设备: Existing label] Show status now')
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'other-owner' }), [])
})

test('delegated turns exclude task dispatch and the dispatch tool independently refuses nested calls', async t => {
  const storage = storageFixture(t)
  const gateway = createDeviceNodeGateway({ now })
  await pairDesktop(gateway)
  let orchestrator: CrossDeviceOrchestratorPort
  const dispatch = createJarvisBuiltinTools({ storage, agentId, ownerUserId, getCrossDeviceOrchestrator: () => orchestrator })
    .find(({ name }) => name === dispatchName)!
  const depth = readTool('read_depth', {
    async execute(_args, context) { return { status: 'succeeded', content: String(context.delegationDepth) } },
  })
  const requests: KernelModelRequest[] = []
  const inputs: KernelTurnInput[] = []
  const kernel = createAgentKernel({
    storage, now, defaultModel: 'fixture', baseSystemPrompt: 'WP3 fixture', toolResolver: () => [dispatch, depth],
    modelProvider: {
      async *streamCompletion(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield toolCall(dispatchName, { targetDeviceId: desktop.deviceId, title: 'Nested', instruction: 'Check status' })
          yield toolCall(depth.name, {}, 1)
        } else if (requests.length === 3) {
          yield toolCall(depth.name)
        } else {
          yield { type: 'text_delta', delta: 'Done.' }
        }
      },
    },
  })
  orchestrator = createCrossDeviceOrchestrator({
    agentId, ownerUserId, gateway, now,
    kernel: { ...kernel, streamTurn(input) { inputs.push(input); return kernel.streamTurn(input) } },
  })

  const task = await orchestrator.submitTask({
    ownerUserId, sourceDeviceId: 'hub', targetDeviceId: desktop.deviceId, title: 'First task', instruction: 'Check status',
  })
  assert.equal(task.status, 'unknown')
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0]?.delegationDepth, 1)
  assert.deepEqual(inputs[0]?.excludeToolNames, [dispatchName])
  assert.deepEqual(toolNames(requests[0]), [depth.name])
  assert.deepEqual(requests[1]?.messages.filter(message => message.role === 'tool').map(message => message.content), [
    `Unknown tool: ${dispatchName}`, '1',
  ])
  for (const delegationDepth of [1, 2]) {
    assert.deepEqual(await dispatch.execute({}, kernelToolContext({ delegationDepth })), {
      status: 'failed', content: 'Nested cross-device task dispatch is not allowed',
    })
  }
  await orchestrator.handleClientPrompt(desktop.deviceId, { requestId: 'wp3-direct', prompt: 'Check status' })
  assert.equal(inputs[1]?.excludeToolNames, undefined)
  assert.ok(toolNames(requests[2]).includes(dispatchName))
  assert.equal(requests[3]?.messages.at(-1)?.content, '0')
})

test('discovery is inactive at or below the threshold and with an unset or invalid threshold', async t => {
  const tools = Array.from({ length: 8 }, (_, index) => readTool(`tool_${index}`))
  for (const threshold of [undefined, 0, -1, 3.5, 8, 9]) {
    await t.test(String(threshold), async t => {
      const requests: KernelModelRequest[] = []
      const kernel = kernelFixture(t, {
        async *streamCompletion(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: 'Done.' }
        },
      }, {
        toolResolver: () => tools,
        ...(threshold === undefined ? {} : { progressiveToolDiscoveryThreshold: threshold }),
      })
      assert.equal((await kernel.runTurn(turn())).status, 'completed')
      assert.deepEqual(toolNames(requests[0]), tools.map(({ name }) => name))
      assert.ok(requests[0]?.messages.every(message => !message.content?.includes(discoveryName)))
    })
  }
})

test('discovery unlocks matching device and MCP tools for subsequent rounds of the current turn', async t => {
  const active = Array.from({ length: 4 }, (_, index) => readTool(`active_${index}`))
  const core = ['jarvis_current_time', 'shiloh_group_digest', 'webParserTool'].map(name => readTool(name))
  const device = readTool('device__living_2eroom__measure', { description: 'Read thermal status', deviceTool: true, deviceId: 'living.room' })
  const mcp = readTool('mcp_inventory_gateway_lookup', { description: 'Find equipment' })
  const extension = readTool('excelWorkbookTool')
  const excluded = readTool('hidden_thermal', { description: 'Read living.room thermal status' })
  const requests: KernelModelRequest[] = []
  const events: KernelStreamEvent[] = []
  const kernel = kernelFixture(t, {
    async *streamCompletion(request) {
      requests.push(request)
      switch (requests.length) {
        case 1:
          yield toolCall('jarvis_current_time')
          break
        case 2:
          yield toolCall(discoveryName, { query: ' LIVING.ROOM  Thermal ', limit: 1 })
          yield toolCall(device.name, {}, 1)
          yield toolCall(discoveryName, { query: 'INVENTORY GATEWAY' }, 2)
          break
        case 3:
          yield toolCall(device.name)
          yield toolCall(mcp.name, {}, 1)
          break
        default:
          yield { type: 'text_delta', delta: 'Done.' }
      }
    },
  }, {
    progressiveToolDiscoveryThreshold: 7,
    isolateDynamicContext: true,
    toolResolver: () => [...active, excluded, device, mcp, extension, ...core],
  })
  const result = await kernel.runTurn(turn({ excludeToolNames: [excluded.name] }), event => events.push(event))
  assert.equal(result.status, 'completed')
  assert.equal(result.rounds, 4)
  const initial = [...active, ...core].map(({ name }) => name).concat(discoveryName)
  assert.deepEqual(toolNames(requests[0]), initial)
  assert.deepEqual(toolNames(requests[1]), initial)
  const hint = requests[0]?.messages.find(message => message.role === 'user' && message.content?.includes(discoveryName))?.content ?? ''
  assert.match(hint, /3 个工具.*设备 1 项、MCP 1 项、扩展 1 项/u)
  assert.ok(!requests[0]?.messages[0]?.content?.includes(discoveryName))
  assert.deepEqual(toolNames(requests[2]), [...initial, device.name, mcp.name])
  const discoveries = events.filter(event => event.type === 'tool_call_result' && event.name === discoveryName).map(discoveryResult)
  assert.deepEqual(discoveries, [
    { tools: [{ name: device.name, summary: device.description }], remaining: 2 },
    { tools: [{ name: mcp.name, summary: mcp.description }], remaining: 1 },
  ])
  const deviceResults = events.filter(event => event.type === 'tool_call_result').filter(event => event.name === device.name)
  assert.deepEqual(deviceResults.map(({ status, content }) => ({ status, content })), [
    { status: 'failed', content: `Unknown tool: ${device.name}` },
    { status: 'succeeded', content: device.name },
  ])
  assert.ok(events.some(event => event.type === 'tool_call_result' && event.name === mcp.name && event.status === 'succeeded'))

  await kernel.runTurn(turn({ turnId: 'wp3-fresh', excludeToolNames: [excluded.name] }))
  assert.deepEqual(toolNames(requests[4]), initial)
})

test('parallel discovery calls honor the default and maximum limits and share a turn-local catalog', async t => {
  const tools = Array.from({ length: 30 }, (_, index) => readTool(`lookup_${index}`, { description: 'Lookup records' }))
  const requests: KernelModelRequest[] = []
  const events: KernelStreamEvent[] = []
  const kernel = kernelFixture(t, {
    async *streamCompletion(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield toolCall(discoveryName, { query: 'LOOKUP' })
        yield toolCall(discoveryName, { query: 'lookup', limit: 99 }, 1)
      } else {
        yield { type: 'text_delta', delta: 'Done.' }
      }
    },
  }, { progressiveToolDiscoveryThreshold: 6, toolResolver: () => tools })
  assert.equal((await kernel.runTurn(turn(), event => events.push(event))).status, 'completed')
  assert.match(requests[0]?.messages[0]?.content ?? '', /24 个工具.*shiloh_discover_tools/u)
  const starts = events.filter(event => event.type === 'tool_call_start').filter(event => event.name === discoveryName)
  assert.deepEqual(starts.map(({ riskTier }) => riskTier), ['L0_READ', 'L0_READ'])
  const results = events.filter(event => event.type === 'tool_call_result').map(discoveryResult)
  assert.deepEqual(results.map(({ tools }) => tools.length), [8, 12])
  const unlocked = results.flatMap(({ tools }) => tools.map(({ name }) => name))
  assert.equal(new Set(unlocked).size, 20)
  assert.deepEqual(toolNames(requests[1]), [...toolNames(requests[0]), ...unlocked])
})
