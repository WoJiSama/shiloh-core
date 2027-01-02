import { createHash, randomUUID } from 'node:crypto'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { AccountChannel, AccountPoolRepository } from '../../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { lockScope } from '../../../packages/core/storage-sql/accounts/infrastructure/scoped.js'
import { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { createPlatformCli } from './platformCli.js'
import type { PlatformDeviceView } from './platformDevices.js'

const adapters = ['codex', 'agy', 'dsh'] as const
const sources = ['host', 'isolated-host', 'static-device', 'paired-device'] as const
type Adapter = typeof adapters[number]
type Source = typeof sources[number]
type BlockedReason = 'device_disabled' | 'device_offline' | 'workflow_unavailable' | 'profile_not_approved'
const documentKind = 'cli-channel-bindings'
const documentId = 'channels'
const channelPrefix = 'cli-v1:'
const channelIdPattern = /^cli-v1:[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/u
const bindingIdPattern = /^cli-binding:[A-Za-z0-9_-]{43}$/u
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u
const sensitiveLabel = /(?:[a-f\d]{32,}|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{8,}|\b(?:bearer|basic)\s|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b)/iu

export type CliInventoryItem = {
  bindingId: string
  source: Source
  adapter: Adapter
  deviceId: string
  deviceLabel: string
  workspaceLabel: string
  profileLabel: string
  version?: string
  permissions: { readOnly: boolean; controlledWrite: boolean }
  online: boolean | null
  busy: boolean | null
  workflowReady: boolean | null
  canBind: boolean
  blockedReason?: BlockedReason
}

type CliAccountChannel = Extract<AccountChannel, { track: 'cli' }>
export type CliManagedChannel = CliAccountChannel & {
  bindingId: string; revision: number; source: 'web'; canToggle: boolean; canDelete: boolean; bindingAvailable: boolean
}
type CliInventorySnapshot = {
  cliInventory: CliInventoryItem[]
  channels: CliManagedChannel[]
  cliHostStatus?: 'host_config_missing' | 'host_config_unavailable'
}
type Binding = { item: CliInventoryItem; target: Pick<CliAccountChannel, 'deviceId' | 'profileId' | 'provider'> }
type HostPolicy = Awaited<ReturnType<ReturnType<typeof createPlatformCli>['inventoryPolicy']>>
type BindingRecord = { channelId: string; bindingId: string; source: Source; ownerUserId: string; revision: number }
type ScopeState = {
  scope: DataScope
  documents: ScopedDocuments
  revision: number
  records: BindingRecord[]
  channels: Map<string, CliAccountChannel>
}
type Route = { priority: number; weight: number }
type Change =
  | ({ action: 'add-cli-channel'; bindingId: string; enabled: boolean } & Route)
  | ({ action: 'channel-route'; channelId: string; expectedRevision: number } & Route)
  | { action: 'toggle-channel'; channelId: string; enabled: boolean; expectedRevision: number }
  | { action: 'remove-cli-channel'; channelId: string; expectedRevision: number }
type Options = {
  db: SqlDatabase; actor: AuthorizationContext; rootScope: DataScope; pool: AccountPoolRepository
  cli: Pick<ReturnType<typeof createPlatformCli>, 'inventoryPolicy'>
  devices: Pick<PlatformDeviceView, 'inventoryPolicy'>
  deviceId: string; allowsText: (value: string) => boolean
}

const isPersonal = (source: Source) => source === 'paired-device' || source === 'isolated-host'
const invalid = () => new AgentConsoleError('invalid_request')
const conflict = () => new AgentConsoleError('conflict')
const forbidden = () => new AgentConsoleError('forbidden')
const notFound = () => new AgentConsoleError('not_found')
function exact(record: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) throw invalid()
}
function integer(value: unknown, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw invalid()
  return value
}
function boolean(value: unknown) {
  if (typeof value !== 'boolean') throw invalid()
  return value
}
function readChange(value: unknown): Change {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const record = value as Record<string, unknown>
  const { action, bindingId, channelId } = record
  if (action === 'add-cli-channel') {
    exact(record, ['action', 'bindingId', 'enabled', 'priority', 'weight', 'expectedRevision'])
    if (record.expectedRevision !== 0 || typeof bindingId !== 'string' || !idPattern.test(bindingId)) throw invalid()
    return { action, bindingId, enabled: boolean(record.enabled),
      priority: integer(record.priority, 0), weight: integer(record.weight, 1, 100) }
  }
  if (typeof channelId !== 'string' || !channelIdPattern.test(channelId)) throw invalid()
  const expectedRevision = integer(record.expectedRevision)
  const common = ['action', 'channelId', 'expectedRevision']
  switch (action) {
    case 'channel-route':
      exact(record, [...common, 'priority', 'weight'])
      return { action, channelId, expectedRevision,
        priority: integer(record.priority, 0), weight: integer(record.weight, 1, 100) }
    case 'toggle-channel':
      exact(record, [...common, 'enabled'])
      return { action, channelId, expectedRevision, enabled: boolean(record.enabled) }
    case 'remove-cli-channel':
      exact(record, common)
      return { action, channelId, expectedRevision }
    default: throw invalid()
  }
}

function isBindingRecord(value: unknown): value is BindingRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Partial<BindingRecord>
  return typeof row.channelId === 'string' && channelIdPattern.test(row.channelId) &&
    typeof row.bindingId === 'string' && bindingIdPattern.test(row.bindingId) &&
    typeof row.ownerUserId === 'string' && row.source !== undefined && sources.includes(row.source) &&
    typeof row.revision === 'number' && Number.isSafeInteger(row.revision) && row.revision > 0
}

function isSameTarget(channel: CliAccountChannel, binding: Binding | undefined): binding is Binding {
  return binding?.target.deviceId === channel.deviceId && binding.target.profileId === channel.profileId &&
    binding.target.provider === channel.provider
}

function canEnable(binding: Binding | undefined) {
  if (!binding?.item.canBind) return false
  const { source, online, workflowReady } = binding.item
  return online === true && (source === 'host' || source === 'isolated-host' || workflowReady === true)
}

export function createPlatformCliInventory({ db, actor, rootScope, pool, cli, devices, deviceId, allowsText }: Options) {
  const ownScope: DataScope = { tenantId: actor.tenantId, ownerUserId: actor.ownerUserId, actorUserId: actor.actorUserId }
  const sharedScope: DataScope = { ...rootScope, actorUserId: actor.actorUserId }
  const scopes = ownScope.ownerUserId === rootScope.ownerUserId ? [sharedScope] : [sharedScope, ownScope]
  const scopeFor = (source: Source) => isPersonal(source) ? ownScope : sharedScope
  const ownerAllowed = () => !actor.signal.aborted && actor.role === 'owner' && actor.trustDomain === 'owner' &&
    actor.tenantId === rootScope.tenantId && actor.ownerUserId === actor.actorUserId
  const ensureOwner = () => { if (!ownerAllowed()) throw forbidden() }

  function visible(record: BindingRecord, scope: DataScope) {
    if (record.ownerUserId !== scope.ownerUserId || scopeFor(record.source).ownerUserId !== scope.ownerUserId) return false
    return record.source !== 'host' || actor.ownerUserId === rootScope.ownerUserId
  }

  // Identifiers and labels can come from locally configured policies or paired-device names.
  function label(value: string, fallback: string) {
    return value.length <= 96 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._()-]*$/u.test(value) &&
      !sensitiveLabel.test(value) && allowsText(value) ? value : fallback
  }

  function safeVersion(value: string) {
    return /^(?:(?:codex(?:-cli)?|agy|dsh) )?v?\d{1,6}(?:\.\d{1,6}){0,3}(?:[-+][a-zA-Z0-9.-]{1,24})?$/u.test(value) &&
      !sensitiveLabel.test(value) && allowsText(value) ? value : undefined
  }

  function bindingRef(source: Source, pin: string) {
    const { tenantId, ownerUserId } = scopeFor(source)
    return 'cli-binding:' + createHash('sha256').update(JSON.stringify([tenantId, ownerUserId, source, pin])).digest('base64url')
  }

  async function resolveInventory(tx: SqlExecutor, host: HostPolicy | undefined) {
    const remote = await devices.inventoryPolicy(tx)
    ensureOwner()
    const bindings = new Map<string, Binding>()
    if (host && (host.source === 'isolated-host' || ownScope.ownerUserId === rootScope.ownerUserId)) {
      for (const profile of host.profiles) {
        const { adapter, workspaceId, readOnly, controlledWrite, busy } = profile
        const bindingId = bindingRef(host.source, profile.pin)
        const version = safeVersion(profile.version)
        const enabled = host.enabled && remote.hostEnabled
        const canBind = enabled && (readOnly || controlledWrite)
        bindings.set(bindingId, { target: { deviceId, profileId: workspaceId, provider: adapter }, item: {
          bindingId, source: host.source, adapter, deviceId: label(deviceId, 'host'),
          deviceLabel: host.source === 'isolated-host' ? 'Isolated host' : 'Host',
          workspaceLabel: label(workspaceId, 'Workspace'), profileLabel: adapter,
          ...(version === undefined ? {} : { version }), permissions: { readOnly, controlledWrite },
          online: true, busy, workflowReady: canBind ? null : false, canBind,
          ...(!enabled ? { blockedReason: 'device_disabled' } : !canBind ? { blockedReason: 'profile_not_approved' } : {}),
        } })
      }
    }
    for (const profile of remote.profiles) {
      const { source, adapter, deviceId, profileId, workspaceId, online, busy, workflowReady, enabled } = profile
      const bindingId = bindingRef(source, profile.pin)
      const publicDeviceId = label(deviceId, 'device')
      const blockedReason = !enabled ? 'device_disabled' : online === false ? 'device_offline' :
        workflowReady === false ? 'workflow_unavailable' : undefined
      bindings.set(bindingId, { target: { deviceId, profileId, provider: adapter }, item: {
        bindingId, source, adapter, deviceId: publicDeviceId, deviceLabel: label(profile.deviceLabel, publicDeviceId),
        workspaceLabel: label(workspaceId, 'Workspace'), profileLabel: label(profileId, adapter),
        permissions: { readOnly: true, controlledWrite: false }, online, busy, workflowReady, canBind: enabled,
        ...(blockedReason === undefined ? {} : { blockedReason }),
      } })
    }
    return { bindings, cliHostStatus: host?.status }
  }

  async function state(tx: SqlExecutor): Promise<ScopeState[]> {
    // Shared and personal reads acquire the same locks in the same order as writes.
    for (const scope of scopes) await lockScope(tx, scope)
    const result: ScopeState[] = []
    for (const scope of scopes) {
      const documents = new ScopedDocuments(db, scope)
      const document = await documents.read<unknown>(documentKind, documentId, tx)
      const records = document?.value ?? []
      if (!Array.isArray(records) || !records.every(isBindingRecord)) throw conflict()
      const channels = new Map<string, CliAccountChannel>()
      for (const channel of (await pool.snapshotIn(tx, scope)).channels) {
        if (channel.track === 'cli' && channelIdPattern.test(channel.channelId)) channels.set(channel.channelId, channel)
      }
      result.push({ scope, documents, revision: document?.revision ?? 0, records, channels })
    }
    return result
  }

  function mutationTarget(binding: Binding | undefined, enabled: boolean) {
    if (!binding?.item.canBind) throw forbidden()
    if (enabled && !canEnable(binding)) throw conflict()
    return binding
  }

  async function saveRecords(tx: SqlExecutor, partition: ScopeState, records: BindingRecord[]) {
    // ScopedDocuments caps its serialized payload at 1 MiB.
    if (Buffer.byteLength(JSON.stringify(records)) > 1048576) throw conflict()
    await partition.documents.save(documentKind, documentId, records, partition.revision, tx)
  }

  return {
    async snapshot(): Promise<CliInventorySnapshot> {
      if (!ownerAllowed()) return { cliInventory: [], channels: [] }
      const host = await cli.inventoryPolicy(actor.signal)
      ensureOwner()
      return db.transaction(async tx => {
        const partitions = await state(tx)
        const { bindings, cliHostStatus } = await resolveInventory(tx, host)
        const channels: CliManagedChannel[] = []
        for (const partition of partitions) {
          for (const record of partition.records) {
            if (!visible(record, partition.scope)) continue
            const channel = partition.channels.get(record.channelId)
            if (!channel || !adapters.some(adapter => adapter === channel.provider)) continue
            const binding = bindings.get(record.bindingId)
            const current = binding?.item.source === record.source && isSameTarget(channel, binding) ? binding : undefined
            const bindingAvailable = canEnable(current)
            channels.push({
              track: 'cli', channelId: channel.channelId, provider: channel.provider, priority: channel.priority,
              weight: channel.weight, enabled: channel.enabled, deviceId: current?.item.deviceId ?? 'unavailable',
              profileId: current ? label(current.target.profileId, current.item.adapter) : 'unavailable',
              bindingId: record.bindingId, revision: record.revision, source: 'web', bindingAvailable,
              canToggle: channel.enabled || bindingAvailable, canDelete: true,
            })
          }
        }
        return { cliInventory: [...bindings.values()].map(binding => binding.item), channels,
          ...(cliHostStatus === undefined ? {} : { cliHostStatus }) }
      }, { mode: 'write', signal: actor.signal })
    },

    async change(body: unknown, authorize: (tx: SqlExecutor) => Promise<void>): Promise<{ ok: true; channelId: string; revision: number }> {
      ensureOwner()
      const change = readChange(body)
      const needsBinding = change.action === 'add-cli-channel' || change.action === 'toggle-channel' && change.enabled
      // Local policy files are reloaded before acquiring any SQL locks.
      const host = needsBinding ? await cli.inventoryPolicy(actor.signal) : undefined
      ensureOwner()
      return db.transaction(async tx => {
        await authorize(tx)
        ensureOwner()
        const partitions = await state(tx)
        if (change.action === 'add-cli-channel') {
          const { bindings } = await resolveInventory(tx, host)
          const selected = bindings.get(change.bindingId)
          if (!selected) throw notFound()
          const binding = mutationTarget(selected, change.enabled)
          const { source } = binding.item
          const partition = partitions.find(item => item.scope.ownerUserId === scopeFor(source).ownerUserId)!
          if (partition.records.some(record => record.bindingId === change.bindingId)) throw conflict()
          const channelId = channelPrefix + randomUUID()
          const channel = { track: 'cli' as const, channelId, ...binding.target, enabled: change.enabled,
            priority: change.priority, weight: change.weight }
          const record = { channelId, bindingId: change.bindingId, source, ownerUserId: partition.scope.ownerUserId, revision: 1 }
          await pool.saveChannelIn(tx, partition.scope, channel, true)
          await saveRecords(tx, partition, [...partition.records, record])
          // A source can disappear while the account row and binding document are being written.
          const current = mutationTarget((await resolveInventory(tx, host)).bindings.get(record.bindingId), change.enabled)
          if (!isSameTarget(channel, current)) throw forbidden()
          await authorize(tx)
          ensureOwner()
          return { ok: true, channelId, revision: record.revision }
        }

        for (const partition of partitions) {
          const channel = partition.channels.get(change.channelId)
          const record = partition.records.find(item => item.channelId === change.channelId && visible(item, partition.scope))
          if (!channel || !record) continue
          if (change.expectedRevision !== record.revision || record.revision === Number.MAX_SAFE_INTEGER) throw conflict()
          const revision = record.revision + 1
          if (change.action === 'remove-cli-channel') {
            await pool.deleteChannelIn(tx, partition.scope, channel.channelId, 'cli')
            await saveRecords(tx, partition, partition.records.filter(item => item !== record))
          } else {
            const next = change.action === 'toggle-channel' ? { ...channel, enabled: change.enabled } :
              { ...channel, priority: change.priority, weight: change.weight }
            await pool.saveChannelIn(tx, partition.scope, next)
            await saveRecords(tx, partition, partition.records.map(item => item === record ? { ...record, revision } : item))
            if (change.action === 'toggle-channel' && change.enabled) {
              const binding = mutationTarget((await resolveInventory(tx, host)).bindings.get(record.bindingId), true)
              if (binding.item.source !== record.source || !isSameTarget(channel, binding)) throw forbidden()
            }
          }
          await authorize(tx)
          ensureOwner()
          return { ok: true, channelId: channel.channelId, revision }
        }
        throw notFound()
      }, { mode: 'write', signal: actor.signal })
    },
  }
}
