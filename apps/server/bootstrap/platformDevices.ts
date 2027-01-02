import { createHash } from 'node:crypto'
import { lstatSync, openSync, closeSync, constants, fstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { PetAction, PetReply, PetState } from '../../../packages/core/contracts/deviceProtocolV2.js'
import type { WorkflowClaim, WorkflowCompletion } from '../../../packages/core/contracts/workflows.js'
import { pairedDeviceStore } from '../../../packages/core/storage-sql/execution/infrastructure/deviceEnrollment.js'
import { createSqlExecutionStore, transactionExecutions } from '../../../packages/core/storage-sql/execution/infrastructure/execution.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { hasCapability, ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import {
  createWorkflowDeviceBridge, sessionPrefix, WorkflowDeviceError, type DeviceReceipt, type WorkflowDevicePolicy,
} from '../../../packages/core/control-plane/workflows/infrastructure/workflowDeviceBridge.js'
export { WorkflowDeviceError }

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u
const hash = /^[a-f0-9]{64}$/u
const receiptStatus = (result: WorkflowCompletion) =>
  result.status === 'success' ? 'succeeded' : result.status === 'failure' ? 'failed' : 'unknown'

function id(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value)
}
function shape(value: unknown, keys: readonly string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}
type DeviceConfiguration = WorkflowDevicePolicy | (Omit<WorkflowDevicePolicy, 'tokenSha256'> & { enrolled: true })
type DevicePermission = 'read' | 'execute' | 'administer'
type PetHandler = (deviceId: string, action: PetAction) => Promise<PetReply>
type SelfNode = { deviceId: string; name: string; kind: 'HubSelfNode'; environment: 'container' | 'process' }
type DeviceCliInventory = {
  hostEnabled: boolean
  profiles: {
    source: 'static-device' | 'paired-device'; deviceId: string; deviceLabel: string
    adapter: 'codex' | 'agy' | 'dsh'; workspaceId: string; profileId: string; pin: string
    enabled: boolean; online: boolean | null; busy: boolean | null; workflowReady: boolean | null
  }[]
}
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
  wakeOwner?: (userId: string) => Promise<void>
  allowsText: (text: string) => boolean
  allowInsecureHttp?: boolean | (() => boolean)
  trustedProxyHost?: () => string | undefined
  complete: (claim: WorkflowClaim, result: WorkflowCompletion, scope?: DataScope) => Promise<unknown>
}) {
  const { db, scope } = options
  const store = createSqlExecutionStore(db)
  const profiles = devices(options.env.SHILOH_WORKFLOW_DEVICES_CONFIG)
  const configured = profiles.filter((device): device is WorkflowDevicePolicy => 'tokenSha256' in device)
  const staticIds = new Set(configured.map(device => device.deviceId))
  const disabledNodes = new Set<string>()
  let selfId: string | undefined
  let controlWrite = Promise.resolve()
  const documents = new ScopedDocuments(db, scope)
  const isControlled = (deviceId: string) => staticIds.has(deviceId) || deviceId === selfId
  const hostEnabled = () => selfId === undefined || !disabledNodes.has(selfId)
  async function initializeControls(deviceId: string) {
    if (!id(deviceId) || staticIds.has(deviceId)) throw new Error('Invalid HubSelfNode identity')
    const state = await documents.read<string[]>('device-controls', 'disabled')
    disabledNodes.clear()
    for (const disabled of state?.value ?? []) if (staticIds.has(disabled) || disabled === deviceId) disabledNodes.add(disabled)
    selfId = deviceId
  }
  const owners = new Map<string, string>()
  const suspendedUsers = new Set<string>()
  const restrictedUsers = new Set<string>()
  const restrictedSsh = new Set<string>()
  const statusDevices = new Set<string>()
  const upgradeDevices = new Set<string>()
  const petHandlers = new Map<string, PetHandler>()
  const metadata = new Map(configured.map(entry => [entry.deviceId, {
    name: entry.name ?? entry.deviceId, platform: entry.platform ?? '', kind: entry.kind ?? 'Desktop',
    createdAt: entry.createdAt ?? null,
  }]))
  const enabled = (deviceId: string) => {
    if (disabledNodes.has(deviceId)) return false
    const userId = owners.get(deviceId)
    if (userId === undefined) return true
    const restricted = upgradeDevices.has(deviceId) ? restrictedSsh : restrictedUsers
    return !suspendedUsers.has(userId) && !restricted.has(userId)
  }
  const privateDesktop = (deviceId: string) => owners.has(deviceId) && enabled(deviceId) &&
    metadata.get(deviceId)?.kind === 'Desktop' && !statusDevices.has(deviceId)
  const canExecute = (deviceId: string, subject: DataScope) =>
    subject.tenantId === scope.tenantId && !suspendedUsers.has(subject.ownerUserId) &&
    (staticIds.has(deviceId) || owners.get(deviceId) === subject.ownerUserId && enabled(deviceId))

  async function receiptScope(input: Pick<DeviceReceipt, 'deviceId' | 'executionId' | 'leaseGeneration'>, sql: SqlExecutor = db) {
    const rows = await sql.query<{ owner_user_id: string; actor_user_id: string }>(
      'SELECT r.owner_user_id,r.actor_user_id FROM sql_exec_runs r JOIN sql_exec_leases l ON l.tenant_id=r.tenant_id ' +
      'AND l.owner_user_id=r.owner_user_id AND l.execution_id=r.execution_id AND l.lease_generation=r.lease_generation ' +
      'WHERE r.tenant_id=? AND r.execution_id=? AND r.lease_generation=? AND l.device_id=? LIMIT 2',
      [scope.tenantId, input.executionId, input.leaseGeneration, input.deviceId])
    if (rows.length === 1) {
      const { owner_user_id: ownerUserId, actor_user_id: actorUserId } = rows[0]!
      const subject = { tenantId: scope.tenantId, ownerUserId, actorUserId }
      if (canExecute(input.deviceId, subject)) return subject
    }
  }

  const trustedProxyIp = options.env.SHILOH_TRUSTED_PROXY_IP?.trim() || undefined
  const bridge = createWorkflowDeviceBridge({ ...options, devices: configured, rootScope: scope, enabled, privateDesktop, canExecute,
    onConnected(deviceId) {
      const userId = owners.get(deviceId)
      if (userId && privateDesktop(deviceId) && bridge.petDevices().includes(deviceId))
        void options.wakeOwner?.(userId).catch(() => undefined)
    },
    allowInsecureHttp: options.allowInsecureHttp ?? (() => options.env.SHILOH_ALLOW_INSECURE_HTTP === '1'),
    ...(options.trustedProxyHost ? { trustedProxyHost: options.trustedProxyHost } : {}),
    ...(trustedProxyIp ? { trustedProxyIp } : {}),
    ledger: {
      async lease(claim, deviceId, subject) {
        const executionId = claim.leaseId
        return db.transaction(async tx => {
          const run = await store.getExecution({ ...subject, executionId }, tx)
          if (!run || run.status !== 'running' || run.taskId !== claim.stepId || run.correlationId !== claim.runId ||
              run.deviceId !== deviceId || run.workspaceId !== claim.node.target?.workspaceId) return
          const lease = await transactionExecutions(tx, {}).getLease({ ...subject, executionId, leaseGeneration: run.leaseGeneration })
          if (lease && lease.deviceId === deviceId && lease.revokedAt === null && lease.expiresAt > Date.now() &&
              lease.expiresAt === claim.leaseUntilMs) {
            const durable = await receiptScope({ deviceId, executionId, leaseGeneration: lease.leaseGeneration }, tx)
            if (durable?.ownerUserId === subject.ownerUserId && durable.actorUserId === subject.actorUserId) return lease.leaseGeneration
          }
        }, { mode: 'read' })
      },
      async complete(claim, result, subject) { await options.complete(claim, result, subject) },
      async releaseBriefing(claim, deviceId, leaseGeneration, subject) {
        await store.releaseWorkflowBriefing({ ...subject, executionId: claim.leaseId, deviceId, leaseGeneration,
          phase: claim.phase ?? 'run', now: Date.now() })
      },
      receiptScope,
      async briefingUnreleased(input, subject) {
        return db.transaction(async tx => {
          const bound = await receiptScope(input, tx)
          if (bound?.ownerUserId !== subject.ownerUserId || bound.actorUserId !== subject.actorUserId) return false
          const intent = await store.getDispatchIntent({ ...subject, executionId: input.executionId }, tx)
          return intent !== null && intent.state !== 'ready' && !!intent.payload && typeof intent.payload === 'object' &&
            'workflowBriefing' in intent.payload && intent.payload.workflowBriefing === 'pending'
        }, { mode: 'read' })
      },
      async sessionPrefixes(input, subject) {
        const run = await store.getExecution({ ...subject, executionId: input.executionId })
        if (!run || run.deviceId !== input.deviceId || run.leaseGeneration !== input.leaseGeneration) return []
        const adapter = run.policyVersion === 'deepseekHarness' ? 'dsh' : run.policyVersion
        if (adapter !== 'codex' && adapter !== 'agy' && adapter !== 'dsh') return []
        const prefixes = [sessionPrefix(input.deviceId, run.workspaceId, adapter, subject)]
        if (subject.ownerUserId === scope.ownerUserId) prefixes.push(sessionPrefix(input.deviceId, run.workspaceId, adapter))
        return prefixes
      },
      async hasReceipt(input, subject, results) {
        const evidence = new Map(results.map(result =>
          [createHash('sha256').update(JSON.stringify(result)).digest('hex'), receiptStatus(result)] as const))
        const receipts = await store.listReceipts({ ...subject, executionId: input.executionId })
        return receipts.some(item => item.source === 'device' && item.deviceId === input.deviceId &&
          item.leaseGeneration === input.leaseGeneration && evidence.get(item.evidenceSha256) === item.status)
      },
      archiveReceipt(input, subject, result) {
        if (!canExecute(input.deviceId, subject)) throw new WorkflowDeviceError('forbidden')
        return store.archiveWorkflowReceipt({ ...subject, deviceId: input.deviceId, executionId: input.executionId,
          leaseGeneration: input.leaseGeneration, status: receiptStatus(result), hasPlan: input.workflowPlan !== undefined,
          planRejected: result.output?.errors?.[0] === 'workflow_plan_rejected',
          evidenceSha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'), now: Date.now() })
      },
    },
  })
  bridge.onPet(async (deviceId, action) => {
    const owner = owners.get(deviceId)
    if (owner && privateDesktop(deviceId) && !petHandlers.has(owner)) await options.wakeOwner?.(owner)
    const handler = privateDesktop(deviceId) ? petHandlers.get(owners.get(deviceId)!) : undefined
    if (!handler) throw new WorkflowDeviceError('forbidden')
    return handler(deviceId, action)
  })

  function view(actor?: AuthorizationContext) {
    const subject = actor ?? scope
    const inScope = () => actor === undefined || actor.tenantId === scope.tenantId && actor.ownerUserId === actor.actorUserId &&
      !actor.signal.aborted && !suspendedUsers.has(actor.ownerUserId)
    const privateAllowed = (deviceId: string) => inScope() && owners.get(deviceId) === subject.ownerUserId && enabled(deviceId) &&
      (!actor || hasCapability(actor, 'personal.devices'))
    const allows = (deviceId: string, permission: DevicePermission) => {
      if (!inScope()) return false
      if (!staticIds.has(deviceId)) return privateAllowed(deviceId)
      return !actor || actor.role === 'owner' || actor.deviceAcl?.[deviceId]?.includes(permission) === true ||
        permission !== 'execute' && hasCapability(actor, 'host.manage')
    }
    const canAdminister = (deviceId: string) => isControlled(deviceId) && inScope() &&
      (!actor || actor.role === 'owner' || actor.deviceAcl?.[deviceId]?.includes('administer') === true ||
        hasCapability(actor, 'host.manage'))
    const status = () => bridge.status().filter(device => !actor || allows(device.deviceId, 'read'))
    const transferAllowed = (deviceId: string) => privateAllowed(deviceId) && privateDesktop(deviceId)
    async function inventoryPolicy(tx: SqlExecutor): Promise<DeviceCliInventory> {
      if (!inScope() || options.signal.aborted) return { hostEnabled: false, profiles: [] }
      const controls = await documents.read<string[]>('device-controls', 'disabled', tx)
      const disabled = new Set(controls?.value)
      const hasPairedProfiles = profiles.some(policy => 'enrolled' in policy && privateAllowed(policy.deviceId))
      const approved = new Set(hasPairedProfiles ? (await pairedDeviceStore(db, subject).list(tx))
        .filter(device => device.status === 'approved' && !device.preauthorized).map(device => device.deviceId) : [])
      const observed = new Map(status().map(device => [device.deviceId, device]))
      const items: DeviceCliInventory['profiles'] = []
      for (const policy of profiles) {
        const { deviceId } = policy
        const paired = 'enrolled' in policy
        if (!allows(deviceId, 'read') || !allows(deviceId, 'execute') ||
            paired && (!approved.has(deviceId) || statusDevices.has(deviceId))) continue
        const state = observed.get(deviceId)
        const active = enabled(deviceId) && !disabled.has(deviceId)
        for (const profile of policy.workspaces) {
          // A worktree or child grant is specific to its original run.
          if (profile.allowWrite || profile.runId || profile.childId || profile.worktreeId) continue
          items.push({
            source: paired ? 'paired-device' : 'static-device', deviceId,
            deviceLabel: metadata.get(deviceId)?.name ?? deviceId,
            adapter: profile.adapter, workspaceId: profile.workspaceId, profileId: profile.profileId,
            pin: createHash('sha256').update(JSON.stringify([deviceId, profile.workspaceId, profile.profileId,
              profile.adapter, profile.sessionId])).digest('hex'),
            enabled: active, online: state?.online ?? null, busy: state?.online ? state.busy : null,
            workflowReady: state?.workflowReady ?? null,
          })
        }
      }
      return { hostEnabled: hostEnabled() && (selfId === undefined || !disabled.has(selfId)), profiles: items }
    }
    return {
      allows,
      inventoryPolicy,
      controls: () => [...staticIds, ...(selfId === undefined ? [] : [selfId])].filter(canAdminister)
        .map(deviceId => ({ deviceId, enabled: enabled(deviceId) })),
      setStaticEnabled(deviceId: string, active: boolean, assertCurrent: (tx: SqlExecutor) => Promise<void>) {
        const write = controlWrite.then(async () => {
          await db.transaction(async tx => {
            await assertCurrent(tx)
            if (!canAdminister(deviceId)) throw new AgentConsoleError('forbidden')
            const writer = new ScopedDocuments(db, { ...scope, actorUserId: subject.actorUserId })
            const state = await writer.read<string[]>('device-controls', 'disabled', tx)
            const next = new Set(state?.value)
            if (active) next.delete(deviceId)
            else next.add(deviceId)
            if (next.size !== (state?.value.length ?? 0)) {
              await writer.save('device-controls', 'disabled', [...next], state?.revision ?? 0, tx)
            }
          }, { mode: 'write' })
          if (active) disabledNodes.delete(deviceId)
          else {
            disabledNodes.add(deviceId)
            if (staticIds.has(deviceId)) bridge.disconnect(deviceId)
          }
          return { deviceId, enabled: active }
        })
        controlWrite = write.then(() => {}, () => {})
        return write
      },
      status,
      online: () => bridge.online().filter(deviceId => allows(deviceId, 'execute')),
      eligible(claim: WorkflowClaim) {
        const deviceId = claim.node.target?.deviceId
        return !!deviceId && allows(deviceId, 'execute') && bridge.eligible(claim, subject)
      },
      execute(claim: WorkflowClaim, abort: AbortSignal, publish: (text: string) => void): Promise<WorkflowCompletion> {
        const deviceId = claim.node.target?.deviceId
        if (!deviceId || !allows(deviceId, 'execute')) {
          return Promise.resolve({ leaseId: claim.leaseId, status: 'failure', notStarted: true,
            output: { errors: ['workflow_device_unavailable'] } })
        }
        return bridge.execute(claim, abort, publish, subject)
      },
      secure: bridge.secure,
      authenticate: (deviceId: string, token: string) =>
        (!actor || allows(deviceId, 'read')) && bridge.authenticate(deviceId, token),
      transferAllowed,
      petDevices: () => bridge.petDevices().filter(transferAllowed),
      sendPet: (deviceId: string, frame: PetState) => transferAllowed(deviceId) && bridge.sendPet(deviceId, frame),
      onPet(handler: PetHandler) {
        if (inScope() && (!actor || hasCapability(actor, 'personal.devices'))) {
          const scoped: PetHandler = (deviceId, action) => {
            if (!transferAllowed(deviceId)) throw new WorkflowDeviceError('forbidden')
            return handler(deviceId, action)
          }
          petHandlers.set(subject.ownerUserId, scoped)
          actor?.signal.addEventListener('abort', () => {
            if (petHandlers.get(subject.ownerUserId) === scoped) petHandlers.delete(subject.ownerUserId)
          }, {once:true})
        }
      },
      nodesList() {
        return { sshReady: false, upgradeReady: false, nodes: status().map(device => ({
          ...device, name: metadata.get(device.deviceId)!.name, platform: metadata.get(device.deviceId)!.platform, transport: 'workflow' as const,
          status: device.busy ? 'running' : device.online ? 'online' : 'offline',
        })) }
      },
      enrollmentList(self: SelfNode) {
        return { self, managedBy: 'platform' as const, devices: status().map(device => ({
          ...device, ...metadata.get(device.deviceId)!, status: 'approved' as const, expiresAt: null,
        })) }
      },
    }
  }

  return {
    ...view(),
    initializeControls,
    hostEnabled,
    close: bridge.close,
    attachToHttpServer: bridge.attachToHttpServer,
    claimBriefing: bridge.claimBriefing,
    forActor: (actor: AuthorizationContext) => view(actor),
    ownerOf: (deviceId: string) => owners.get(deviceId),
    staticIds: () => [...staticIds],
    isStatic: (deviceId: string, tokenSha256: string) =>
      configured.some(item => item.deviceId === deviceId || item.tokenSha256 === tokenSha256),
    addPaired(device: Omit<WorkflowDevicePolicy, 'workspaces'>, statusOnly: boolean, userId = scope.ownerUserId, upgrade = false) {
      const profile = profiles.find(row => 'enrolled' in row && row.deviceId === device.deviceId)
      bridge.registerPaired({ ...device, workspaces: statusOnly ? [] : profile?.workspaces ?? [] })
      owners.set(device.deviceId, userId)
      if(statusOnly) statusDevices.add(device.deviceId)
      if(upgrade) upgradeDevices.add(device.deviceId)
      metadata.set(device.deviceId, {name:device.name ?? device.deviceId, platform:device.platform ?? '',
        kind:device.kind ?? 'Desktop', createdAt:device.createdAt ?? null})
    },
    removePaired(deviceId: string) {
      bridge.revokePaired(deviceId)
      owners.delete(deviceId)
      statusDevices.delete(deviceId)
      upgradeDevices.delete(deviceId)
      metadata.delete(deviceId)
    },
    suspendUser(userId: string) {
      suspendedUsers.add(userId)
      bridge.cancelUser(userId)
      for (const [deviceId, owner] of owners) if (owner === userId) bridge.disconnect(deviceId)
    },
    resumeUser(userId: string, personalAllowed = true, sshAllowed = true) {
      suspendedUsers.delete(userId)
      if (personalAllowed) restrictedUsers.delete(userId)
      else restrictedUsers.add(userId)
      if (sshAllowed) restrictedSsh.delete(userId)
      else restrictedSsh.add(userId)
      for (const [deviceId, owner] of owners) if (owner === userId && !enabled(deviceId)) bridge.disconnect(deviceId)
    },
  }
}

export type PlatformDeviceView = ReturnType<ReturnType<typeof createPlatformDevices>['forActor']>
