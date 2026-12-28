import type {
  ServerOpsAlertThresholds,
  ServerOpsContainerEntry,
  ServerOpsDiskEntry,
  ServerOpsHealthSnapshot,
} from '../../../contracts/serverOpsNode.js'
import type { JarvisEventInput } from '../../../../plugin-sdk/contracts/eventBus.js'

const unitPattern = /^[a-zA-Z0-9][a-zA-Z0-9@_.-]{0,63}$/u
const containerPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u

function allowlisted(value: string, list: readonly string[] | undefined, label: string): string {
  if (!Array.isArray(list) || !list.length || !list.includes(value)) throw new TypeError(`${label} is not allowlisted`)
  return value
}

export function validateUnitName(unit: string, allowlist?: readonly string[]): string {
  if (typeof unit !== 'string' || !unitPattern.test(unit) || unit.includes('..')) {
    throw new TypeError('Invalid systemd unit name')
  }
  return allowlisted(unit, allowlist, 'Systemd unit')
}

export function validateContainerName(name: string, allowlist?: readonly string[]): string {
  if (typeof name !== 'string' || !containerPattern.test(name) || name.includes('..')) {
    throw new TypeError('Invalid container name')
  }
  return allowlisted(name, allowlist, 'Container')
}

export function clampJournalLines(lines: unknown, maxLines = 100): number {
  const limit = Number.isFinite(maxLines) ? Math.max(1, Math.min(200, Math.trunc(maxLines))) : 100
  const requested = typeof lines === 'number' && Number.isFinite(lines) ? Math.trunc(lines) : 40
  return Math.max(1, Math.min(limit, requested))
}

const pseudoFilesystems = new Set(['tmpfs', 'devtmpfs', 'overlay'])

export function parseDfPosixOutput(stdout: string): ServerOpsDiskEntry[] {
  const entries: ServerOpsDiskEntry[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^(.+?)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)%\s+(.+)$/u.exec(line.trimStart())
    if (!match) continue
    const [, filesystem, size, used, available, percent, mount] = match
    if (!filesystem || !mount?.trim() || pseudoFilesystems.has(filesystem)) continue
    const sizeKb = Number(size)
    const usedKb = Number(used)
    const availableKb = Number(available)
    const usePercent = Number(percent)
    if (![sizeKb, usedKb, availableKb, usePercent].every(Number.isSafeInteger)) continue
    entries.push({ filesystem, mount, sizeKb, usedKb, availableKb, usePercent })
  }
  return entries
}

export function parseDockerPsOutput(stdout: string): ServerOpsContainerEntry[] {
  const entries: ServerOpsContainerEntry[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const fields = line.split('\t')
    const [name, state, status, image] = fields
    if (fields.length !== 4 || !name || !state || status === undefined) continue
    entries.push({ name, state, status, ...(image ? { image } : {}) })
  }
  return entries
}

function usageSeverity(usage: number, warn: number, critical: number): 'warn' | 'critical' | undefined {
  if (usage >= critical) return 'critical'
  if (usage >= warn) return 'warn'
}

export function evaluateServerHealthAlerts(input: {
  agentId: string
  deviceId: string
  snapshot: ServerOpsHealthSnapshot
  thresholds?: ServerOpsAlertThresholds
}): JarvisEventInput[] {
  const { agentId, deviceId, snapshot, thresholds = {} } = input
  const { diskWarnPercent = 85, diskCriticalPercent = 95, memoryWarnPercent = 88, memoryCriticalPercent = 95, loadPerCpuWarn = 2 } = thresholds
  const alerts: JarvisEventInput[] = []
  const base = {
    category: 'device_alert',
    source: 'server_ops',
    trustDomain: 'owner',
    agentId,
    scope: { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: deviceId },
    occurredAt: snapshot.checkedAt,
  } as const

  for (const disk of snapshot.disks) {
    const severity = usageSeverity(disk.usePercent, diskWarnPercent, diskCriticalPercent)
    if (!severity) continue
    alerts.push({
      ...base,
      severity,
      title: `Disk usage on ${disk.mount}`,
      summary: `${disk.mount} is ${disk.usePercent}% full`,
      dedupeKey: `ops:${deviceId}:disk:${disk.mount}`,
      payload: { ...disk },
    })
  }

  const { memoryUsedPercent, cpuCount, loadAvg1m } = snapshot
  const memorySeverity = usageSeverity(memoryUsedPercent, memoryWarnPercent, memoryCriticalPercent)
  if (memorySeverity) alerts.push({
    ...base,
    severity: memorySeverity,
    title: 'High memory usage',
    summary: `Memory usage is ${memoryUsedPercent.toFixed(1)}%`,
    dedupeKey: `ops:${deviceId}:memory`,
    payload: { memoryUsedPercent },
  })

  const loadPerCpu = loadAvg1m / cpuCount
  if (cpuCount > 0 && Number.isFinite(loadPerCpu) && loadPerCpu >= loadPerCpuWarn) alerts.push({
    ...base,
    severity: 'warn',
    title: 'High load average',
    summary: `Load per CPU is ${loadPerCpu.toFixed(2)}`,
    dedupeKey: `ops:${deviceId}:load`,
    payload: { loadAvg1m, cpuCount, loadPerCpu },
  })

  for (const container of snapshot.containers) {
    if (container.state !== 'exited' && container.state !== 'dead' && !/unhealthy/iu.test(container.status)) continue
    alerts.push({
      ...base,
      severity: 'critical',
      title: `Container ${container.name} requires attention`,
      summary: `${container.name} is ${container.state} (${container.status})`,
      dedupeKey: `ops:${deviceId}:container:${container.name}`,
      payload: { ...container },
    })
  }
  return alerts
}
