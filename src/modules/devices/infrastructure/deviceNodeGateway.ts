import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { KernelToolContext, KernelToolDefinition, KernelToolExecutionResult } from '../../../contracts/agentKernel.js'
import type {
  ActionRiskPolicy, DeviceNodeGateway, DeviceGatewayFrame, DeviceNodeIdentity, DevicePlatformKind,
  DeviceToolDescriptor, DeviceTransportConnection,
} from '../../../contracts/deviceGateway.js'
import { createDefaultActionRiskPolicy } from '../domain/actionRiskPolicy.js'
import { buildDeviceKernelToolName, parseDeviceGatewayFrame, validateDeviceId } from '../domain/deviceProtocol.js'

interface DeviceCredential {
  readonly metadata: Pick<DeviceNodeIdentity, 'deviceId' | 'name' | 'platform' | 'ownerUserId'>
  readonly tokenHash: Buffer
}

interface PairingCredential extends DeviceCredential {
  readonly expiresAt: number
}

interface ConnectedDevice {
  identity: DeviceNodeIdentity
  authenticated: boolean
  readonly transport: DeviceTransportConnection
  readonly pending: Map<string, (result: KernelToolExecutionResult) => void>
}

const platforms: ReadonlySet<DevicePlatformKind> = new Set([
  'linux_server', 'nas', 'windows_pc', 'macos_pc', 'android', 'ios', 'smart_home', 'custom',
])
const tokenHash = (token: string) => createHash('sha256').update(token).digest()
const newToken = () => randomBytes(32).toString('hex')
const unknownResult = (content: string): KernelToolExecutionResult => ({ status: 'unknown', content })
const failedResult = (content: string): KernelToolExecutionResult => ({ status: 'failed', content })

function pairingText(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

function positiveMilliseconds(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`Invalid ${label}`)
  return value
}

function timestamp(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid gateway timestamp')
  return value
}

async function closeTransport(transport: DeviceTransportConnection, reason: string): Promise<void> {
  try { await transport.close(reason) } catch { /* Transport cleanup is best effort. */ }
}

export function createDeviceNodeGateway(options?: {
  riskPolicy?: ActionRiskPolicy
  heartbeatIntervalMs?: number
  defaultInvokeTimeoutMs?: number
  now?: () => number
}): DeviceNodeGateway {
  const riskPolicy = options?.riskPolicy ?? createDefaultActionRiskPolicy()
  const now = options?.now ?? Date.now
  const heartbeatIntervalMs = positiveMilliseconds(options?.heartbeatIntervalMs ?? 30_000, 'heartbeat interval')
  const invokeTimeoutMs = positiveMilliseconds(options?.defaultInvokeTimeoutMs ?? 30_000, 'invocation timeout')
  if (invokeTimeoutMs > 120_000) throw new TypeError('Invalid invocation timeout')

  const pairing = new Map<string, PairingCredential>()
  const sessions = new Map<string, DeviceCredential>()
  const connected = new Map<string, ConnectedDevice>()

  const settleDisconnected = (device: ConnectedDevice) => {
    for (const settle of device.pending.values()) {
      settle(unknownResult('Device disconnected before the tool result was received'))
    }
  }

  const disconnectDevice = (deviceId: string, reason = 'device_disconnected') => {
    const device = connected.get(deviceId)
    if (!device) return
    connected.delete(deviceId)
    settleDisconnected(device)
    void closeTransport(device.transport, reason)
  }

  const rejectAuthentication = async (transport: DeviceTransportConnection, code: string, message: string) => {
    try { await transport.send({ type: 'auth_error', code, message }) } catch { /* The rejection still applies. */ }
    return { ok: false, code, message } as const
  }

  function invoke(
    device: ConnectedDevice,
    tool: DeviceToolDescriptor,
    input: Record<string, unknown>,
    context: KernelToolContext,
  ): Promise<KernelToolExecutionResult> {
    if (context.trustDomain !== 'owner' || context.scope.trustDomain !== 'owner') {
      return Promise.resolve(failedResult('Device tools require owner authority'))
    }
    const { signal } = context
    const { deviceId } = device.identity
    if (connected.get(deviceId) !== device || !device.identity.capabilities.includes(tool)) {
      return Promise.resolve(unknownResult('The projected device connection or capability has changed'))
    }
    const requestId = randomUUID()
    const timeoutMs = tool.timeoutMs ?? invokeTimeoutMs
    return new Promise(resolve => {
      const settle = (result: KernelToolExecutionResult) => {
        if (!device.pending.delete(requestId)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        resolve(result)
      }
      const abort = () => settle(unknownResult('Device invocation was cancelled'))
      const timer = setTimeout(() => settle(unknownResult('Timed out waiting for the device tool result')), timeoutMs)
      device.pending.set(requestId, settle)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) {
        abort()
        return
      }

      const dispatch = async () => {
        let argumentsJson: string
        try {
          if (context.isCurrent() !== true) return settle(failedResult('Device invocation authority has expired'))
          argumentsJson = JSON.stringify(input)
          if (typeof argumentsJson !== 'string') return settle(failedResult('Invalid device tool arguments'))
          await context.ensureCurrent()
          if (!device.pending.has(requestId)) return
          if (context.isCurrent() !== true) return settle(failedResult('Device invocation authority has expired'))
        } catch {
          return settle(failedResult('Device invocation could not be authorized or encoded'))
        }
        if (!device.pending.has(requestId)) return
        if (!device.identity.capabilities.includes(tool)) {
          return settle(unknownResult('The projected device capability has changed'))
        }
        try {
          await device.transport.send({ type: 'invoke_tool', requestId, toolName: tool.name, argumentsJson, timeoutMs })
        } catch {
          settle(unknownResult('Device transport failed before the tool result was received'))
        }
      }
      void dispatch()
    })
  }

  return {
    issuePairingTicket(request) {
      const deviceId = validateDeviceId(request.deviceId)
      const name = pairingText(request.name, 'device name')
      const ownerUserId = pairingText(request.ownerUserId, 'device owner ID')
      if (!platforms.has(request.platform)) throw new TypeError('Invalid device platform')
      const ttlMs = positiveMilliseconds(request.ttlMs ?? 5 * 60_000, 'pairing TTL')
      const expiresAt = timestamp(timestamp(request.now ?? now()) + ttlMs)
      const token = newToken()
      pairing.set(deviceId, { metadata: { deviceId, name, platform: request.platform, ownerUserId }, expiresAt, tokenHash: tokenHash(token) })
      return { deviceId, token, expiresAt }
    },

    async authenticateConnection(hello, transport, at = now()) {
      let frame: DeviceGatewayFrame
      try { frame = parseDeviceGatewayFrame(hello) } catch {
        return rejectAuthentication(transport, 'invalid_auth_hello', 'Invalid device authentication frame')
      }
      if (frame.type !== 'auth_hello') {
        return rejectAuthentication(transport, 'invalid_auth_hello', 'Invalid device authentication frame')
      }
      timestamp(at)
      const { deviceId } = frame
      const ticket = pairing.get(deviceId)
      const session = sessions.get(deviceId)
      const presentedHash = tokenHash(frame.token)
      const matchedTicket = ticket && ticket.expiresAt > at && timingSafeEqual(ticket.tokenHash, presentedHash) ? ticket : undefined
      const credential = matchedTicket ?? (session && timingSafeEqual(session.tokenHash, presentedHash) ? session : undefined)
      if (!credential) return rejectAuthentication(transport, 'invalid_device_credentials', 'Device credentials are invalid or expired')

      const sessionToken = newToken()
      const identity: DeviceNodeIdentity = Object.freeze({
        ...credential.metadata, version: frame.version, connectedAt: at, lastHeartbeatAt: at,
        capabilities: Object.freeze(frame.capabilities),
      })
      const device: ConnectedDevice = { identity, transport, pending: new Map(), authenticated: false }
      const previous = connected.get(deviceId)
      // Consume and rotate credentials synchronously before calling the transport.
      if (matchedTicket) pairing.delete(deviceId)
      sessions.set(deviceId, { metadata: credential.metadata, tokenHash: tokenHash(sessionToken) })
      connected.set(deviceId, device)
      if (previous) {
        settleDisconnected(previous)
        if (previous.transport !== transport) void closeTransport(previous.transport, 'device_connection_superseded')
      }
      if (connected.get(deviceId) === device) {
        try {
          await transport.send({ type: 'auth_ok', deviceId, sessionToken, heartbeatIntervalMs })
        } catch {
          if (connected.get(deviceId) === device) disconnectDevice(deviceId, 'authentication_transport_error')
          return { ok: false, code: 'transport_error', message: 'Device authentication response could not be delivered' }
        }
      }
      if (connected.get(deviceId) !== device) {
        return { ok: false, code: 'connection_closed', message: 'Device connection closed during authentication' }
      }
      device.authenticated = true
      return { ok: true, device: identity, sessionToken }
    },

    handleDeviceFrame(deviceId, incoming, at = now()) {
      const device = connected.get(deviceId)
      if (!device?.authenticated) return
      const frame = parseDeviceGatewayFrame(incoming)
      switch (frame.type) {
        case 'heartbeat_ping':
        case 'heartbeat_pong':
          device.identity = Object.freeze({ ...device.identity, lastHeartbeatAt: timestamp(at) })
          if (frame.type === 'heartbeat_ping') {
            const reply = async () => {
              try { await device.transport.send({ type: 'heartbeat_pong', ts: at }) }
              catch { if (connected.get(deviceId) === device) disconnectDevice(deviceId, 'heartbeat_transport_error') }
            }
            void reply()
          }
          break
        case 'register_capabilities':
          device.identity = Object.freeze({ ...device.identity, capabilities: Object.freeze(frame.capabilities) })
          break
        case 'tool_result':
          device.pending.get(frame.requestId)?.({ status: frame.status, content: frame.content })
          break
      }
    },

    disconnectDevice,

    revokeDevice(deviceId, reason = 'device_revoked') {
      const ticketRemoved = pairing.delete(deviceId)
      const sessionRemoved = sessions.delete(deviceId)
      const device = connected.get(deviceId)
      if (!device) return ticketRemoved || sessionRemoved
      connected.delete(deviceId)
      settleDisconnected(device)
      try {
        void Promise.resolve(device.transport.send({ type: 'revoke', reason })).catch(() => {})
      } catch { /* Close the transport even if notification fails. */ }
      void closeTransport(device.transport, reason)
      return true
    },

    listConnectedDevices() {
      return [...connected.values()].filter(device => device.authenticated).map(device => device.identity)
    },

    reapStaleDevices(at, maxSilentMs = 90_000) {
      timestamp(at)
      for (const [deviceId, ticket] of pairing) {
        if (ticket.expiresAt <= at) pairing.delete(deviceId)
      }
      const reaped: string[] = []
      for (const [deviceId, device] of [...connected]) {
        if (at - device.identity.lastHeartbeatAt > maxSilentMs && connected.get(deviceId) === device) {
          disconnectDevice(deviceId, 'heartbeat_timeout')
          reaped.push(deviceId)
        }
      }
      return reaped
    },

    projectKernelTools({ ownerUserId }) {
      const tools: KernelToolDefinition[] = []
      for (const device of connected.values()) {
        const { deviceId, capabilities } = device.identity
        if (!device.authenticated || device.identity.ownerUserId !== ownerUserId) continue
        for (const capability of capabilities) {
          const name = buildDeviceKernelToolName(deviceId, capability.name)
          const decision = riskPolicy.evaluate({
            trustDomain: 'owner',
            scope: { trustDomain: 'owner', agentId: 'device-gateway', scopeKind: 'device', scopeId: deviceId },
            toolName: name,
            deviceTool: true,
            ...(capability.declaredRiskTier === undefined ? {} : { declaredRiskTier: capability.declaredRiskTier }),
            ...(capability.readOnly === undefined ? {} : { readOnly: capability.readOnly }),
            ...(capability.reversible === undefined ? {} : { reversible: capability.reversible }),
          })
          if (!decision.allowed) continue
          tools.push({
            name,
            description: capability.description,
            parameters: capability.parameters,
            riskTier: decision.requiresApproval ? 'L2_CONFIRM_REQUIRED' : decision.riskTier,
            deviceTool: true,
            deviceId,
            ...(capability.readOnly === undefined ? {} : { readOnly: capability.readOnly }),
            ...(capability.reversible === undefined ? {} : { reversible: capability.reversible }),
            timeoutMs: capability.timeoutMs ?? invokeTimeoutMs,
            execute: (input, context) => invoke(device, capability, input, context),
          })
        }
      }
      return tools
    },
  }
}
