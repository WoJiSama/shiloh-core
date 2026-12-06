import type { DeviceGatewayFrame, DeviceNodeGateway, DevicePlatformKind, DeviceTransportConnection } from '../../../contracts/deviceGateway.js'
import {
  parseDeviceGatewayFrame, readDeviceFrameIdentifier, readDeviceFrameInteger, validateDeviceId,
} from '../domain/deviceProtocol.js'

type SocketLike = {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: any) => void): void
}
type CompanionState = Extract<DeviceGatewayFrame, { type: 'companion_state' }>

const devicePlatforms = [
  'linux_server', 'nas', 'windows_pc', 'macos_pc', 'android', 'ios', 'smart_home', 'custom',
] as const satisfies readonly DevicePlatformKind[]

function decodeFrame(data: unknown): unknown {
  if (typeof data !== 'string') throw new TypeError('Device frames must use WebSocket text messages')
  return JSON.parse(data) as unknown
}

function readFrameRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid gateway frame object')
  return value as Record<string, unknown>
}

function readFrameArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Invalid gateway frame array')
  return value
}

function readFrameText(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new TypeError(`Invalid ${label}`)
  return value
}

function checkFields(fields: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (!required.every(key => Object.hasOwn(fields, key)) ||
      Object.keys(fields).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new TypeError('Invalid gateway frame fields')
  }
}

function readIdentifier(value: unknown, label: string, maxLength = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

function readOtaRelease(fields: Record<string, unknown>) {
  const { targetVersion, releaseId, sha256, downloadPath, sizeBytes } = fields
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) throw new TypeError('Invalid OTA SHA-256')
  if (typeof downloadPath !== 'string' || !downloadPath.startsWith('/')) throw new TypeError('Invalid OTA download path')
  return {
    targetVersion: readDeviceFrameIdentifier(targetVersion, 'target version'),
    releaseId: readDeviceFrameIdentifier(releaseId, 'release ID'),
    sha256,
    downloadPath,
    sizeBytes: readDeviceFrameInteger(sizeBytes, 'OTA size', 1),
  }
}

function readTaskStatus(status: unknown): CompanionState['recentTasks'][number]['status'] {
  if (status !== 'queued' && status !== 'running' && status !== 'awaiting_approval' && status !== 'completed' && status !== 'failed') {
    throw new TypeError('Invalid device task status')
  }
  return status
}

function readReplyApproval(value: unknown) {
  const fields = readFrameRecord(value)
  checkFields(fields, ['id', 'title'], ['summary'])
  return {
    id: readDeviceFrameIdentifier(fields.id, 'commitment ID'),
    title: readFrameText(fields.title, 'approval title'),
    ...(fields.summary === undefined ? {} : { summary: readFrameText(fields.summary, 'approval summary') }),
  }
}

function readCompanionDevice(value: unknown): CompanionState['devices'][number] {
  const fields = readFrameRecord(value)
  checkFields(fields, ['deviceId', 'name', 'platform', 'online', 'version', 'capabilitiesCount'])
  const { online } = fields
  const platform = devicePlatforms.find(candidate => candidate === fields.platform)
  if (typeof online !== 'boolean' || platform === undefined) throw new TypeError('Invalid companion device')
  return {
    deviceId: validateDeviceId(fields.deviceId),
    name: readFrameText(fields.name, 'device name'),
    platform,
    online,
    version: readFrameText(fields.version, 'device version'),
    capabilitiesCount: readDeviceFrameInteger(fields.capabilitiesCount, 'device capability count'),
  }
}

function readCompanionApproval(value: unknown): CompanionState['pendingApprovals'][number] {
  const fields = readFrameRecord(value)
  checkFields(fields, ['id', 'title', 'riskTier', 'createdAt'])
  const { riskTier } = fields
  if (riskTier !== 'L0_READ' && riskTier !== 'L1_SAFE_WRITE' && riskTier !== 'L2_CONFIRM_REQUIRED') {
    throw new TypeError('Invalid approval risk tier')
  }
  return {
    id: readDeviceFrameIdentifier(fields.id, 'commitment ID'),
    title: readFrameText(fields.title, 'approval title'),
    riskTier,
    createdAt: readDeviceFrameInteger(fields.createdAt, 'approval creation timestamp'),
  }
}

function readCompanionTask(value: unknown): CompanionState['recentTasks'][number] {
  const fields = readFrameRecord(value)
  checkFields(fields, ['taskId', 'title', 'targetDeviceId', 'status', 'updatedAt'], ['summary'])
  return {
    taskId: readDeviceFrameIdentifier(fields.taskId, 'task ID'),
    title: readFrameText(fields.title, 'task title'),
    targetDeviceId: validateDeviceId(fields.targetDeviceId),
    status: readTaskStatus(fields.status),
    ...(fields.summary === undefined ? {} : { summary: readFrameText(fields.summary, 'task summary') }),
    updatedAt: readDeviceFrameInteger(fields.updatedAt, 'task timestamp'),
  }
}

function parseGatewayFrame(data: unknown): DeviceGatewayFrame {
  const fields = readFrameRecord(decodeFrame(data))
  switch (fields.type) {
    case 'heartbeat_ping':
    case 'heartbeat_pong':
      return parseDeviceGatewayFrame(fields)
    case 'auth_ok': {
      checkFields(fields, ['type', 'deviceId', 'sessionToken', 'heartbeatIntervalMs'])
      const { deviceId, sessionToken, heartbeatIntervalMs } = fields
      if (typeof deviceId !== 'string' || typeof heartbeatIntervalMs !== 'number' ||
          !Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) {
        throw new TypeError('Invalid authentication response')
      }
      return {
        type: fields.type,
        deviceId: validateDeviceId(deviceId),
        sessionToken: readIdentifier(sessionToken, 'session token'),
        heartbeatIntervalMs,
      }
    }
    case 'auth_error':
      checkFields(fields, ['type', 'code', 'message'])
      if (typeof fields.message !== 'string') throw new TypeError('Invalid authentication error')
      return { type: fields.type, code: readIdentifier(fields.code, 'error code'), message: fields.message }
    case 'revoke':
      checkFields(fields, ['type', 'reason'])
      if (typeof fields.reason !== 'string') throw new TypeError('Invalid revocation')
      return { type: fields.type, reason: fields.reason }
    case 'invoke_tool': {
      checkFields(fields, ['type', 'requestId', 'toolName', 'argumentsJson', 'timeoutMs'])
      const { requestId, toolName, argumentsJson, timeoutMs } = fields
      if (typeof argumentsJson !== 'string' || typeof timeoutMs !== 'number' ||
          !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
        throw new TypeError('Invalid invocation frame')
      }
      return {
        type: fields.type,
        requestId: readIdentifier(requestId, 'request ID', 128),
        toolName: readIdentifier(toolName, 'tool name', 64),
        argumentsJson,
        timeoutMs,
      }
    }
    case 'client_reply': {
      checkFields(fields, ['type', 'requestId', 'status', 'reply', 'ts'], ['personaName', 'taskId', 'pendingApprovals'])
      const { status, personaName, taskId, pendingApprovals } = fields
      if (status !== 'completed' && status !== 'awaiting_approval' && status !== 'failed') throw new TypeError('Invalid client reply status')
      return {
        type: fields.type,
        requestId: readDeviceFrameIdentifier(fields.requestId, 'device request ID'),
        status,
        reply: readFrameText(fields.reply, 'client reply'),
        ...(personaName === undefined ? {} : { personaName: readFrameText(personaName, 'persona name') }),
        ...(taskId === undefined ? {} : { taskId: readDeviceFrameIdentifier(taskId, 'task ID') }),
        ...(pendingApprovals === undefined ? {} : { pendingApprovals: readFrameArray(pendingApprovals).map(readReplyApproval) }),
        ts: readDeviceFrameInteger(fields.ts, 'client reply timestamp'),
      }
    }
    case 'companion_state': {
      checkFields(fields, ['type', 'personaName', 'devices', 'pendingApprovals', 'recentTasks', 'ts'], ['requestId'])
      return {
        type: fields.type,
        ...(fields.requestId === undefined ? {} : { requestId: readDeviceFrameIdentifier(fields.requestId, 'device request ID') }),
        personaName: readFrameText(fields.personaName, 'persona name'),
        devices: readFrameArray(fields.devices).map(readCompanionDevice),
        pendingApprovals: readFrameArray(fields.pendingApprovals).map(readCompanionApproval),
        recentTasks: readFrameArray(fields.recentTasks).map(readCompanionTask),
        ts: readDeviceFrameInteger(fields.ts, 'companion state timestamp'),
      }
    }
    case 'ui_notify': {
      checkFields(fields, ['type', 'notificationId', 'title', 'message', 'severity'], ['mood', 'ttlMs'])
      const { notificationId, title, message, severity, mood, ttlMs } = fields
      if (typeof title !== 'string' || typeof message !== 'string' ||
          severity !== 'info' && severity !== 'warn' && severity !== 'critical') {
        throw new TypeError('Invalid device notification')
      }
      if (mood !== undefined && mood !== 'neutral' && mood !== 'happy' && mood !== 'busy' && mood !== 'alert') {
        throw new TypeError('Invalid notification mood')
      }
      return {
        type: fields.type,
        notificationId: readDeviceFrameIdentifier(notificationId, 'notification ID'),
        title,
        message,
        severity,
        ...(mood === undefined ? {} : { mood }),
        ...(ttlMs === undefined ? {} : { ttlMs: readDeviceFrameInteger(ttlMs, 'notification TTL') }),
      }
    }
    case 'task_progress': {
      checkFields(fields, ['type', 'taskId', 'status', 'summary', 'updatedAt'], ['targetDeviceId', 'sourceDeviceId'])
      const { taskId, status, summary, targetDeviceId, sourceDeviceId, updatedAt } = fields
      return {
        type: fields.type,
        taskId: readDeviceFrameIdentifier(taskId, 'task ID'),
        status: readTaskStatus(status),
        summary: readFrameText(summary, 'device task summary'),
        ...(targetDeviceId === undefined ? {} : { targetDeviceId: validateDeviceId(targetDeviceId) }),
        ...(sourceDeviceId === undefined ? {} : { sourceDeviceId: validateDeviceId(sourceDeviceId) }),
        updatedAt: readDeviceFrameInteger(updatedAt, 'task timestamp'),
      }
    }
    case 'presence_hint': {
      checkFields(fields, ['type', 'state', 'ts'], ['detail'])
      const { state, detail, ts } = fields
      if (state !== 'idle' && state !== 'listening' && state !== 'thinking' && state !== 'working' && state !== 'alert') {
        throw new TypeError('Invalid device presence state')
      }
      if (detail !== undefined && typeof detail !== 'string') throw new TypeError('Invalid device presence detail')
      return {
        type: fields.type,
        state,
        ...(detail === undefined ? {} : { detail }),
        ts: readDeviceFrameInteger(ts, 'presence timestamp'),
      }
    }
    case 'update_available': {
      checkFields(fields, ['type', 'targetVersion', 'releaseId', 'sha256', 'downloadPath', 'sizeBytes'], ['mandatory'])
      const { mandatory } = fields
      if (mandatory !== undefined && typeof mandatory !== 'boolean') throw new TypeError('Invalid mandatory OTA flag')
      return { type: fields.type, ...readOtaRelease(fields), ...(mandatory === undefined ? {} : { mandatory }) }
    }
    case 'update_command':
      checkFields(fields, ['type', 'updateId', 'targetVersion', 'releaseId', 'sha256', 'downloadPath', 'otaToken', 'sizeBytes'])
      return {
        type: fields.type,
        updateId: readDeviceFrameIdentifier(fields.updateId, 'update ID'),
        ...readOtaRelease(fields),
        otaToken: readDeviceFrameIdentifier(fields.otaToken, 'OTA token', 256),
      }
    default: throw new TypeError('Unsupported gateway frame type')
  }
}

function webSocketUrl(url: string): URL {
  if (!/^wss?:\/\//iu.test(url)) throw new TypeError('WebSocket URL must use ws or wss')
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new TypeError('Invalid WebSocket URL') }
  if (!parsed.hostname || parsed.hash || parsed.username || parsed.password) throw new TypeError('Invalid WebSocket URL')
  return parsed
}

function closeSocket(socket: Pick<SocketLike, 'close'>, code: number, reason?: string): void {
  const wireReason = reason && new TextEncoder().encode(reason).length <= 123 ? reason : undefined
  try { socket.close(code, wireReason) } catch { /* Socket cleanup is best effort. */ }
}

export async function createWsDeviceClientTransport(options: {
  url: string
  WebSocketImpl?: typeof WebSocket
  onFrame: (frame: DeviceGatewayFrame) => void
  onClose?: (reason?: string) => void
}): Promise<DeviceTransportConnection> {
  const url = webSocketUrl(options.url)
  const WebSocketImpl = options.WebSocketImpl ?? WebSocket
  const socket = new WebSocketImpl(url.href)
  return new Promise((resolve, reject) => {
    let opened = false
    let closed = false
    const openTimeout = setTimeout(() => finish('websocket_open_timeout', 4011), 10_000)

    function finish(reason?: string, code?: number): void {
      if (closed) return
      closed = true
      clearTimeout(openTimeout)
      if (code !== undefined) closeSocket(socket, code, reason)
      if (!opened) reject(new Error(reason ?? 'WebSocket closed before opening'))
      options.onClose?.(reason)
    }

    const connection: DeviceTransportConnection = {
      send(frame) {
        if (closed) throw new Error('WebSocket transport is closed')
        socket.send(JSON.stringify(frame))
      },
      close: reason => finish(reason, 1000),
    }
    socket.addEventListener('open', () => {
      if (closed) return
      opened = true
      clearTimeout(openTimeout)
      resolve(connection)
    })
    socket.addEventListener('message', event => {
      if (closed) return
      let frame: DeviceGatewayFrame
      try { frame = parseGatewayFrame(event.data) } catch {
        // The standard WebSocket API permits application codes from callers.
        finish('invalid_gateway_frame', 4002)
        return
      }
      try { options.onFrame(frame) } catch { finish('device_frame_handler_error', 4011) }
    })
    socket.addEventListener('error', () => finish('websocket_error', 4011))
    socket.addEventListener('close', event => finish(event.reason || 'websocket_closed'))
  })
}

export function attachWsSocketToGateway(options: {
  gateway: DeviceNodeGateway
  socket: SocketLike
  now?: () => number
}): void {
  const { gateway, socket } = options
  const now = options.now ?? Date.now
  let state: 'awaiting_hello' | 'authenticating' | 'authenticated' | 'closed' = 'awaiting_hello'
  let deviceId: string | undefined
  const earlyFrames: DeviceGatewayFrame[] = []

  function finish(reason: string, code?: number, notifyGateway = true): void {
    if (state === 'closed') return
    state = 'closed'
    earlyFrames.length = 0
    if (notifyGateway && deviceId) gateway.disconnectDevice(deviceId, reason)
    if (code !== undefined) closeSocket(socket, code, reason)
  }

  const transport: DeviceTransportConnection = {
    send(frame) {
      if (state === 'closed') throw new Error('WebSocket transport is closed')
      // Auth may close while the gateway is delivering auth_ok.
      if (frame.type === 'auth_ok') deviceId = frame.deviceId
      socket.send(JSON.stringify(frame))
    },
    close: reason => finish(reason ?? 'device_disconnected', 1000, false),
  }

  async function authenticate(hello: Extract<DeviceGatewayFrame, { type: 'auth_hello' }>): Promise<void> {
    try {
      const result = await gateway.authenticateConnection(hello, transport, now())
      if (state === 'closed') return
      if (!result.ok) {
        finish('device_authentication_rejected', 4008)
        return
      }
      deviceId = result.device.deviceId
      state = 'authenticated'
      for (const frame of earlyFrames) gateway.handleDeviceFrame(deviceId, frame, now())
      earlyFrames.length = 0
    } catch {
      finish('device_authentication_failed', 4011)
    }
  }

  socket.addEventListener('message', (event: { data: unknown }) => {
    if (state === 'closed') return
    try {
      const frame = parseDeviceGatewayFrame(decodeFrame(event.data))
      if (state === 'awaiting_hello') {
        if (frame.type !== 'auth_hello') throw new TypeError('First WebSocket frame must be auth_hello')
        state = 'authenticating'
        void authenticate(frame)
      } else if (frame.type === 'auth_hello' || !deviceId) {
        throw new TypeError('Unexpected device frame during authentication')
      } else if (state === 'authenticating') {
        if (earlyFrames.length >= 16) throw new TypeError('Too many frames during authentication')
        earlyFrames.push(frame)
      } else {
        gateway.handleDeviceFrame(deviceId, frame, now())
      }
    } catch {
      finish('invalid_device_frame', 4002)
    }
  })
  socket.addEventListener('close', () => finish('websocket_closed'))
  socket.addEventListener('error', () => finish('websocket_error', 4011))
}
