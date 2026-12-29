import { createHash } from 'node:crypto'
import { lstatSync, openSync, closeSync, constants, fstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { WorkflowClaim, WorkflowCompletion } from '../../../packages/core/contracts/workflows.js'
import { createSqlExecutionStore, transactionExecutions } from '../../../packages/core/storage-sql/execution/infrastructure/execution.js'
import type { DataScope, SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import {
  createWorkflowDeviceBridge, sessionPrefix, type WorkflowDevicePolicy,
} from '../../../packages/core/control-plane/workflows/infrastructure/workflowDeviceBridge.js'
export { WorkflowDeviceError } from '../../../packages/core/control-plane/workflows/infrastructure/workflowDeviceBridge.js'

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u
const hash = /^[a-f0-9]{64}$/u

function id(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value)
}
function shape(value: unknown, keys: readonly string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}
type DeviceConfiguration = WorkflowDevicePolicy | (Omit<WorkflowDevicePolicy, 'tokenSha256'> & { enrolled: true })
function devices(filename: string | undefined): DeviceConfiguration[] {
  if (!filename) return []
  if (!path.isAbsolute(filename)) throw new Error('Workflow device configuration must be an absolute local path')
  const info = lstatSync(filename)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 128 * 1024 ||
      (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) ||
      path.relative(path.resolve(filename), realpathSync.native(filename))) {
    throw new Error('Workflow device configuration is not a private regular file')
  }
  const descriptor = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let data: unknown
  try {
    const current = fstatSync(descriptor)
    if (current.dev !== info.dev || current.ino !== info.ino || current.size > 128 * 1024) throw new Error('Workflow device configuration changed during open')
    data = JSON.parse(readFileSync(descriptor, 'utf8'))
  } catch { throw new Error('Invalid workflow device configuration') }
  finally { closeSync(descriptor) }

  if (!shape(data, ['devices'])) throw new Error('Invalid workflow device configuration')
  const entries = (data as { devices: DeviceConfiguration[] }).devices
  if (!Array.isArray(entries) || entries.length > 64) throw new Error('Invalid workflow device configuration')
  const identities = new Set<string>()
  const tokens = new Set<string>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid workflow device enrollment')
    const paired = 'enrolled' in entry
    if (!shape(entry, ['deviceId', 'tokenSha256', 'workspaces', 'name', 'platform', 'kind', 'createdAt', 'enrolled']) || !id(entry.deviceId) ||
        identities.has(entry.deviceId) || (paired && entry.enrolled !== true) ||
        (paired ? 'tokenSha256' in entry || !/^node-[a-f0-9-]{36}$/u.test(entry.deviceId) :
          typeof entry.tokenSha256 !== 'string' || !hash.test(entry.tokenSha256) || tokens.has(entry.tokenSha256)) ||
        (entry.name !== undefined && (typeof entry.name !== 'string' || !entry.name.trim() ||
          Buffer.byteLength(entry.name) > 128 || /[\x00-\x1f\x7f]/u.test(entry.name))) ||
        (entry.platform !== undefined && !['windows', 'macos', 'linux'].includes(entry.platform)) ||
        (entry.kind !== undefined && !['Desktop', 'HostAgent'].includes(entry.kind)) ||
        (entry.createdAt !== undefined && (!Number.isSafeInteger(entry.createdAt) || entry.createdAt <= 0 || entry.createdAt > Date.now())) ||
        !Array.isArray(entry.workspaces) || !entry.workspaces.length || entry.workspaces.length > 64) {
      throw new Error('Invalid workflow device enrollment')
    }
    identities.add(entry.deviceId)
    if (!paired) tokens.add(entry.tokenSha256)
    const profiles = new Set<string>()
    for (const item of entry.workspaces) {
      if (!shape(item, ['workspaceId', 'profileId', 'adapter', 'sessionId', 'allowWrite', 'allowNativeSubagents', 'worktreeId', 'runId', 'childId']) ||
          !id(item.workspaceId) || !id(item.profileId) || !['codex', 'agy', 'dsh'].includes(item.adapter) ||
          !id(item.sessionId) || (item.childId !== undefined && (!item.allowWrite || !id(item.childId))) ||
          (item.allowWrite !== undefined && typeof item.allowWrite !== 'boolean') ||
          (item.allowNativeSubagents !== undefined && typeof item.allowNativeSubagents !== 'boolean') ||
          (item.allowNativeSubagents && !item.allowWrite) ||
          (item.allowWrite ? !id(item.worktreeId) || !id(item.runId) : item.worktreeId !== undefined || item.runId !== undefined)) {
        throw new Error('Invalid workflow device profile')
      }
      const key = JSON.stringify([item.workspaceId, item.adapter, item.runId ?? '', item.childId ?? ''])
      if (profiles.has(key)) throw new Error('Duplicate workflow device workspace')
      profiles.add(key)
    }
  }
  return entries
}

export function createPlatformDevices(options: {
  db: SqlDatabase
  scope: DataScope
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  allowsText: (text: string) => boolean
  allowInsecureHttp?: boolean | (() => boolean)
  trustedProxyHost?: () => string | undefined
  complete: (claim: WorkflowClaim, result: WorkflowCompletion) => Promise<unknown>
}) {
  const { db, scope } = options
  const store = createSqlExecutionStore(db)
  const profiles = devices(options.env.SHILOH_WORKFLOW_DEVICES_CONFIG)
  const configured = profiles.filter((device): device is WorkflowDevicePolicy => 'tokenSha256' in device)
  const statusDevices=new Set<string>()
  const metadata = new Map(configured.map(entry => [entry.deviceId, {
    name: entry.name ?? entry.deviceId, platform: entry.platform ?? '', kind: entry.kind ?? 'Desktop',
    createdAt: entry.createdAt ?? null,
  }]))
  const trustedProxyIp = options.env.SHILOH_TRUSTED_PROXY_IP?.trim() || undefined
  const bridge = createWorkflowDeviceBridge({ ...options, devices: configured,
    allowInsecureHttp: options.allowInsecureHttp ?? (() => options.env.SHILOH_ALLOW_INSECURE_HTTP === '1'),
    ...(options.trustedProxyHost ? { trustedProxyHost: options.trustedProxyHost } : {}),
    ...(trustedProxyIp ? { trustedProxyIp } : {}),
    ledger: {
      async lease(claim, deviceId) {
        const executionId = claim.leaseId
        return db.transaction(async tx => {
          const run = await store.getExecution({ ...scope, executionId }, tx)
          if (!run || run.status !== 'running' || run.taskId !== claim.stepId || run.correlationId !== claim.runId ||
              run.deviceId !== deviceId || run.workspaceId !== claim.node.target?.workspaceId) return
          const lease = await transactionExecutions(tx, {}).getLease({ ...scope, executionId, leaseGeneration: run.leaseGeneration })
          if (lease && lease.deviceId === deviceId && lease.revokedAt === null && lease.expiresAt > Date.now() &&
              lease.expiresAt === claim.leaseUntilMs) return lease.leaseGeneration
        }, { mode: 'read' })
      },
      async complete(claim, result) { await options.complete(claim, result) },
      async sessionPrefix(deviceId, executionId) {
        const run = await store.getExecution({ ...scope, executionId })
        if (!run || run.deviceId !== deviceId) return
        const adapter = run.policyVersion === 'deepseekHarness' ? 'dsh' : run.policyVersion
        if (adapter === 'codex' || adapter === 'agy' || adapter === 'dsh') return sessionPrefix(deviceId, run.workspaceId, adapter)
      },
      async hasReceipt(input, result) {
        const evidence = createHash('sha256').update(JSON.stringify(result)).digest('hex')
        const receipts = await store.listReceipts({ ...scope, executionId: input.executionId })
        return receipts.some(item => item.source === 'device' && item.deviceId === input.deviceId &&
          item.leaseGeneration === input.leaseGeneration && item.status === input.status && item.evidenceSha256 === evidence)
      },
    },
  })
  return {
    ...bridge,
    transferAllowed:(deviceId:string)=>metadata.get(deviceId)?.kind==='Desktop' && !statusDevices.has(deviceId),
    isStatic: (deviceId: string, tokenSha256: string) =>
      configured.some(item => item.deviceId === deviceId || item.tokenSha256 === tokenSha256),
    addPaired(device: Omit<WorkflowDevicePolicy, 'workspaces'>, statusOnly: boolean) {
      const profile = profiles.find(row => 'enrolled' in row && row.deviceId === device.deviceId)
      bridge.registerPaired({ ...device, workspaces: statusOnly ? [] : profile?.workspaces ?? [] })
      if(statusOnly) statusDevices.add(device.deviceId)
      metadata.set(device.deviceId, {name:device.name ?? device.deviceId, platform:device.platform ?? '',
        kind:device.kind ?? 'Desktop', createdAt:device.createdAt ?? null})
    },
    removePaired(deviceId: string) {
      bridge.revokePaired(deviceId)
      statusDevices.delete(deviceId)
      metadata.delete(deviceId)
    },
    nodesList() {
      return { sshReady: false, upgradeReady: false, nodes: bridge.status().map(device => ({
        ...device, name: metadata.get(device.deviceId)!.name, platform: metadata.get(device.deviceId)!.platform, transport: 'workflow' as const,
        status: device.busy ? 'running' : device.online ? 'online' : 'offline',
      })) }
    },
    enrollmentList(self: { deviceId: string; name: string; kind: 'HubSelfNode'; environment: 'container' | 'process' }) {
      return { self, managedBy: 'platform' as const, devices: bridge.status().map(device => ({
        ...device, ...metadata.get(device.deviceId)!, status: 'approved' as const, expiresAt: null,
      })) }
    },
  }
}
