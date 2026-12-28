import type { DeviceGatewayFrame, DeviceToolDescriptor, DeviceTransportConnection } from '../../../../plugin-sdk/contracts/deviceGateway.js'

export type DeviceFrame<Type extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: Type }>
export type DeviceFramePayload<Type extends DeviceGatewayFrame['type']> = Omit<DeviceFrame<Type>, 'type'>

export interface DeviceClientConnectionOptions {
  readonly deviceId: string
  readonly token: string
  readonly version?: string
  readonly heartbeatTimeoutMs?: number
  readonly now?: () => number
  readonly connectTransport: (handlers: {
    onFrame(frame: DeviceGatewayFrame): void
    onClose(reason?: string): void
  }) => Promise<DeviceTransportConnection>
}

export interface InteractiveDeviceConnectionOptions extends DeviceClientConnectionOptions {
  readonly autoReconnect?: { readonly enabled: boolean; readonly initialDelayMs?: number; readonly maxDelayMs?: number }
  readonly onSessionTokenRotated?: (sessionToken: string) => void | Promise<void>
  readonly onUpdateCommand?: (frame: DeviceFrame<'update_command'>) => void | Promise<void>
  readonly onUpdateAvailable?: (frame: DeviceFrame<'update_available'>) => void | Promise<void>
  readonly onUiNotify?: (frame: DeviceFrame<'ui_notify'>) => void | Promise<void>
  readonly onTaskProgress?: (frame: DeviceFrame<'task_progress'>) => void | Promise<void>
  readonly onPresenceHint?: (frame: DeviceFrame<'presence_hint'>) => void | Promise<void>
}

export interface DeviceInvocationContext {
  readonly signal: AbortSignal
  readonly respond: (status: DeviceFrame<'tool_result'>['status'], content: string) => Promise<boolean>
}

type ConnectionAttempt = {
  readonly ready: Promise<boolean>
  readonly resolve: (connected: boolean) => void
  readonly abort: AbortController
  authenticated: boolean
  helloDelivered: boolean
  tokenSaved?: Promise<void>
  transport?: DeviceTransportConnection
  authTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
  lastPongAt?: number
}

const authTimeoutMs = 15_000
const maxTimerMs = 2_147_483_647

type ForceClosableTransport = DeviceTransportConnection & { terminate?: (reason?: string) => void | Promise<void> }

async function closeTransport(transport: DeviceTransportConnection, reason?: string, force = false): Promise<void> {
  try {
    const forceClosable = transport as ForceClosableTransport
    if (force && forceClosable.terminate) await forceClosable.terminate(reason)
    else await transport.close(reason)
  } catch { /* Transport cleanup is best effort. */ }
}

export async function notifyDeviceObserver<T>(callback: ((value: T) => void | Promise<void>) | undefined, value: T): Promise<void> {
  try { await callback?.(value) } catch { /* Observer failures leave the connection usable. */ }
}

function reconnectDelay(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(Math.trunc(value), maxTimerMs))
}

function isConnected(attempt: ConnectionAttempt | undefined): boolean {
  return attempt?.authenticated === true && attempt.helloDelivered
}

export function createDeviceClientConnection(options: Pick<DeviceClientConnectionOptions, 'connectTransport' | 'token' | 'heartbeatTimeoutMs'>, {
  deviceId, version, now, capabilities, invoke, interactive, onFrame, prepareTransport, readyAfterDisconnect, connectionObserver,
}: {
  readonly deviceId: string
  readonly version: string
  readonly now: () => number
  readonly capabilities: readonly DeviceToolDescriptor[]
  readonly invoke: (frame: DeviceFrame<'invoke_tool'>, context: DeviceInvocationContext) => Promise<void>
  readonly interactive?: InteractiveDeviceConnectionOptions
  readonly onFrame?: (frame: DeviceGatewayFrame) => void
  readonly prepareTransport?: (signal: AbortSignal) => Promise<void> | undefined
  readonly readyAfterDisconnect?: boolean
  readonly connectionObserver?: { readonly onConnectionStateChanged?: (connected: boolean) => void | Promise<void> }
}) {
  const maxReconnectDelay = reconnectDelay(interactive?.autoReconnect?.maxDelayMs, 30_000)
  const initialReconnectDelay = Math.min(maxReconnectDelay, reconnectDelay(interactive?.autoReconnect?.initialDelayMs, 2_000))
  let token = options.token
  let tokenWrites = Promise.resolve()
  let active: ConnectionAttempt | undefined
  let revoked = false
  let wantsConnection = false
  let reconnectTimer: NodeJS.Timeout | undefined
  let nextReconnectDelay = initialReconnectDelay

  function scheduleReconnect(): void {
    if (!interactive?.autoReconnect?.enabled || !wantsConnection || revoked || active || reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void startConnection()
    }, nextReconnectDelay)
    nextReconnectDelay = Math.min(maxReconnectDelay, nextReconnectDelay * 2)
  }

  function cancelReconnect(): void {
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
  }

  function endAttempt(attempt: ConnectionAttempt, reason?: string, close = true, force = false): void {
    if (active !== attempt) return
    const connected = isConnected(attempt)
    active = undefined
    clearTimeout(attempt.authTimeout)
    clearInterval(attempt.heartbeat)
    attempt.abort.abort()
    if (!readyAfterDisconnect || !connected || revoked) attempt.resolve(false)
    if (close && attempt.transport) void closeTransport(attempt.transport, reason, force)
    scheduleReconnect()
    if (connected) void notifyDeviceObserver(connectionObserver?.onConnectionStateChanged, false)
  }

  function completeAuthentication(attempt: ConnectionAttempt): void {
    if (active !== attempt || !isConnected(attempt)) return
    clearTimeout(attempt.authTimeout)
    nextReconnectDelay = initialReconnectDelay
    if (attempt.tokenSaved) {
      void attempt.tokenSaved.then(() => attempt.resolve(readyAfterDisconnect ? !revoked : active === attempt))
    } else attempt.resolve(true)
    void notifyDeviceObserver(connectionObserver?.onConnectionStateChanged, true)
  }

  async function send(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): Promise<boolean> {
    if (active !== attempt || !attempt.transport) return false
    try {
      await attempt.transport.send(frame)
      return true
    } catch {
      endAttempt(attempt, 'device_transport_error')
      return false
    }
  }

  function revoke(): void {
    revoked = true
    token = ''
  }

  function handleFrame(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): void {
    if (active !== attempt || !attempt.transport) return
    switch (frame.type) {
      case 'auth_ok': {
        if (attempt.authenticated || frame.deviceId !== deviceId || !frame.sessionToken ||
            !Number.isSafeInteger(frame.heartbeatIntervalMs) || frame.heartbeatIntervalMs < 1) {
          endAttempt(attempt, 'invalid_auth_response')
          return
        }
        if (token !== frame.sessionToken && interactive?.onSessionTokenRotated) {
          tokenWrites = tokenWrites.then(() => notifyDeviceObserver(interactive.onSessionTokenRotated, frame.sessionToken))
          attempt.tokenSaved = tokenWrites
        }
        token = frame.sessionToken
        attempt.authenticated = true
        attempt.lastPongAt = now()
        attempt.heartbeat = setInterval(() => {
          const lastPongAt = attempt.lastPongAt ?? now()
          const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? Math.max(frame.heartbeatIntervalMs * 2 + 5_000, 35_000)
          if (now() - lastPongAt > heartbeatTimeoutMs) {
            endAttempt(attempt, 'heartbeat_timeout', true, true)
            return
          }
          void send(attempt, { type: 'heartbeat_ping', ts: now() })
        }, Math.min(frame.heartbeatIntervalMs, maxTimerMs))
        attempt.heartbeat.unref()
        completeAuthentication(attempt)
        return
      }
      case 'auth_error':
        if (interactive && frame.code === 'device_revoked') revoke()
        endAttempt(attempt, 'device_authentication_rejected')
        return
      case 'revoke':
        revoke()
        endAttempt(attempt, frame.reason)
        return
    }
    if (!attempt.authenticated) return
    attempt.lastPongAt = now()
    switch (frame.type) {
      case 'heartbeat_ping':
        void send(attempt, { type: 'heartbeat_pong', ts: frame.ts })
        break
      case 'invoke_tool':
        void invoke(frame, {
          signal: attempt.abort.signal,
          respond: (status, content) => send(attempt, { type: 'tool_result', requestId: frame.requestId, status, content }),
        })
        break
      case 'update_command':
        void notifyDeviceObserver(interactive?.onUpdateCommand, frame)
        break
      case 'update_available':
        void notifyDeviceObserver(interactive?.onUpdateAvailable, frame)
        break
      case 'ui_notify':
        void notifyDeviceObserver(interactive?.onUiNotify, frame)
        break
      case 'task_progress':
        void notifyDeviceObserver(interactive?.onTaskProgress, frame)
        break
      case 'presence_hint':
        void notifyDeviceObserver(interactive?.onPresenceHint, frame)
        break
      default: onFrame?.(frame)
    }
  }

  async function openConnection(attempt: ConnectionAttempt): Promise<void> {
    try {
      const preparation = prepareTransport?.(attempt.abort.signal)
      if (preparation) {
        await preparation
        if (active !== attempt) return
      }
      const transport = await options.connectTransport({
        onFrame: frame => handleFrame(attempt, frame),
        onClose: reason => endAttempt(attempt, reason, false),
      })
      if (active !== attempt) {
        await closeTransport(transport, 'connection_cancelled')
        return
      }
      attempt.transport = transport
      await transport.send({ type: 'auth_hello', deviceId, token, version, capabilities })
      attempt.helloDelivered = true
      completeAuthentication(attempt)
    } catch {
      endAttempt(attempt, 'device_connection_failed')
    }
  }

  function startConnection(): Promise<boolean> {
    if (active) return active.ready
    let resolve!: ConnectionAttempt['resolve']
    const ready = new Promise<boolean>(settle => { resolve = settle })
    const attempt: ConnectionAttempt = { ready, resolve, abort: new AbortController(), authenticated: false, helloDelivered: false }
    active = attempt
    attempt.authTimeout = setTimeout(() => endAttempt(attempt, 'device_authentication_timeout'), authTimeoutMs)
    void openConnection(attempt)
    return ready
  }

  return {
    connect() {
      if (revoked) return Promise.resolve(false)
      wantsConnection = true
      cancelReconnect()
      return startConnection()
    },
    disconnect(reason = 'node_disconnected') {
      wantsConnection = false
      cancelReconnect()
      nextReconnectDelay = initialReconnectDelay
      if (active) endAttempt(active, reason)
    },
    isConnected: () => isConnected(active),
    async sendFrame(frame: DeviceGatewayFrame): Promise<boolean> {
      const attempt = active
      return attempt && isConnected(attempt) ? send(attempt, frame) : false
    },
  }
}
