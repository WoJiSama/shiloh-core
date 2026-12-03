import { execFile } from 'node:child_process'
import { lstat, readdir, realpath } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { DeviceGatewayFrame, DeviceNodeGateway, DeviceToolDescriptor, DeviceTransportConnection } from '../../../contracts/deviceGateway.js'
import type {
  ServerOpsAllowlistConfig,
  ServerOpsAlertThresholds,
  ServerOpsHealthSnapshot,
  ServerOpsNode as ServerOpsNodeContract,
  ServerOpsToolName,
} from '../../../contracts/serverOpsNode.js'
import type { JarvisEventInput } from '../../../contracts/eventBus.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../domain/deviceProtocol.js'
import {
  clampJournalLines,
  evaluateServerHealthAlerts,
  parseDfPosixOutput,
  parseDockerPsOutput,
  validateContainerName,
  validateUnitName,
} from '../domain/serverOpsPolicy.js'
import { createWsDeviceClientTransport } from './wsDeviceTransport.js'

export { createDeviceAutoUpdater, deriveHubHttpBaseUrl } from './deviceAutoUpdater.js'
export { loadDeviceCredential, saveDeviceCredential } from './deviceCredentialFile.js'

const execFileAsync = promisify(execFile)
const commandTimeoutMs = 30_000
const authTimeoutMs = 15_000
const dockerListArgs = ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Image}}'] as const

type CommandOutput = { stdout: string; stderr: string }
type SystemInfo = {
  hostname: string
  platform: string
  uptimeSeconds: number
  cpuCount: number
  loadAvg1m: number
  memoryTotalBytes: number
  memoryFreeBytes: number
}

type BackupStatus = {
  dir: string
  exists: boolean
  fileCount: number
  latestFile?: string
  latestMtimeMs?: number
  latestSizeBytes?: number
}

type TransportHandlers = {
  onFrame(frame: DeviceGatewayFrame): void
  onClose(reason?: string): void
}

type Frame<Type extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: Type }>
type FramePayload<Type extends DeviceGatewayFrame['type']> = Omit<Frame<Type>, 'type'>
type InteractiveHubFrame = Frame<'update_command' | 'update_available' | 'ui_notify' | 'task_progress' | 'presence_hint'>

type ConnectionAttempt = {
  readonly ready: Promise<boolean>
  readonly resolve: (connected: boolean) => void
  authenticated: boolean
  helloDelivered: boolean
  tokenSaved?: Promise<void>
  transport?: DeviceTransportConnection
  authTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
}

async function defaultRunCommand(command: string, args: readonly string[], timeoutMs: number): Promise<CommandOutput> {
  try {
    return await execFileAsync(command, [...args], {
      shell: false, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 512 * 1024,
    })
  } catch {
    throw new Error(`${command} failed`)
  }
}

function defaultReadSystemInfo(): SystemInfo {
  const memoryTotalBytes = os.totalmem()
  const memoryFreeBytes = os.freemem()
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    uptimeSeconds: os.uptime(),
    cpuCount: Math.max(1, os.cpus().length),
    loadAvg1m: os.loadavg()[0] ?? 0,
    memoryTotalBytes,
    memoryFreeBytes,
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function defaultInspectBackupDir(dir: string, allowedDirs: ReadonlySet<string>): Promise<BackupStatus> {
  let canonical: string
  let entries
  try {
    canonical = await realpath(dir)
    if (!allowedDirs.has(canonical)) throw new TypeError('Canonical backup directory is not allowlisted')
    entries = await readdir(canonical, { withFileTypes: true })
  } catch (error) {
    if (isMissingFile(error)) return { dir, exists: false, fileCount: 0 }
    throw error
  }

  const result: BackupStatus = { dir: canonical, exists: true, fileCount: 0 }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try {
      const details = await lstat(path.join(canonical, entry.name))
      if (!details.isFile()) continue
      result.fileCount++
      if (result.latestMtimeMs === undefined || details.mtimeMs > result.latestMtimeMs ||
          details.mtimeMs === result.latestMtimeMs && entry.name < (result.latestFile ?? '')) {
        result.latestFile = entry.name
        result.latestMtimeMs = details.mtimeMs
        result.latestSizeBytes = details.size
      }
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  return result
}

function toolDescriptor(
  name: ServerOpsToolName,
  description: string,
  readOnly: boolean,
  properties: Readonly<Record<string, { type: string }>> = {},
  required: readonly string[] = [],
): DeviceToolDescriptor {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    ...(readOnly ? { declaredRiskTier: 'L0_READ', readOnly } : { declaredRiskTier: 'L2_CONFIRM_REQUIRED', readOnly, reversible: false }),
  }
}

const capabilities = Object.freeze(sanitizeDeviceCapabilities([
  toolDescriptor('system_health', 'Read host, disk, memory, load, and container health.', true),
  toolDescriptor('disk_usage', 'Read disk usage for mounted filesystems.', true),
  toolDescriptor('docker_ps', 'List Docker containers and their status.', true),
  toolDescriptor('journal_tail', 'Read the tail of an allowlisted systemd unit journal.', true,
    { unit: { type: 'string' }, lines: { type: 'integer' } }, ['unit']),
  toolDescriptor('backup_status', 'Inspect an allowlisted backup directory.', true,
    { dir: { type: 'string' } }, ['dir']),
  toolDescriptor('docker_restart', 'Restart an allowlisted Docker container after Owner approval.', false,
    { name: { type: 'string' } }, ['name']),
  toolDescriptor('service_restart', 'Restart an allowlisted systemd service after Owner approval.', false,
    { unit: { type: 'string' } }, ['unit']),
]))

function parseToolArguments(frame: Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>): Record<string, unknown> {
  const tool = capabilities.find(tool => tool.name === frame.toolName)
  if (!tool) throw new TypeError('Unknown server operations tool')
  let value: unknown
  try { value = JSON.parse(frame.argumentsJson) } catch { throw new TypeError('Invalid tool arguments JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Tool arguments must be an object')
  }
  if (Object.keys(value).some(key => !Object.hasOwn(tool.parameters.properties as object, key))) {
    throw new TypeError('Unexpected tool argument')
  }
  return value as Record<string, unknown>
}

function requiredArgument(input: Record<string, unknown>, field: string): string {
  const value = input[field]
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`A valid ${field} is required`)
  return value
}

async function closeTransport(transport: DeviceTransportConnection, reason?: string): Promise<void> {
  try { await transport.close(reason) } catch { /* Transport cleanup is best effort. */ }
}

async function notify<T>(callback: ((value: T) => void | Promise<void>) | undefined, value: T): Promise<void> {
  try { await callback?.(value) } catch { /* Observer failures leave the connection usable. */ }
}

function reconnectDelay(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(Math.trunc(value), 2_147_483_647))
}

export interface ServerOpsNodeOptions {
  readonly deviceId: string
  readonly name: string
  readonly platform: 'linux_server' | 'nas'
  readonly agentId: string
  readonly version?: string
  readonly token: string
  readonly allowlist?: ServerOpsAllowlistConfig
  readonly thresholds?: ServerOpsAlertThresholds
  readonly connectTransport: (handlers: TransportHandlers) => Promise<DeviceTransportConnection>
  readonly runCommand?: (command: string, args: readonly string[], timeoutMs: number) => Promise<CommandOutput>
  readonly readSystemInfo?: () => SystemInfo
  readonly inspectBackupDir?: (dir: string) => Promise<BackupStatus>
  readonly onEvent?: (event: JarvisEventInput) => void | Promise<void>
  readonly now?: () => number
  readonly onSessionTokenRotated?: (sessionToken: string) => void | Promise<void>
  readonly autoReconnect?: { readonly enabled: boolean; readonly initialDelayMs?: number; readonly maxDelayMs?: number }
  readonly onUpdateCommand?: (frame: Frame<'update_command'>) => void | Promise<void>
  readonly onUpdateAvailable?: (frame: Frame<'update_available'>) => void | Promise<void>
  readonly onUiNotify?: (frame: Frame<'ui_notify'>) => void | Promise<void>
  readonly onTaskProgress?: (frame: Frame<'task_progress'>) => void | Promise<void>
  readonly onPresenceHint?: (frame: Frame<'presence_hint'>) => void | Promise<void>
}

export interface ServerOpsNode extends ServerOpsNodeContract {
  sendFrame(frame: DeviceGatewayFrame): Promise<boolean>
  sendClientPrompt(input: FramePayload<'client_prompt'>): Promise<boolean>
  submitCrossDeviceTask(input: FramePayload<'task_submit'>): Promise<boolean>
  reportUpdateStatus(status: FramePayload<'update_status'>): Promise<boolean>
}

export function createServerOpsNode(options: ServerOpsNodeOptions): ServerOpsNode {
  const deviceId = validateDeviceId(options.deviceId)
  const runCommand = options.runCommand ?? defaultRunCommand
  const readSystemInfo = options.readSystemInfo ?? defaultReadSystemInfo
  const allowedBackupDirs = new Set(options.allowlist?.allowedBackupDirs?.map(dir => path.resolve(dir)))
  const allowedUnits = options.allowlist?.allowedUnits?.slice()
  const allowedContainers = options.allowlist?.allowedContainers?.slice()
  const maxJournalLines = options.allowlist?.maxJournalLines
  const inspectBackupDir = options.inspectBackupDir ?? (dir => defaultInspectBackupDir(dir, allowedBackupDirs))
  const now = options.now ?? Date.now
  const version = options.version ?? '1.0.0'
  const maxReconnectDelay = reconnectDelay(options.autoReconnect?.maxDelayMs, 30_000)
  const initialReconnectDelay = Math.min(maxReconnectDelay, reconnectDelay(options.autoReconnect?.initialDelayMs, 2_000))
  let token = options.token
  let tokenWrites = Promise.resolve()
  let active: ConnectionAttempt | undefined
  let revoked = false
  let wantsConnection = false
  let reconnectTimer: NodeJS.Timeout | undefined
  let nextReconnectDelay = initialReconnectDelay

  async function diskUsage(timeoutMs: number) {
    const { stdout } = await runCommand('df', ['-P', '-k'], timeoutMs)
    return parseDfPosixOutput(stdout)
  }

  async function dockerPs(timeoutMs: number) {
    const { stdout } = await runCommand('docker', dockerListArgs, timeoutMs)
    return parseDockerPsOutput(stdout)
  }

  async function collectSnapshot(checkedAt: number, timeoutMs: number): Promise<ServerOpsHealthSnapshot> {
    const system = readSystemInfo()
    const [disks, containers] = await Promise.all([diskUsage(timeoutMs), dockerPs(timeoutMs)])
    const { memoryTotalBytes, memoryFreeBytes } = system
    const memoryUsedPercent = memoryTotalBytes > 0
      ? Math.max(0, Math.min(100, (memoryTotalBytes - memoryFreeBytes) / memoryTotalBytes * 100))
      : 0
    return { ...system, memoryUsedPercent, disks, containers, checkedAt }
  }

  async function runTool(toolName: string, input: Record<string, unknown>, timeoutMs: number) {
    switch (toolName) {
      case 'system_health': return collectSnapshot(now(), timeoutMs)
      case 'disk_usage': return diskUsage(timeoutMs)
      case 'docker_ps': return dockerPs(timeoutMs)
      case 'journal_tail': {
        const unit = validateUnitName(requiredArgument(input, 'unit'), allowedUnits)
        const lines = clampJournalLines(input.lines, maxJournalLines)
        const { stdout } = await runCommand('journalctl', ['-u', unit, '-n', String(lines), '--no-pager', '--output=short-iso'], timeoutMs)
        return { unit, lines, output: stdout }
      }
      case 'backup_status': {
        const requested = requiredArgument(input, 'dir')
        if (requested.includes('\0')) throw new TypeError('Invalid backup directory')
        const dir = path.resolve(requested)
        if (!allowedBackupDirs.has(dir)) throw new TypeError('Backup directory is not allowlisted')
        return inspectBackupDir(dir)
      }
      case 'docker_restart': {
        const name = validateContainerName(requiredArgument(input, 'name'), allowedContainers)
        const { stdout } = await runCommand('docker', ['restart', '--', name], timeoutMs)
        return { name, output: stdout.trim() }
      }
      case 'service_restart': {
        const unit = validateUnitName(requiredArgument(input, 'unit'), allowedUnits)
        const { stdout } = await runCommand('systemctl', ['restart', '--', unit], timeoutMs)
        return { unit, output: stdout.trim() }
      }
      default: throw new TypeError('Unsupported server operations tool')
    }
  }

  function endAttempt(attempt: ConnectionAttempt, reason?: string, close = true): void {
    if (active !== attempt) return
    active = undefined
    clearTimeout(attempt.authTimeout)
    clearInterval(attempt.heartbeat)
    attempt.resolve(false)
    if (close && attempt.transport) void closeTransport(attempt.transport, reason)
    scheduleReconnect()
  }

  function scheduleReconnect(): void {
    if (!options.autoReconnect?.enabled || !wantsConnection || revoked || active || reconnectTimer) return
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

  function completeAuthentication(attempt: ConnectionAttempt): void {
    if (active !== attempt || !attempt.authenticated || !attempt.helloDelivered) return
    clearTimeout(attempt.authTimeout)
    nextReconnectDelay = initialReconnectDelay
    if (attempt.tokenSaved) void attempt.tokenSaved.then(() => attempt.resolve(active === attempt))
    else attempt.resolve(true)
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

  async function sendFrame(frame: DeviceGatewayFrame): Promise<boolean> {
    const attempt = active
    return attempt?.authenticated && attempt.helloDelivered ? send(attempt, frame) : false
  }

  async function invoke(attempt: ConnectionAttempt, frame: Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>): Promise<void> {
    let status: 'succeeded' | 'failed' = 'succeeded'
    let content: string
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1) throw new TypeError('Invalid invocation timeout')
      const input = parseToolArguments(frame)
      content = JSON.stringify(await runTool(frame.toolName, input, Math.min(frame.timeoutMs, commandTimeoutMs)))
    } catch (error) {
      status = 'failed'
      content = error instanceof Error ? error.message : 'Tool execution failed'
    }
    await send(attempt, { type: 'tool_result', requestId: frame.requestId, status, content })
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
        if (token !== frame.sessionToken && options.onSessionTokenRotated) {
          tokenWrites = tokenWrites.then(() => notify(options.onSessionTokenRotated, frame.sessionToken))
          attempt.tokenSaved = tokenWrites
        }
        token = frame.sessionToken
        attempt.authenticated = true
        attempt.heartbeat = setInterval(() => {
          void send(attempt, { type: 'heartbeat_ping', ts: now() })
        }, Math.min(frame.heartbeatIntervalMs, 2_147_483_647))
        attempt.heartbeat.unref()
        completeAuthentication(attempt)
        break
      }
      case 'auth_error':
        if (frame.code === 'device_revoked') {
          revoked = true
          token = ''
        }
        endAttempt(attempt, 'device_authentication_rejected')
        break
      case 'revoke':
        revoked = true
        token = ''
        endAttempt(attempt, frame.reason)
        break
      case 'heartbeat_ping':
        if (attempt.authenticated) void send(attempt, { type: 'heartbeat_pong', ts: frame.ts })
        break
      case 'invoke_tool':
        if (attempt.authenticated) void invoke(attempt, frame)
        break
      case 'update_command':
        if (attempt.authenticated) void notify(options.onUpdateCommand, frame)
        break
      case 'update_available':
        if (attempt.authenticated) void notify(options.onUpdateAvailable, frame)
        break
      case 'ui_notify':
        if (attempt.authenticated) void notify(options.onUiNotify, frame)
        break
      case 'task_progress':
        if (attempt.authenticated) void notify(options.onTaskProgress, frame)
        break
      case 'presence_hint':
        if (attempt.authenticated) void notify(options.onPresenceHint, frame)
        break
    }
  }

  async function openConnection(attempt: ConnectionAttempt): Promise<void> {
    try {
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
    const attempt: ConnectionAttempt = { ready, resolve, authenticated: false, helloDelivered: false }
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
    sendFrame,
    sendClientPrompt: input => sendFrame({ ...input, type: 'client_prompt' }),
    submitCrossDeviceTask: input => sendFrame({ ...input, type: 'task_submit' }),
    reportUpdateStatus: status => sendFrame({ ...status, type: 'update_status' }),
    getStatus() {
      return {
        deviceId,
        name: options.name,
        platform: options.platform,
        connected: active?.authenticated === true && active.helloDelivered,
        capabilities,
      }
    },
    async runHealthCheck(at = now()) {
      const snapshot = await collectSnapshot(at, commandTimeoutMs)
      const alerts = evaluateServerHealthAlerts({
        agentId: options.agentId, deviceId, snapshot,
        ...(options.thresholds === undefined ? {} : { thresholds: options.thresholds }),
      })
      if (options.onEvent) {
        const publish = options.onEvent
        await Promise.all(alerts.map(async alert => publish(alert)))
      }
      return { snapshot, alerts }
    },
  }
}

function isInteractiveHubFrame(value: unknown): value is InteractiveHubFrame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const fields = value as Record<string, unknown>
  const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0
  const optionalText = (value: unknown) => value === undefined || typeof value === 'string'
  const validTimestamp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  switch (fields.type) {
    case 'update_command':
    case 'update_available':
      return hasText(fields.targetVersion) && hasText(fields.releaseId) && hasText(fields.downloadPath) &&
        typeof fields.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(fields.sha256) &&
        typeof fields.sizeBytes === 'number' && Number.isSafeInteger(fields.sizeBytes) && fields.sizeBytes > 0 &&
        (fields.type === 'update_command'
          ? hasText(fields.updateId) && hasText(fields.otaToken)
          : fields.mandatory === undefined || typeof fields.mandatory === 'boolean')
    case 'ui_notify':
      return hasText(fields.notificationId) && typeof fields.title === 'string' && typeof fields.message === 'string' &&
        ['info', 'warn', 'critical'].some(severity => severity === fields.severity) &&
        (fields.mood === undefined || ['neutral', 'happy', 'busy', 'alert'].some(mood => mood === fields.mood)) &&
        (fields.ttlMs === undefined || validTimestamp(fields.ttlMs))
    case 'task_progress':
      return hasText(fields.taskId) && typeof fields.summary === 'string' && validTimestamp(fields.updatedAt) &&
        optionalText(fields.targetDeviceId) && optionalText(fields.sourceDeviceId) &&
        ['queued', 'running', 'awaiting_approval', 'completed', 'failed'].some(status => status === fields.status)
    case 'presence_hint':
      return validTimestamp(fields.ts) && optionalText(fields.detail) &&
        ['idle', 'listening', 'thinking', 'working', 'alert'].some(state => state === fields.state)
    default:
      return false
  }
}

export function createServerOpsWsConnector(url: string): ServerOpsNodeOptions['connectTransport'] {
  return handlers => {
    // The shared transport owns connection lifecycle and authentication frames.
    class ServerOpsWebSocket extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        this.addEventListener('message', event => {
          if (typeof event.data !== 'string') return
          let frame: unknown
          try { frame = JSON.parse(event.data) } catch { return }
          if (!isInteractiveHubFrame(frame)) return
          event.stopImmediatePropagation()
          handlers.onFrame(frame)
        })
      }
    }
    return createWsDeviceClientTransport({ url, ...handlers, WebSocketImpl: ServerOpsWebSocket })
  }
}

export function createLoopbackDeviceConnector(gateway: DeviceNodeGateway, deviceId: string): ServerOpsNodeOptions['connectTransport'] {
  validateDeviceId(deviceId)
  return async handlers => {
    let closed = false
    let helloReceived = false
    let ownsConnection = false
    const serverTransport: DeviceTransportConnection = {
      send(frame) {
        if (closed) throw new Error('Loopback transport is closed')
        if (frame.type === 'auth_ok') ownsConnection = true
        handlers.onFrame(frame)
      },
      close(reason) {
        if (closed) return
        closed = true
        handlers.onClose(reason)
      },
    }
    return {
      async send(frame) {
        if (closed) throw new Error('Loopback transport is closed')
        if (!helloReceived) {
          if (frame.type !== 'auth_hello' || frame.deviceId !== deviceId) throw new TypeError('Invalid loopback authentication frame')
          helloReceived = true
          const result = await gateway.authenticateConnection(frame, serverTransport)
          if (!result.ok) await serverTransport.close(result.code)
          return
        }
        if (!ownsConnection || frame.type === 'auth_hello') throw new TypeError('Invalid loopback frame')
        gateway.handleDeviceFrame(deviceId, frame)
      },
      close(reason) {
        if (closed) return
        closed = true
        if (ownsConnection) gateway.disconnectDevice(deviceId, reason)
        handlers.onClose(reason)
      },
    }
  }
}
