import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { KernelToolContext, KernelToolDefinition, KernelToolExecutionResult } from '../../../../plugin-sdk/contracts/agentKernel.js'
import type {
  ActionRiskPolicy, DeviceInteractiveInboundFrame, DeviceNodeGateway, DeviceGatewayFrame, DeviceNodeIdentity,
  DevicePlatformKind, DeviceToolDescriptor, DeviceTransportConnection, KnownDeviceSummary,
} from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type { DeviceRegistryStore } from '../../../contracts/deviceOta.js'
import type { RemoteOpsStore } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { createDefaultActionRiskPolicy } from '../../../contracts/modules/devices/domain/actionRiskPolicy.js'
import { buildDeviceKernelToolName, parseDeviceGatewayFrame, validateDeviceId } from '../../../../plugin-sdk/modules/devices/domain/deviceProtocol.js'

interface DeviceCredential {
  readonly metadata: Pick<DeviceNodeIdentity, 'deviceId' | 'name' | 'platform' | 'ownerUserId'>
  readonly tokenHash: Buffer
  previousTokenHash?: Buffer | undefined
  previousTokenExpiresAt?: number | undefined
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

type InteractiveFrameListener = (device: DeviceNodeIdentity, frame: DeviceInteractiveInboundFrame) => void | Promise<void>

const platforms: ReadonlySet<DevicePlatformKind> = new Set([
  'linux_server', 'nas', 'windows_pc', 'macos_pc', 'android', 'ios', 'smart_home', 'custom',
])
const tokenHash = (token: string) => createHash('sha256').update(token).digest()
const newToken = () => randomBytes(32).toString('hex')
const unknownResult = (content: string): KernelToolExecutionResult => ({ status: 'unknown', content })
const failedResult = (content: string): KernelToolExecutionResult => ({ status: 'failed', content })

function cleanDeviceDescription(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()
}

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

export interface DeviceNodeGatewayOptions {
  riskPolicy?: ActionRiskPolicy
  heartbeatIntervalMs?: number
  defaultInvokeTimeoutMs?: number
  now?: () => number
  registryStore?: DeviceRegistryStore
  remoteOps?: RemoteOpsStore
  readonly onDeviceDisconnected?: (deviceId: string, reason?: string) => void
}

const sessionTokenGraceMs = 5 * 60_000

export function createDeviceNodeGateway(options?: DeviceNodeGatewayOptions): DeviceNodeGateway & Required<Pick<DeviceNodeGateway, 'listKnownDevices' | 'sendToDevice' | 'onInteractiveFrame'>> {
  const riskPolicy = options?.riskPolicy ?? createDefaultActionRiskPolicy()
  const now = options?.now ?? Date.now
  const registryStore = options?.registryStore
  const heartbeatIntervalMs = positiveMilliseconds(options?.heartbeatIntervalMs ?? 30_000, 'heartbeat interval')
  const invokeTimeoutMs = positiveMilliseconds(options?.defaultInvokeTimeoutMs ?? 30_000, 'invocation timeout')
  if (invokeTimeoutMs > 120_000) throw new TypeError('Invalid invocation timeout')

  const pairing = new Map<string, PairingCredential>()
  const sessions = new Map<string, DeviceCredential>()
  const connected = new Map<string, ConnectedDevice>()
  const interactiveListeners = new Set<InteractiveFrameListener>()

  for (const { deviceId, name, platform, ownerUserId, sessionTokenHashHex } of registryStore?.listActive() ?? []) {
    if (!/^[0-9a-f]{64}$/iu.test(sessionTokenHashHex)) continue
    sessions.set(deviceId, {
      metadata: { deviceId, name, platform, ownerUserId },
      tokenHash: Buffer.from(sessionTokenHashHex, 'hex'),
    })
  }

  function listConnectedDevices(): readonly DeviceNodeIdentity[] {
    return [...connected.values()].filter(device => device.authenticated).map(device => device.identity)
  }

  const settleDisconnected = (device: ConnectedDevice) => {
    for (const settle of device.pending.values()) {
      settle(unknownResult('Device disconnected before the tool result was received'))
    }
  }

  const notifyDeviceDisconnected = (deviceId: string, reason: string) => {
    try { options?.onDeviceDisconnected?.(deviceId, reason) } catch { /* Observer failures do not affect cleanup. */ }
  }

  const disconnectDevice = (deviceId: string, reason = 'device_disconnected') => {
    const device = connected.get(deviceId)
    if (!device) return
    connected.delete(deviceId)
    settleDisconnected(device)
    notifyDeviceDisconnected(deviceId, reason)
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
    if (context.targetDeviceId !== undefined && context.targetDeviceId !== deviceId) {
      return Promise.resolve(failedResult('Device does not match the task target'))
    }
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
          const args = { ...input }
          // Never grant authority from a model field, including on older nodes.
          if (tool.name.startsWith('pc_')) {
            delete args.sensitiveReadApproved
            delete args.approvedReadPath
            delete args.leaseWorkingDir
            delete args.approvalId
            delete args.approvedByLeaseId
          }
          argumentsJson = JSON.stringify(args)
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
        let authority: { sensitiveReadApproved?: true; approvedReadPath?: string; leaseWorkingDir?: string } = {}
        if (tool.name.startsWith('pc_')) {
          try {
            // Re-read the exact lease after all async authority checks and immediately before dispatch.
            const lease = context.currentTaskLease?.()
            const decision = riskPolicy.evaluate({
              trustDomain: context.trustDomain, scope: context.scope, deviceTool: true, deviceId,
              toolName: buildDeviceKernelToolName(deviceId, tool.name), deviceToolName: tool.name,
              ownerUserId: device.identity.ownerUserId, input: JSON.parse(argumentsJson), now: now(),
              ...(context.taskId ? { taskId: context.taskId } : {}),
              ...(context.parentTaskId === undefined ? {} : { parentTaskId: context.parentTaskId }),
              ...(context.executionSubject === undefined ? {} : { executionSubject: context.executionSubject }),
              ...(context.workspaceId === undefined ? {} : { workspaceId: context.workspaceId }),
              ...(context.leaseGeneration === undefined ? {} : { leaseGeneration: context.leaseGeneration }),
              ...(lease ? { taskLeases: [lease] } : {}),
              ...(tool.declaredRiskTier ? { declaredRiskTier: tool.declaredRiskTier } : {}),
              ...(tool.readOnly === undefined ? {} : { readOnly: tool.readOnly }),
              ...(tool.reversible === undefined ? {} : { reversible: tool.reversible }),
            })
            if (!decision.allowed) return settle(failedResult('Device action denied'))
            if (context.currentTaskLease) {
              if (!lease || decision.requiresApproval || decision.approvedByLeaseId !== lease.id) {
                return settle(failedResult('LEASE_SCOPE_APPROVAL_REQUIRED: Task lease revoked, expired or out of scope.'))
              }
              authority = { leaseWorkingDir: lease.workingDir }
            } else if (decision.requiresApproval || decision.riskTier === 'L2_CONFIRM_REQUIRED' || context.approvedReadPath) {
              if (!context.approvalId) return settle(failedResult('Owner approval required for this PC action'))
              if (tool.readOnly || tool.name === 'pc_open_target') {
                authority = { sensitiveReadApproved: true, ...(context.approvedReadPath ? { approvedReadPath: context.approvedReadPath } : {}) }
              }
            }
          } catch {
            return settle(failedResult('Could not verify PC action authority'))
          }
        }
        try {
          await device.transport.send({ type: 'invoke_tool', requestId, toolName: tool.name, argumentsJson, timeoutMs, ...authority })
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
      const matchedSession = session && (
        timingSafeEqual(session.tokenHash, presentedHash) ||
        !connected.has(deviceId) &&
        session.previousTokenExpiresAt !== undefined && session.previousTokenExpiresAt > at &&
        session.previousTokenHash !== undefined && timingSafeEqual(session.previousTokenHash, presentedHash)
      ) ? session : undefined
      const credential = matchedTicket ?? matchedSession
      if (!credential) return rejectAuthentication(transport, 'invalid_device_credentials', 'Device credentials are invalid or expired')

      const sessionToken = newToken()
      const sessionTokenHash = tokenHash(sessionToken)
      const identity: DeviceNodeIdentity = Object.freeze({
        ...credential.metadata, version: frame.version, connectedAt: at, lastHeartbeatAt: at,
        capabilities: Object.freeze(frame.capabilities),
      })
      const device: ConnectedDevice = { identity, transport, pending: new Map(), authenticated: false }
      const previous = connected.get(deviceId)
      if (matchedTicket) {
        try { options?.remoteOps?.revokeDeviceLeases(deviceId, at) } catch {
          return rejectAuthentication(transport, 'device_registry_error', 'Could not reset device authority')
        }
      }
      // Consume and rotate credentials synchronously before calling the transport.
      if (registryStore) {
        try {
          registryStore.upsert({
            ...credential.metadata,
            sessionTokenHashHex: sessionTokenHash.toString('hex'),
            version: frame.version,
            lastSeenAt: at,
            createdAt: registryStore.get(deviceId)?.createdAt ?? at,
            updatedAt: at,
            revokedAt: null,
          })
        } catch {
          return rejectAuthentication(transport, 'device_registry_error', 'Device session could not be saved')
        }
      }
      if (matchedTicket) pairing.delete(deviceId)
      sessions.set(deviceId, {
        metadata: credential.metadata,
        tokenHash: sessionTokenHash,
        ...(matchedTicket || !session ? {} : {
          previousTokenHash: session.tokenHash,
          previousTokenExpiresAt: at + sessionTokenGraceMs,
        }),
      })
      connected.set(deviceId, device)
      if (previous) {
        settleDisconnected(previous)
        notifyDeviceDisconnected(deviceId, 'device_connection_superseded')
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
      const session = sessions.get(deviceId)
      if (session) {
        session.previousTokenHash = undefined
        session.previousTokenExpiresAt = undefined
      }
      const frame = parseDeviceGatewayFrame(incoming)
      switch (frame.type) {
        case 'heartbeat_ping':
        case 'heartbeat_pong': {
          const lastHeartbeatAt = timestamp(at)
          registryStore?.updateLastSeen(deviceId, device.identity.version, lastHeartbeatAt)
          device.identity = Object.freeze({ ...device.identity, lastHeartbeatAt })
          if (frame.type === 'heartbeat_ping') {
            const reply = async () => {
              try { await device.transport.send({ type: 'heartbeat_pong', ts: at }) }
              catch { if (connected.get(deviceId) === device) disconnectDevice(deviceId, 'heartbeat_transport_error') }
            }
            void reply()
          }
          break
        }
        case 'register_capabilities':
          device.identity = Object.freeze({ ...device.identity, capabilities: Object.freeze(frame.capabilities) })
          break
        case 'tool_result':
          device.pending.get(frame.requestId)?.({ status: frame.status, content: frame.content })
          break
        case 'client_prompt':
        case 'approval_decision':
        case 'companion_sync':
        case 'companion_request_history':
        case 'companion_set_session':
        case 'companion_presence':
        case 'task_submit':
        case 'update_status': {
          const { identity } = device
          void Promise.allSettled([...interactiveListeners].map(async listener => listener(identity, frame)))
          break
        }
      }
    },

    disconnectDevice,

    revokeDevice(deviceId, reason = 'device_revoked') {
      options?.remoteOps?.revokeDeviceLeases(deviceId, now())
      const persistedRevoked = registryStore?.markRevoked(deviceId, now()) ?? false
      const ticketRemoved = pairing.delete(deviceId)
      const sessionRemoved = sessions.delete(deviceId)
      const device = connected.get(deviceId)
      if (!device) return ticketRemoved || sessionRemoved || persistedRevoked
      connected.delete(deviceId)
      settleDisconnected(device)
      notifyDeviceDisconnected(deviceId, reason)
      try {
        void Promise.resolve(device.transport.send({ type: 'revoke', reason })).catch(() => {})
      } catch { /* Close the transport even if notification fails. */ }
      void closeTransport(device.transport, reason)
      return true
    },

    listConnectedDevices,

    listKnownDevices(ownerUserId) {
      const devices = new Map<string, KnownDeviceSummary>()
      for (const identity of listConnectedDevices()) {
        if (ownerUserId !== undefined && identity.ownerUserId !== ownerUserId) continue
        devices.set(identity.deviceId, { ...identity, online: true, lastSeenAt: identity.lastHeartbeatAt })
      }
      for (const record of registryStore?.listActive(ownerUserId) ?? []) {
        const { deviceId, name, platform, ownerUserId, version, lastSeenAt } = record
        if (devices.has(deviceId)) continue
        devices.set(deviceId, {
          deviceId, name, platform, ownerUserId, version, lastSeenAt,
          online: false, capabilities: [], connectedAt: null, lastHeartbeatAt: null,
        })
      }
      return [...devices.values()]
    },

    async sendToDevice(deviceId, frame) {
      const device = connected.get(deviceId)
      if (!device?.authenticated) return false
      try {
        await device.transport.send(frame)
        return true
      } catch {
        return false
      }
    },

    onInteractiveFrame(listener) {
      interactiveListeners.add(listener)
      return () => { interactiveListeners.delete(listener) }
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

    projectKernelTools({ ownerUserId, targetDeviceId }) {
      const tools: KernelToolDefinition[] = []
      for (const device of connected.values()) {
        const { deviceId, name: deviceName, platform, capabilities } = device.identity
        if (!device.authenticated || device.identity.ownerUserId !== ownerUserId) continue
        if (targetDeviceId !== undefined && deviceId !== targetDeviceId) continue
        const displayName = cleanDeviceDescription(deviceName) || deviceId
        const prefix = `[设备: ${displayName} (${deviceId}, ${platform})]`
        for (const capability of capabilities) {
          const name = buildDeviceKernelToolName(deviceId, capability.name)
          const decision = riskPolicy.evaluate({
            trustDomain: 'owner',
            scope: { trustDomain: 'owner', agentId: 'device-gateway', scopeKind: 'device', scopeId: deviceId },
            toolName: name,
            deviceToolName: capability.name, deviceId, ownerUserId,
            deviceTool: true,
            ...(capability.declaredRiskTier === undefined ? {} : { declaredRiskTier: capability.declaredRiskTier }),
            ...(capability.readOnly === undefined ? {} : { readOnly: capability.readOnly }),
            ...(capability.reversible === undefined ? {} : { reversible: capability.reversible }),
          })
          if (!decision.allowed) continue
          const description = cleanDeviceDescription(capability.description)
          tools.push({
            name,
            description: description.startsWith('[设备:') ? description : `${prefix} ${description}`.trimEnd(),
            parameters: capability.parameters,
            riskTier: decision.requiresApproval ? 'L2_CONFIRM_REQUIRED' : decision.riskTier,
            deviceTool: true,
            deviceId,
            ownerUserId, deviceName: displayName, deviceToolName: capability.name,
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
