import { execFile } from 'node:child_process'
import { lstat, readdir, realpath } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { DeviceGatewayFrame, DeviceNodeGateway, DeviceToolDescriptor, DeviceTransportConnection } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type {
  ServerOpsAllowlistConfig,
  ServerOpsAlertThresholds,
  ServerOpsHealthSnapshot,
  ServerOpsNode as ServerOpsNodeContract,
  ServerOpsToolName,
} from '../../../contracts/serverOpsNode.js'
import type { JarvisEventInput } from '../../../../plugin-sdk/contracts/eventBus.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../../../../plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  clampJournalLines,
  evaluateServerHealthAlerts,
  parseDfPosixOutput,
  parseDockerPsOutput,
  validateContainerName,
  validateUnitName,
} from '../domain/serverOpsPolicy.js'
import {
  createDeviceClientConnection, type DeviceFrame, type DeviceFramePayload,
  type DeviceInvocationContext, type InteractiveDeviceConnectionOptions,
} from './deviceClientConnection.js'
import { parseDeviceToolArguments, requiredArgument } from './deviceToolArguments.js'
import { createWsDeviceClientTransport } from './wsDeviceTransport.js'

export { createDeviceAutoUpdater, deriveHubHttpBaseUrl } from './deviceAutoUpdater.js'
export { loadDeviceCredential, saveDeviceCredential } from './deviceCredentialFile.js'

const execFileAsync = promisify(execFile)
const commandTimeoutMs = 30_000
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

type InteractiveHubFrame = DeviceFrame<'update_command' | 'update_available' | 'ui_notify' | 'task_progress' | 'presence_hint'>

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

export interface ServerOpsNodeOptions extends InteractiveDeviceConnectionOptions {
  readonly name: string
  readonly platform: 'linux_server' | 'nas'
  readonly agentId: string
  readonly allowlist?: ServerOpsAllowlistConfig
  readonly thresholds?: ServerOpsAlertThresholds
  readonly runCommand?: (command: string, args: readonly string[], timeoutMs: number) => Promise<CommandOutput>
  readonly readSystemInfo?: () => SystemInfo
  readonly inspectBackupDir?: (dir: string) => Promise<BackupStatus>
  readonly onEvent?: (event: JarvisEventInput) => void | Promise<void>
}

export interface ServerOpsNode extends ServerOpsNodeContract {
  sendFrame(frame: DeviceGatewayFrame): Promise<boolean>
  sendClientPrompt(input: DeviceFramePayload<'client_prompt'>): Promise<boolean>
  submitCrossDeviceTask(input: DeviceFramePayload<'task_submit'>): Promise<boolean>
  reportUpdateStatus(status: DeviceFramePayload<'update_status'>): Promise<boolean>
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

  async function invoke(frame: DeviceFrame<'invoke_tool'>, { respond }: DeviceInvocationContext): Promise<void> {
    let status: 'succeeded' | 'failed' = 'succeeded'
    let content: string
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1) throw new TypeError('Invalid invocation timeout')
      const tool = capabilities.find(tool => tool.name === frame.toolName)
      if (!tool) throw new TypeError('Unknown server operations tool')
      const input = parseDeviceToolArguments(frame.argumentsJson, tool)
      content = JSON.stringify(await runTool(frame.toolName, input, Math.min(frame.timeoutMs, commandTimeoutMs)))
    } catch (error) {
      status = 'failed'
      content = error instanceof Error ? error.message : 'Tool execution failed'
    }
    await respond(status, content)
  }

  const { connect, disconnect, isConnected, sendFrame } = createDeviceClientConnection(options, {
    deviceId, version, now, capabilities, invoke, interactive: options,
  })

  return {
    connect,
    disconnect,
    sendFrame,
    sendClientPrompt: input => sendFrame({ ...input, type: 'client_prompt' }),
    submitCrossDeviceTask: input => sendFrame({ ...input, type: 'task_submit' }),
    reportUpdateStatus: status => sendFrame({ ...status, type: 'update_status' }),
    getStatus() {
      return {
        deviceId,
        name: options.name,
        platform: options.platform,
        connected: isConnected(),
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
