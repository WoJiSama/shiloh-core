import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import WebSocket, { WebSocketServer } from 'ws'
import type { PetState, PetAction, PetReply, Cancel, CliInterrupt, CliInterruptAck, CliLive, CliTurnOffer, DeviceProtocolV2Frame, Job, LiveCredit, NotificationState, Receipt, Stream, WatchStart, WatchStop, WorkspaceOpenIde, WorkspaceOpenIdeAck } from '../../../contracts/deviceProtocolV2.js'
import {
  DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES,
  DEVICE_PROTOCOL_V2_PATH,
  DEVICE_PROTOCOL_V2_VERSION,
  negotiateDeviceProtocolV2Capabilities,
  parseDeviceProtocolV2Frame,
  validateDeviceProtocolV2Frame,
} from '../domain/deviceProtocolV2.js'

type Dispatch = Job | Cancel
type LiveSend = PetState | PetReply | CliTurnOffer | CliInterrupt | LiveCredit | WatchStart | WatchStop | WorkspaceOpenIde | NotificationState
type LiveReceive = PetAction | CliLive | CliInterruptAck | WorkspaceOpenIdeAck
const liveCapabilities = {
  cli_turn_offer: 'cli.turn.v1',
  cli_interrupt: 'cli.interrupt.v1',
  cli_interrupt_ack: 'cli.interrupt.v1',
  cli_live: 'session.live.v1',
  live_credit: 'session.live.v1',
  watch_start: 'session.watch.v1',
  watch_stop: 'session.watch.v1',
  workspace_open_ide: 'workspace.open_ide.v1',
  workspace_open_ide_ack: 'workspace.open_ide.v1',
  notification_state: 'notification.state.v1',
  pet_action: 'desktop.pet.v1', pet_reply: 'desktop.pet.v1', pet_state: 'desktop.pet.v1',
} as const
type Awaitable<T> = T | Promise<T>
type DeviceReceipt = Omit<Receipt, 'type'> & { readonly deviceId: string }

export interface WsDeviceV2ServerOptions {
  authenticate(deviceId: string, token: string): boolean
  allowCapability?(deviceId: string, capability: string): boolean
  trustedTransport?(request: IncomingMessage): boolean
  /** Commit the receipt or prove it harmless to discard. Throw on conflict or storage failure. */
  acceptReceipt(receipt: DeviceReceipt): Awaitable<'accepted' | 'duplicate' | 'discarded' | 'plan_rejected'>
  /** Revalidate all dispatch claims and the effective negotiated risk tier against Hub state. */
  authorizeJob?(deviceId: string, job: Dispatch, riskTier: JobRiskTier): Awaitable<boolean>
  /** Persist the start immediately before writing the frame, returning false on a duplicate or stale CAS. */
  startJob?(deviceId: string, job: Job): Awaitable<boolean>
  /** Verify execution/lease ownership and accept this ordered stream fragment; false discards it. */
  onStream?(deviceId: string, stream: Stream): Awaitable<boolean>
  onLive?(deviceId: string, frame: LiveReceive): Awaitable<void>
  onConnect?(deviceId: string): void
  onDisconnect?(deviceId: string): void
  onRevoked?(deviceId: string): void
  now?: () => number
  authenticationTimeoutMs?: number
  authorizationCheckMs?: number
  heartbeatMs?: number
  maxConnections?: number
  maxQueueFrames?: number
  maxQueueBytes?: number
}

type JobRiskTier = Parameters<typeof negotiateDeviceProtocolV2Capabilities>[0][number]['riskTier']

interface Identity {
  readonly deviceId: string
  readonly token: string
  readonly capabilities: ReadonlyMap<string, JobRiskTier>
}

interface SendItem {
  readonly data: string
  readonly bytes: number
  readonly dispatch?: Dispatch
}

interface WorkItem {
  readonly bytes: number
  readonly work: () => Awaitable<boolean>
  readonly complete?: (processed: boolean) => void
  readonly dispatch?: Dispatch
  result?: boolean
}

interface Connection {
  readonly ws: WebSocket
  readonly queue: SendItem[]
  readonly pending: WorkItem[]
  pendingBytes: number
  processing: boolean
  readonly streams: Map<string, { executionId: string; leaseGeneration: number; nextSequence: number | null }>
  identity?: Identity
  queuedBytes: number
  sending: boolean
  stopped: boolean
}

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.on('error', () => socket.destroy())
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy())
}

function isLoopback(address: string | undefined): boolean {
  return address === '::1' || address === '127.0.0.1' || address === '::ffff:127.0.0.1'
}

export function createWsDeviceV2Server(options: WsDeviceV2ServerOptions) {
  const {
    now = Date.now,
    authenticationTimeoutMs = 5_000,
    authorizationCheckMs = 1_000,
    heartbeatMs = 15_000,
    maxConnections = 64,
    maxQueueFrames = 32,
    maxQueueBytes = 64 * 1024,
  } = options
  for (const value of [authenticationTimeoutMs, authorizationCheckMs, heartbeatMs, maxConnections, maxQueueFrames, maxQueueBytes]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new RangeError('Invalid device protocol v2 limit')
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES,
    maxFragments: 256,
    maxBufferedChunks: 256,
    perMessageDeflate: false,
    autoPong: false,
  })
  const attachments = new Map<Server, () => void>()
  const connections = new Map<string, Connection>()
  let closing: Promise<void> | undefined

  function stop(connection: Connection, code?: number, reason?: string): void {
    if (connection.stopped) return
    connection.stopped = true
    for (const work of connection.pending) work.complete?.(false)
    connection.pending.length = 0
    connection.pendingBytes = 0
    connection.queue.length = 0
    connection.queuedBytes = 0
    if (code) connection.ws.close(code, reason)
    else connection.ws.terminate()
    const deviceId = connection.identity?.deviceId
    if (deviceId && connections.get(deviceId) === connection) options.onDisconnect?.(deviceId)
  }

  function authenticated(connection: Connection): connection is Connection & { identity: Identity } {
    const { identity } = connection
    if (connection.stopped || !identity) return false
    try {
      if (connections.get(identity.deviceId) === connection && options.authenticate(identity.deviceId, identity.token) === true) return true
    } catch { /* Authorization lookup fails closed. */ }
    if (connections.get(identity.deviceId) === connection) options.onRevoked?.(identity.deviceId)
    stop(connection)
    return false
  }

  function after<T, R>(value: Awaitable<T>, complete: (resolved: T) => Awaitable<R>): Awaitable<R> {
    return value instanceof Promise ? value.then(complete) : complete(value)
  }

  function drain(connection: Connection): void {
    if (connection.processing || connection.stopped) return
    const item = connection.pending[0]
    if (!item) return
    connection.processing = true
    const finish = (result: boolean) => {
      if (connection.stopped) return
      connection.pending.shift()
      connection.pendingBytes -= item.bytes
      connection.processing = false
      item.result = result
      item.complete?.(result)
      drain(connection)
    }
    const fail = () => stop(connection, 4002, 'device_frame_rejected')
    try {
      const result = item.work()
      if (result instanceof Promise) void result.then(finish, fail)
      else finish(result)
    } catch { fail() }
  }

  function queueWork(connection: Connection, item: WorkItem): boolean {
    if (connection.stopped) return false
    if (connection.pending.length >= maxQueueFrames || connection.pendingBytes + item.bytes > maxQueueBytes) {
      stop(connection, 4008, 'processing_limit')
      return false
    }
    connection.pending.push(item)
    connection.pendingBytes += item.bytes
    drain(connection)
    return !connection.stopped && item.result !== false
  }

  function flush(connection: Connection): void {
    if (connection.sending || connection.stopped) return
    if (connection.queue.length > 0) {
      if (!authenticated(connection)) return
      const item = connection.queue[0]!
      if (item.dispatch && item.dispatch.expiresAt <= now()) {
        connection.queue.shift()
        connection.queuedBytes -= item.bytes
        flush(connection)
        return
      }

      connection.sending = true
      try {
        connection.ws.send(item.data, error => {
          connection.sending = false
          if (connection.stopped) return
          connection.queue.shift()
          connection.queuedBytes -= item.bytes
          if (error) stop(connection)
          else flush(connection)
        })
      } catch {
        stop(connection)
      }
      return
    }
  }

  function enqueue(connection: Connection, frame: DeviceProtocolV2Frame, dispatch?: Dispatch): boolean {
    if (connection.stopped) return false
    if (frame.type === 'heartbeat' && connection.queue.length > 0) return false
    const data = JSON.stringify(frame)
    const bytes = Buffer.byteLength(data)
    if (bytes > DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES || connection.queue.length >= maxQueueFrames ||
        connection.queuedBytes + bytes > maxQueueBytes) {
      if (frame.type !== 'heartbeat') stop(connection, 4008, 'outbound_limit')
      return false
    }
    const item: SendItem = { data, bytes, ...(dispatch ? { dispatch } : {}) }
    connection.queue.push(item)
    connection.queuedBytes += bytes
    flush(connection)
    return !connection.stopped
  }

  function receiveStream(connection: Connection & { identity: Identity }, frame: Stream): Awaitable<boolean> {
    if (!options.onStream) return true
    const previous = connection.streams.get(frame.streamId)
    if ((!previous && (frame.sequence !== 0 || connection.streams.size >= 256)) ||
        (previous && (previous.executionId !== frame.executionId || previous.leaseGeneration !== frame.leaseGeneration ||
          previous.nextSequence !== frame.sequence))) {
      stop(connection, 4002, 'invalid_stream_sequence')
      return false
    }
    return after(options.onStream(connection.identity.deviceId, Object.freeze(frame)), accepted => {
      if (accepted && !connection.stopped) {
        const { executionId, leaseGeneration } = frame
        connection.streams.set(frame.streamId, { executionId, leaseGeneration, nextSequence: frame.kind === 'end' ? null : frame.sequence + 1 })
      }
      return accepted
    })
  }

  function handleSocket(ws: WebSocket): void {
    const connection: Connection = { ws, queue: [], pending: [], pendingBytes: 0, processing: false, streams: new Map(), queuedBytes: 0, sending: false, stopped: false }
    const authTimer = setTimeout(() => stop(connection, 4003, 'authentication_timeout'), authenticationTimeoutMs)
    const authCheck = setInterval(() => { if (connection.identity) authenticated(connection) }, authorizationCheckMs)
    const heartbeat = setInterval(() => {
      if (authenticated(connection)) enqueue(connection, { type: 'heartbeat', sentAt: now() })
    }, heartbeatMs)
    authTimer.unref()
    authCheck.unref()
    heartbeat.unref()
    ws.on('close', () => {
      clearTimeout(authTimer)
      clearInterval(authCheck)
      clearInterval(heartbeat)
      stop(connection)
      const id = connection.identity?.deviceId
      if (id && connections.get(id) === connection) connections.delete(id)
    })
    ws.on('error', () => stop(connection))
    ws.on('ping', data => {
      if (connection.stopped || (connection.identity && !authenticated(connection))) return
      if (ws.bufferedAmount + data.length + 14 > maxQueueBytes) {
        stop(connection, 4008, 'outbound_limit')
        return
      }
      ws.pong(data, false, error => { if (error) stop(connection) })
    })
    ws.on('message', (raw, isBinary) => {
      if (connection.stopped) return
      if (isBinary) { stop(connection, 4002, 'text_required'); return }
      const data = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw)
      queueWork(connection, { bytes: data.byteLength, work: () => {
        const frame = parseDeviceProtocolV2Frame(data.toString('utf8'))
        if (!connection.identity) {
          if (frame.type !== 'hello' || !frame.versions.includes(DEVICE_PROTOCOL_V2_VERSION)) {
            stop(connection, 4002, 'unsupported_negotiation')
            return false
          }
          const { deviceId, token } = frame
          if (options.authenticate(deviceId, token) !== true) {
            stop(connection, 4003, 'authentication_failed')
            return false
          }
          const capabilities = negotiateDeviceProtocolV2Capabilities(frame.capabilities)
            .filter(value => !options.allowCapability || options.allowCapability(deviceId, value.id))
          const old = connections.get(deviceId)
          if (old) stop(old)
          connection.identity = { deviceId, token, capabilities: new Map(capabilities.map(cap => [cap.id, cap.riskTier])) }
          connections.set(deviceId, connection)
          clearTimeout(authTimer)
          if (!enqueue(connection, { type: 'welcome', version: DEVICE_PROTOCOL_V2_VERSION, capabilities })) return false
          options.onConnect?.(deviceId)
          return true
        }

        if (!authenticated(connection)) return false
        if (frame.type === 'heartbeat') return true
        if (frame.type === 'stream') return receiveStream(connection, frame)
        if (frame.type === 'pet_action' || frame.type === 'cli_live' || frame.type === 'cli_interrupt_ack' || frame.type === 'workspace_open_ide_ack') {
          const { deviceId, capabilities } = connection.identity
          const capability = liveCapabilities[frame.type]
          if (!options.onLive || !capabilities.has(capability) || options.allowCapability?.(deviceId, capability) === false) {
            stop(connection, 4002, 'frame_not_allowed')
            return false
          }
          return after(options.onLive(deviceId, Object.freeze(frame)), () => true)
        }
        if (frame.type === 'receipt' && connection.identity.capabilities.has('task.receipt')) {
          const { executionId, leaseGeneration, status, evidenceSha256, artifactId, workflowPlan, workflowSessionId } = frame
          return after(options.acceptReceipt({
            deviceId: connection.identity.deviceId, executionId, leaseGeneration, status, evidenceSha256,
            ...(artifactId === undefined ? {} : { artifactId }),
            ...(workflowPlan === undefined ? {} : { workflowPlan }),
            ...(workflowSessionId === undefined ? {} : { workflowSessionId }),
          }), disposition => {
            const terminal = disposition === 'discarded' || disposition === 'plan_rejected'
            if (disposition !== 'accepted' && disposition !== 'duplicate' && !terminal) {
              stop(connection)
              return false
            }
            // v2 "duplicate" stops delivery without crediting the offered success.
            // A rejected plan gets this ACK only after its failure has committed.
            return enqueue(connection, { type: 'receipt_ack', executionId, leaseGeneration,
              disposition: terminal ? 'duplicate' : disposition })
          })
        }
        stop(connection, 4002, 'frame_not_allowed')
        return false
      } })
    })
  }

  function queueJob(deviceId: string, job: Dispatch, complete?: (processed: boolean) => void): boolean {
    const connection = connections.get(deviceId)
    if (!connection || !authenticated(connection)) return false
    try {
      const encoded = JSON.stringify(job)
      const frame = validateDeviceProtocolV2Frame(JSON.parse(encoded))
      if (frame.type !== 'job' && frame.type !== 'cancel') return false
      const riskTier = connection.identity.capabilities.get(frame.capability)
      if (!riskTier || !options.authorizeJob || frame.expiresAt <= now()) return false
      const duplicate = (item: { dispatch?: Dispatch }) => item.dispatch?.type === frame.type &&
        item.dispatch.executionId === frame.executionId && item.dispatch.leaseGeneration === frame.leaseGeneration
      if (connection.queue.some(duplicate) || connection.pending.some(duplicate)) return false
      const bytes = Buffer.byteLength(encoded)
      if (bytes > DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES || connection.queue.length >= maxQueueFrames ||
          connection.queuedBytes + bytes > maxQueueBytes) {
        stop(connection, 4008, 'outbound_limit')
        return false
      }
      return queueWork(connection, {
        bytes, dispatch: frame, ...(complete ? { complete } : {}),
        work: () => {
          if (!authenticated(connection) || frame.expiresAt <= now()) return false
          const authorized = options.authorizeJob!(deviceId, frame, riskTier)
          return after(authorized, allowed => {
            if (allowed !== true || frame.expiresAt <= now() || !authenticated(connection)) return false
            const started = frame.type !== 'job' || !options.startJob ? true : options.startJob(deviceId, frame)
            return after(started, committed => committed === true && frame.expiresAt > now() && enqueue(connection, frame, frame))
          })
        },
      })
    } catch { return false }
  }

  return {
    attachToHttpServer(server: Server): () => void {
      const existing = attachments.get(server)
      if (existing) return existing
      function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
        const pathname = req.url?.split('?')[0]
        if (pathname !== DEVICE_PROTOCOL_V2_PATH) {
          if (server.listenerCount('upgrade') === 1) rejectUpgrade(socket, '404 Not Found')
          return
        }
        if (req.url !== DEVICE_PROTOCOL_V2_PATH) { rejectUpgrade(socket, '400 Bad Request'); return }
        const secure = (req.socket as TLSSocket).encrypted === true
        const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu.test(req.headers.host ?? '')
        if (options.trustedTransport ? !options.trustedTransport(req) :
            !secure && (!localHost || !isLoopback(req.socket.remoteAddress) || !isLoopback(req.socket.localAddress))) {
          rejectUpgrade(socket, '403 Forbidden')
          return
        }
        if (closing || wss.clients.size >= maxConnections) {
          rejectUpgrade(socket, '503 Service Unavailable')
          return
        }
        wss.handleUpgrade(req, socket, head, handleSocket)
      }
      const detach = () => {
        if (attachments.get(server) !== detach) return
        attachments.delete(server)
        server.off('upgrade', upgrade)
      }
      attachments.set(server, detach)
      server.on('upgrade', upgrade)
      return detach
    },
    getConnectedCount: () => connections.size,
    getConnectedDeviceIds: () => [...connections.keys()],
    negotiatedCapabilities(deviceId: string) {
      const link = connections.get(deviceId)
      if (!link || !authenticated(link)) return []
      return Array.from(link.identity.capabilities, ([id, riskTier]) => ({ id, riskTier }))
    },
    revokeDevice(deviceId: string): void {
      options.onRevoked?.(deviceId)
      const connection = connections.get(deviceId)
      if (connection) stop(connection)
    },
    sendLive(deviceId: string, frame: LiveSend): boolean {
      const connection = connections.get(deviceId)
      if (!connection || !authenticated(connection)) return false
      try {
        const capability = liveCapabilities[frame.type]
        if (!connection.identity.capabilities.has(capability) || options.allowCapability?.(deviceId, capability) === false) return false
        const valid = validateDeviceProtocolV2Frame(
          frame.type === 'pet_reply' && !connection.identity.capabilities.has('desktop.pet.reply.v1')
            ? { type: frame.type, requestId: frame.requestId, ok: frame.ok, message: frame.message,
                ...(frame.runId === undefined ? {} : { runId: frame.runId }) }
            : frame,
        )
        return queueWork(connection, { bytes: Buffer.byteLength(JSON.stringify(valid)), work: () => {
          if (!authenticated(connection) || options.allowCapability?.(deviceId, capability) === false) return false
          return enqueue(connection, valid)
        } })
      } catch { return false }
    },
    sendJob(deviceId: string, job: Dispatch): boolean {
      return queueJob(deviceId, job)
    },
    sendJobAsync(deviceId: string, job: Dispatch): Promise<boolean> {
      return new Promise(resolve => { if (!queueJob(deviceId, job, resolve)) resolve(false) })
    },
    close(): Promise<void> {
      closing ??= new Promise<void>((resolve, reject) => {
        wss.close(error => { if (error) reject(error); else resolve() })
        for (const detach of attachments.values()) detach()
        for (const ws of wss.clients) ws.terminate()
      })
      return closing
    },
  }
}
