import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { KernelStreamEvent } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { SmartHomeAdapter, SmartHomeEntity, SmartHomeSensorRule, SmartHomeServiceCall, SmartHomeToolName } from '../../packages/core/contracts/smartHomeNode.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createLoopbackDeviceConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import {
  assessSmartHomeActionRisk,
  evaluateSmartHomeSensorRules,
  validateEntityId,
  validateServiceIdentifier,
} from '../../apps/server/modules/smarthome/domain/smartHomePolicy.js'
import { createHomeAssistantAdapter } from '../../apps/server/modules/smarthome/infrastructure/homeAssistantAdapter.js'
import { createSmartHomeBridgeNode } from '../../apps/server/modules/smarthome/infrastructure/smartHomeBridgeNode.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const device = { deviceId: 'home-01', name: 'Home Bridge', platform: 'smart_home', ownerUserId: 'owner-01' } as const
const agentId = 'shiloh'
const checkedAt = Date.UTC(2026, 11, 3, 2)
const lightCall = { domain: 'light', service: 'turn_on', entityId: 'light.living_room' } as const
const lockCall = { domain: 'lock', service: 'unlock', entityId: 'lock.front_door' } as const

const leakSensor = { entityId: 'binary_sensor.water_leak', domain: 'binary_sensor', name: 'Water leak sensor', state: ' On ', attributes: {} }
const freezerSensor = { entityId: 'sensor.freezer_temp', domain: 'sensor', name: 'Freezer', state: '-8.5', attributes: {} }
const sensorRules: readonly SmartHomeSensorRule[] = [
  { id: 'water-leak', entityId: leakSensor.entityId, equalsState: ' on ', severity: 'critical', title: 'Water leak detected' },
  {
    id: 'freezer-temp', entityId: freezerSensor.entityId, minNumeric: -30, maxNumeric: -10,
    severity: 'warn', title: 'Freezer temperature out of range', summaryTemplate: '{name} ({entityId}) is {state} °C',
  },
]

test('smart home policy permits explicit comfort services and escalates security and unknown actions', () => {
  const options = { securitySwitchEntityIds: ['switch.security'] }
  const comfortCalls = [
    lightCall,
    { domain: 'climate', service: 'set_temperature', entityId: 'climate.upstairs', data: { temperature: 21 } },
    { domain: 'switch', service: 'toggle', entityId: 'switch.desk' },
    { domain: 'scene', service: 'turn_on', entityId: 'scene.evening' },
  ]
  for (const call of comfortCalls) {
    const { allowed, riskTier } = assessSmartHomeActionRisk(call, options)
    assert.deepEqual({ allowed, riskTier }, { allowed: true, riskTier: 'L1_SAFE_WRITE' }, `${call.domain}.${call.service}`)
  }
  const securityCalls = [
    lockCall,
    { domain: 'alarm', service: 'disarm', entityId: 'alarm.home' },
    { domain: 'alarm_control_panel', service: 'alarm_disarm', entityId: 'alarm_control_panel.home' },
    { domain: 'cover', service: 'open_cover', entityId: 'cover.garage' },
    { domain: 'switch', service: 'toggle', entityId: 'switch.security' },
    { domain: 'switch', service: 'turn_off' },
    { domain: 'switch', service: 'turn_off', data: { entity_id: 'switch.security' } },
    { domain: 'custom', service: 'turn_on', entityId: 'custom.lamp' },
    { domain: 'constructor', service: 'turn_on' },
    { ...lightCall, service: 'unknown' },
    { domain: 'homeassistant', service: 'turn_on', entityId: 'light.living_room' },
  ]
  for (const call of securityCalls) {
    const { allowed, riskTier } = assessSmartHomeActionRisk(call, options)
    assert.deepEqual({ allowed, riskTier }, { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED' }, `${call.domain}.${call.service}`)
  }
})

test('smart home policy validates identifiers and enforces allowlists on explicit targets', () => {
  const longestEntityId = `${'a'.repeat(32)}.${'b'.repeat(64)}`
  assert.equal(validateEntityId(longestEntityId), longestEntityId)
  for (const invalid of ['Light.living_room', 'light.', 'light.any.extra', 'light.room\n', `a.${'b'.repeat(65)}`, `${'a'.repeat(33)}.b`]) {
    assert.throws(() => validateEntityId(invalid), /entity ID/u)
  }
  assert.equal(validateServiceIdentifier('a'.repeat(48), 'service'), 'a'.repeat(48))
  for (const invalid of ['turn/on', '1service', 'Turn_on', 'turn_on\n', 'a'.repeat(49)]) {
    assert.throws(() => validateServiceIdentifier(invalid, 'service'), /Invalid service/u)
  }
  assert.throws(() => assessSmartHomeActionRisk({ ...lightCall, domain: '../lock' }), /service domain/u)
  assert.throws(() => assessSmartHomeActionRisk({ ...lightCall, service: 'turn/on' }), /service name/u)
  assert.throws(() => assessSmartHomeActionRisk({ ...lightCall, entityId: 'light.living/room' }), /entity ID/u)
  assert.throws(() => assessSmartHomeActionRisk({ ...lightCall, entityId: lockCall.entityId }), /match the service domain/u)

  const options = { allowedEntityIds: [lightCall.entityId] }
  assert.equal(assessSmartHomeActionRisk(lightCall, options).allowed, true)
  assert.equal(assessSmartHomeActionRisk(lockCall, { allowedEntityIds: [] }).allowed, true)
  const denied = { allowed: false, riskTier: 'L2_CONFIRM_REQUIRED', reason: 'entity_not_allowlisted' }
  for (const call of [lockCall, { domain: 'light', service: 'turn_on' }, { ...lightCall, data: { area_id: 'all' } }]) {
    assert.deepEqual(assessSmartHomeActionRisk(call, options), denied)
  }
  assert.equal(assessSmartHomeActionRisk({ ...lightCall, data: { area_id: 'entry' } }).riskTier, 'L2_CONFIRM_REQUIRED')
})

test('sensor rules evaluate normalized state and strict numeric bounds with Owner-scoped alerts', () => {
  const input = { agentId, deviceId: device.deviceId, checkedAt, rules: sensorRules }
  const alerts = evaluateSmartHomeSensorRules({ ...input, entities: [leakSensor, freezerSensor] })
  assert.deepEqual(alerts.map(alert => [alert.dedupeKey, alert.severity, alert.summary]), [
    ['home:home-01:water-leak:binary_sensor.water_leak', 'critical', 'Water leak sensor is  On '],
    ['home:home-01:freezer-temp:sensor.freezer_temp', 'warn', 'Freezer (sensor.freezer_temp) is -8.5 °C'],
  ])
  for (const alert of alerts) {
    assert.equal(alert.category, 'device_alert')
    assert.equal(alert.source, 'smart_home')
    assert.equal(alert.trustDomain, 'owner')
    assert.equal(alert.agentId, agentId)
    assert.equal(alert.occurredAt, checkedAt)
    assert.deepEqual(alert.scope, { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: device.deviceId })
  }
  for (const state of ['-18', '-30', '-10', 'unavailable', '-9 °C', 'Infinity']) {
    const entities = [{ ...leakSensor, state: 'off' }, { ...freezerSensor, state }]
    assert.deepEqual(evaluateSmartHomeSensorRules({ ...input, entities }), [], state)
  }
  const bounded = evaluateSmartHomeSensorRules({
    ...input,
    entities: [{ ...freezerSensor, state: '-31' }],
    rules: sensorRules.map(rule => ({ ...rule, title: 'T'.repeat(161), summaryTemplate: 'S'.repeat(2001) })),
  })
  assert.equal(bounded.length, 1)
  assert.equal(bounded[0]?.severity, 'warn')
  assert.equal(bounded[0]?.title.length, 160)
  assert.equal(bounded[0]?.summary.length, 2000)
})

test('Home Assistant adapter maps HTTP states, filters entities, and POSTs service data', async t => {
  const token = 'fixture-ha-token'
  const privateBody = `<html>private upstream response ${token}</html>`
  const lightRow = {
    entity_id: 'light.living_room', state: 'on', attributes: { friendly_name: 'Living Room', area: 'Downstairs', brightness: 120 },
    last_changed: '2026-12-03T02:00:00Z',
  }
  const freezerRow = { entity_id: freezerSensor.entityId, state: freezerSensor.state, attributes: {} }
  const requests: Array<{ method: string | undefined; url: string | undefined; authorization: string | undefined }> = []
  const posted: Array<{ contentType: string | undefined; body: unknown }> = []
  const server = createServer(async (request, response) => {
    const { method, url } = request
    requests.push({ method, url, authorization: request.headers.authorization })
    switch (url) {
      case '/api/states': response.end(JSON.stringify([lightRow, freezerRow])); break
      case '/api/states/light.living_room': response.end(JSON.stringify(lightRow)); break
      case '/api/services/light/turn_on': {
        let body = ''
        for await (const chunk of request) body += chunk
        posted.push({ contentType: request.headers['content-type'], body: JSON.parse(body) as unknown })
        response.writeHead(204).end()
        break
      }
      case '/api/states/sensor.failed': response.writeHead(500).end(privateBody); break
      case '/api/states/sensor.invalid_json': response.end(privateBody); break
      case '/api/states/sensor.redirect': response.writeHead(302, { Location: '/api/states' }).end(privateBody); break
      case '/api/states/sensor.slow': break
      default: response.writeHead(404).end(privateBody)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const adapter = createHomeAssistantAdapter({ baseUrl, token })
  const lightEntity = {
    entityId: lightRow.entity_id, domain: 'light', name: 'Living Room', area: 'Downstairs', state: 'on',
    attributes: lightRow.attributes, lastChangedAt: checkedAt,
  }
  assert.deepEqual(await adapter.listEntities(), [
    lightEntity, { entityId: freezerRow.entity_id, name: freezerRow.entity_id, domain: 'sensor', state: freezerRow.state, attributes: {} },
  ])
  assert.deepEqual(await adapter.listEntities({ domain: 'light', area: 'Downstairs' }), [lightEntity])
  assert.deepEqual(await adapter.listEntities({ domain: 'sensor', area: 'Downstairs' }), [])
  assert.deepEqual(await adapter.getEntityState(lightRow.entity_id), lightEntity)
  assert.equal(await adapter.getEntityState('light.missing'), null)
  assert.deepEqual(await adapter.callService({ ...lightCall, data: { brightness: 120, entity_id: 'light.other' } }),
    { ok: true, entityId: lightRow.entity_id })
  assert.deepEqual(posted, [{ contentType: 'application/json', body: { brightness: 120, entity_id: lightRow.entity_id } }])
  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
    ['GET', '/api/states'], ['GET', '/api/states'], ['GET', '/api/states'], ['GET', '/api/states/light.living_room'],
    ['GET', '/api/states/light.missing'], ['POST', '/api/services/light/turn_on'],
  ])
  assert.ok(requests.every(request => request.authorization === `Bearer ${token}`))

  const assertSafeError = (message: RegExp) => (error: unknown) =>
    error instanceof Error && message.test(error.message) && !error.message.includes(token) && !error.message.includes('private upstream')
  await assert.rejects(adapter.getEntityState('sensor.failed'), assertSafeError(/HTTP 500/u))
  await assert.rejects(adapter.getEntityState('sensor.invalid_json'), assertSafeError(/JSON response/u))
  const beforeRedirect = requests.length
  await assert.rejects(adapter.getEntityState('sensor.redirect'), assertSafeError(/request failed/u))
  assert.deepEqual(requests.slice(beforeRedirect).map(request => request.url), ['/api/states/sensor.redirect'])

  await assert.rejects(adapter.getEntityState('light/invalid'), /entity ID/u)
  await assert.rejects(adapter.callService({ ...lightCall, service: 'turn/on' }), /service name/u)
  await assert.rejects(adapter.callService(lightCall, { signal: AbortSignal.abort(new Error(token)) }), assertSafeError(/cancelled/u))
  const timedAdapter = createHomeAssistantAdapter({ baseUrl, token, timeoutMs: 100 })
  await assert.rejects(timedAdapter.getEntityState('sensor.slow'), assertSafeError(/timed out/u))
  for (const invalidUrl of ['not-a-url', 'file:///etc', 'ws://ha.test', `http://user:${token}@ha.test`, 'https://ha.test/#']) {
    assert.throws(() => createHomeAssistantAdapter({ baseUrl: invalidUrl, token }), assertSafeError(/base URL/u))
  }
})

function toolResult(events: readonly KernelStreamEvent[]) {
  const result = events.find(event => event.type === 'tool_call_result')
  assert.ok(result)
  return result
}

test('smart home tools run through the gateway and require Owner approval for a security action', async t => {
  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  const scene = { entityId: 'scene.evening', domain: 'scene', name: 'Evening', state: 'unknown', attributes: {} }
  const light = { entityId: lightCall.entityId, domain: 'light', name: 'Living Room', state: 'off', area: 'Downstairs', attributes: {} }
  const entities: SmartHomeEntity[] = [light, scene, leakSensor, freezerSensor]
  const executed: SmartHomeServiceCall[] = []
  const published: JarvisEventInput[] = []
  const adapter: SmartHomeAdapter = {
    providerName: 'Fixture',
    async listEntities(filter) {
      return entities.filter(entity => (filter?.domain === undefined || entity.domain === filter.domain) &&
        (filter?.area === undefined || entity.area === filter.area))
    },
    async getEntityState(entityId) { return entities.find(entity => entity.entityId === entityId) ?? null },
    async callService(call) {
      executed.push(call)
      return { ok: true }
    },
  }
  const node = createSmartHomeBridgeNode({
    ...device, agentId, adapter, token, sensorRules,
    allowedEntityIds: [lightCall.entityId, lockCall.entityId, scene.entityId],
    connectTransport: createLoopbackDeviceConnector(gateway, device.deviceId),
    onEvent: async event => { published.push(event) },
  })
  t.after(() => node.disconnect())
  const connecting = node.connect()
  assert.equal(node.connect(), connecting)
  assert.equal(await connecting, true)
  assert.equal(node.getStatus().connected, true)
  assert.equal(gateway.listConnectedDevices()[0]?.platform, 'smart_home')
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'other-owner' }), [])

  const toolName = (name: SmartHomeToolName) => buildDeviceKernelToolName(device.deviceId, name)
  const projected = gateway.projectKernelTools({ ownerUserId: device.ownerUserId })
  assert.deepEqual(projected.map(tool => [tool.name, tool.riskTier, tool.readOnly, tool.reversible]), [
    [toolName('home_list_entities'), 'L0_READ', true, undefined],
    [toolName('home_get_state'), 'L0_READ', true, undefined],
    [toolName('home_list_scenes'), 'L0_READ', true, undefined],
    [toolName('home_activate_scene'), 'L1_SAFE_WRITE', false, true],
    [toolName('home_call_service'), 'L1_SAFE_WRITE', false, true],
    [toolName('home_security_action'), 'L2_CONFIRM_REQUIRED', false, false],
  ])

  const storage = createSqliteUnifiedStorage({ now: checkedAt })
  t.after(() => storage.close())
  let invocation: { name: string; argumentsDelta: string }
  const kernel = createAgentKernel({
    storage,
    modelProvider: {
      async *streamCompletion(request) {
        if (request.messages.at(-1)?.role === 'tool') {
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'tool_call_delta', index: 0, id: 'home-action', ...invocation }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    },
    defaultModel: 'test-model',
    baseSystemPrompt: 'Test smart home controls.',
    now: () => checkedAt,
    toolResolver: ({ scope }) => scope.trustDomain === 'owner' ? gateway.projectKernelTools({ ownerUserId: device.ownerUserId }) : [],
  })
  let turnNumber = 0
  async function runTool(name: SmartHomeToolName, args: Record<string, unknown> = {}) {
    invocation = { name: toolName(name), argumentsDelta: JSON.stringify(args) }
    const events: KernelStreamEvent[] = []
    const result = await kernel.runTurn({
      turnId: `home-turn-${++turnNumber}`, platform: 'console',
      scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: device.ownerUserId },
      senderId: device.ownerUserId, senderName: 'Owner',
      text: `Use the ${name} tool.`, directlyAddressed: true, occurredAt: checkedAt,
    }, event => { events.push(event) })
    return { result, events }
  }

  const list = await runTool('home_list_entities', { domain: 'light', area: 'Downstairs' })
  assert.deepEqual(JSON.parse(toolResult(list.events).content), [light])
  const state = await runTool('home_get_state', { entityId: light.entityId })
  assert.deepEqual(JSON.parse(toolResult(state.events).content), light)
  const scenes = await runTool('home_list_scenes')
  assert.deepEqual(JSON.parse(toolResult(scenes.events).content), [scene])

  const comfort = await runTool('home_call_service', lightCall)
  assert.equal(comfort.result.status, 'completed')
  assert.deepEqual(comfort.result.pendingApprovals, [])
  assert.equal(toolResult(comfort.events).status, 'succeeded')
  assert.deepEqual(executed, [lightCall])

  const wrongTool = await runTool('home_call_service', lockCall)
  assert.equal(toolResult(wrongTool.events).status, 'failed')
  assert.match(toolResult(wrongTool.events).content, /Use home_security_action/u)
  const otherTarget = await runTool('home_call_service', { ...lightCall, data: { area_id: 'entry' } })
  assert.equal(toolResult(otherTarget.events).status, 'failed')
  assert.match(toolResult(otherTarget.events).content, /allowlisted entity/u)
  assert.deepEqual(executed, [lightCall])

  const security = await runTool('home_security_action', lockCall)
  assert.equal(security.result.status, 'awaiting_approval')
  const approval = security.events.find(event => event.type === 'approval_required')
  assert.ok(approval)
  assert.equal(approval.toolName, toolName('home_security_action'))
  assert.equal(approval.riskTier, 'L2_CONFIRM_REQUIRED')
  assert.deepEqual(executed, [lightCall])
  const approved = await kernel.approvePendingAction(approval.commitmentId, { approvedBy: device.ownerUserId })
  assert.equal(approved.status, 'executed')
  const repeated = await kernel.approvePendingAction(approval.commitmentId, { approvedBy: device.ownerUserId })
  assert.equal(repeated.status, 'not_awaiting_approval')
  assert.deepEqual(executed, [lightCall, lockCall])

  const activation = await runTool('home_activate_scene', { entityId: scene.entityId })
  assert.equal(toolResult(activation.events).status, 'succeeded')
  assert.deepEqual(executed, [lightCall, lockCall, { domain: 'scene', service: 'turn_on', entityId: scene.entityId }])
  const sensorCheck = await node.evaluateSensors(checkedAt)
  assert.deepEqual(sensorCheck.entities, entities)
  assert.deepEqual(published, sensorCheck.alerts)
  assert.deepEqual(published.map(alert => alert.severity), ['critical', 'warn'])

  node.disconnect()
  assert.deepEqual(gateway.listConnectedDevices(), [])
  assert.equal(await node.connect(), true)
  assert.equal(gateway.revokeDevice(device.deviceId), true)
  assert.equal(node.getStatus().connected, false)
  assert.equal(await node.connect(), false)
})

test('disconnect aborts a smart home service call and discards its late result', async t => {
  const requests: AbortSignal[] = []
  const frames: DeviceGatewayFrame[] = []
  let receive!: (frame: DeviceGatewayFrame) => void
  const node = createSmartHomeBridgeNode({
    ...device, agentId, token: 'fixture-token', allowedEntityIds: [lightCall.entityId],
    adapter: {
      providerName: 'Fixture',
      async listEntities() { return [] },
      async getEntityState() { return null },
      async callService(_call, options) {
        const signal = options?.signal
        assert.ok(signal)
        requests.push(signal)
        await once(signal, 'abort')
        return { ok: true }
      },
    },
    async connectTransport({ onFrame }) {
      receive = onFrame
      return {
        send(frame) {
          if (frame.type === 'auth_hello') {
            receive({ type: 'auth_ok', deviceId: device.deviceId, sessionToken: 'fixture-session', heartbeatIntervalMs: 1_000 })
          } else frames.push(frame)
        },
        close() {},
      }
    },
  })
  t.after(() => node.disconnect())
  assert.equal(await node.connect(), true)
  receive({
    type: 'invoke_tool', requestId: 'home-invocation', toolName: 'home_call_service',
    argumentsJson: JSON.stringify(lightCall), timeoutMs: 5_000,
  })
  const signal = requests[0]
  assert.ok(signal)
  assert.equal(signal.aborted, false)

  node.disconnect()
  assert.equal(signal.aborted, true)
  assert.equal(await node.connect(), true)
  await setImmediate()
  assert.deepEqual(frames, [])
})

test('smart home bridge CLI prints help without credentials or build output', () => {
  const help = spawnSync(process.execPath, ['scripts/run-smarthome-bridge.mjs', '--help'], { encoding: 'utf8', timeout: 5000 })
  assert.ifError(help.error)
  assert.equal(help.status, 0, help.stderr)
  for (const flag of ['--url', '--device-id', '--token-env', '--ha-url', '--ha-token-env', '--name', '--allowed-entities', '--security-switches']) {
    assert.ok(help.stdout.includes(flag))
  }
})
