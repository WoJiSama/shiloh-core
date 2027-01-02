import { createHash, randomUUID } from 'node:crypto'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { integer, record } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { AccountPoolRepository, AccountChannel } from '../../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { lockScope } from '../../../packages/core/storage-sql/accounts/infrastructure/scoped.js'
import { ownerChatAlias, type openPlatformModels } from './platformModels.js'
import { SharedModelRegistry, type SharedModelBinding, modelSlots, imageSlots, singleSlots,
  sharedEndpoint, sharedCredential, sharedKeyId } from './platformSharedModelRegistry.js'

type Models = Awaited<ReturnType<typeof openPlatformModels>>
type ApiChannel = Extract<AccountChannel, { track: 'api' }>
type Authorize = (tx: SqlExecutor) => Promise<void>
type Stored = { schemaVersion: 1; channels: SharedModelBinding[]; recentCreates?: string[] }
const kind = 'shared-model-pool'
const key = 'channels'
const invalid = () => new AgentConsoleError('invalid_request')
const conflict = () => new AgentConsoleError('conflict')
const unavailable = () => new AgentConsoleError('unavailable')
const single = (slot: string) => singleSlots.some(name => name === slot)
const images = (slot: string) => imageSlots.some(name => name === slot)
const limit = (slot: string) => single(slot) ? 1 : images(slot) ? 8 : 16
const safeName = (value: unknown): value is string => typeof value === 'string' && value.trim() === value &&
  !!value && [...value].length <= 128 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)
const requestDigest = (id: string) => createHash('sha256').update(id).digest('hex')
// A key identical to protocol vocabulary would make the very response required
// to rotate it fail the public-text guard. Reject that collision before sealing.
const publicFields = [
  'slot-save', 'slot-test', 'slot-delete', 'toggle-channel', 'channel-route', 'expectedRevision',
  'management', 'sharedSlots', 'cliInventory', 'cliChannels', 'cliHostStatus', 'slotCapabilities',
  'runtimeSupported', 'policyEnabled', 'supportsMultiple', 'canCreate', 'canManagePublic', 'canRoutePublic',
  'canUsePrivate', 'privateChannels', 'chatReady', 'privateSelected', 'dailyBudgets', 'publicRemaining',
  'endpointRefs', 'channels', 'channelId', 'accountId', 'provider', 'priority', 'revision', 'effectiveState',
  'credentialConfigured', 'canToggle', 'canDelete', 'canEditEndpoint', 'canProbe', 'shared-v1:', sharedKeyId,
  'missing_credential', 'blocked_by_policy', 'configured', 'disabled', 'unavailable', 'cooldownUntil',
  'changedMs', 'latencyMs', 'modelListed', 'reachable', 'inconclusive', 'usedUnits', 'callCount', ...modelSlots,
]

function parse(input: unknown) {
  const identity = ['action', 'channelId', 'expectedRevision']
  const routeFields = ['priority', 'weight']
  const body = record(input, [...identity, ...routeFields, 'slot', 'baseUrl', 'model', 'apiKey', 'enabled', 'aliases', 'requestId'])
  const { action, channelId, expectedRevision, priority, weight, slot, model, baseUrl, apiKey, enabled, aliases, requestId } = body
  const creating = action === 'slot-save' && channelId === undefined
  integer(expectedRevision, creating ? 0 : 1, creating ? 0 : Number.MAX_SAFE_INTEGER)
  if (!creating && (typeof channelId !== 'string' || !/^shared-v1:[a-f0-9-]{36}$/u.test(channelId))) throw invalid()
  const id = { channelId: typeof channelId === 'string' ? channelId : 'shared-v1:' + randomUUID(), expectedRevision }
  if (action === 'slot-test' || action === 'slot-delete') {
    record(body, identity)
    return { ...id, action } as const
  }
  if (action === 'toggle-channel') {
    record(body, [...identity, 'enabled'])
    if (typeof enabled !== 'boolean') throw invalid()
    return { ...id, action, enabled } as const
  }
  integer(priority, 0, Number.MAX_SAFE_INTEGER)
  integer(weight, 1, 100)
  if (action === 'channel-route') {
    record(body, [...identity, ...routeFields])
    return { ...id, action, priority, weight } as const
  }
  if (action !== 'slot-save' || typeof slot !== 'string' || !modelSlots.some(name => name === slot) ||
    !safeName(model) || typeof baseUrl !== 'string' || typeof enabled !== 'boolean' ||
    (creating && !apiKey) || (apiKey !== undefined && apiKey !== '' &&
      (typeof apiKey !== 'string' || !/^[\x21-\x7e]{8,8192}$/u.test(apiKey))) ||
    (requestId !== undefined && (!creating || typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,128}$/u.test(requestId)))) throw invalid()
  const extra = aliases === undefined ? [] : aliases
  if (!Array.isArray(extra) || extra.length > 125 || new Set(extra).size !== extra.length ||
      extra.some(alias => !safeName(alias) || modelSlots.some(name => name === alias) ||
        [ownerChatAlias, '__proto__', 'constructor', 'prototype'].includes(alias))) throw invalid()
  const names: string[] = [slot, 'model', ...extra]
  if (slot === 'model') names.push(ownerChatAlias)
  return { ...id, action, slot, model, baseUrl, apiKey: apiKey || undefined, enabled, priority, weight,
    requestId, aliases: Object.fromEntries(names.map(alias => [alias, model])) } as const
}

/** One instance per Hub. Only the versioned public projection is shared between actor views. */
export async function openSharedModels(options: {
  db: SqlDatabase; scope: DataScope; pool: AccountPoolRepository; directory: string; instance: string
  env: NodeJS.ProcessEnv; host: Record<string, unknown>
}) {
  const { db, scope, pool } = options
  const registry = new SharedModelRegistry(options)
  const documents = new ScopedDocuments(db, scope)
  const semantic = options.host.semanticMemory as { enabled?: unknown; groupOnly?: unknown } | undefined
  const policyEnabled = (slot: string) => !slot.startsWith('semanticMemory.') ||
    semantic?.enabled === true && (slot !== 'semanticMemory.embedding' || semantic.groupOnly === false)
  const supported = (slot: string) => images(slot) || ['model', 'tools.search', 'semanticMemory.embedding'].includes(slot)
  const occupied = (models: Models, slot: string) => single(slot) &&
    models.endpointRefs.some(ref => models.staticSlot(ref) === slot)
  async function read(tx?: SqlExecutor) {
    const doc = await documents.read<Stored>(kind, key, tx)
    if (!doc) return { revision: 0, value: { schemaVersion: 1, channels: [] } as Stored }
    if (doc.value?.schemaVersion !== 1 || !Array.isArray(doc.value.channels)) throw unavailable()
    return doc
  }
  function publish(doc: Awaited<ReturnType<typeof read>>) {
    registry.publish(doc.revision, doc.value.channels)
  }
  publish(await read())

  async function snapshot(models: Models) {
    const { state, doc } = await db.transaction(async tx => {
      await lockScope(tx, scope)
      return { state: await pool.snapshotIn(tx, scope), doc: await read(tx) }
    }, { mode: 'write' })
    publish(doc)
    const rows = new Map(doc.value.channels.map(row => [row.channelId, row]))
    const slotCapabilities = modelSlots.map(slot => ({
      slot, runtimeSupported: supported(slot), policyEnabled: policyEnabled(slot), supportsMultiple: !single(slot),
      canCreate: !occupied(models, slot) && doc.value.channels.filter(item => item.slot === slot).length < limit(slot),
    }))
    function describe(channel: ApiChannel) {
      const row = rows.get(channel.channelId)
      const managed = row && channel.endpointRef === sharedEndpoint(row) && row.enabled === channel.enabled ? row : undefined
      const slot = managed?.slot ?? models.staticSlot(channel.endpointRef)
      const credentials = state.keys.filter(k => k.channelId === channel.channelId && models.credentialAvailable(channel, k))
      const configured = credentials.length > 0
      const blocked = !!slot && (!policyEnabled(slot) || !!managed && occupied(models, slot))
      const usable = credentials.some(k => (k.state === 'active' || k.state === 'cooling') && k.cooldownUntil <= Date.now())
      const effectiveState = !channel.enabled ? 'disabled' : !configured ? 'missing_credential' : blocked ? 'blocked_by_policy'
        : !usable ? credentials.some(k => k.state === 'cooling') ? 'cooling' : 'unavailable'
        : slot && !supported(slot) ? 'configured' : 'ready'
      const source = managed ? 'web' : channel.channelId.startsWith('v8-') ? 'host' : 'reference'
      return { slot, effectiveState, source, credentialConfigured: configured,
        canToggle: !!managed && (channel.enabled || configured && !occupied(models, managed.slot)),
        canDelete: !!managed, canEditEndpoint: !!managed, canProbe: configured,
        ...(managed ? { baseUrl: managed.baseUrl, model: managed.model, revision: managed.revision } : {}) }
    }
    return { ...state, slotCapabilities, describe }
  }

  async function change(input: unknown, actorUserId: string, models: Models, authorize: Authorize, signal: AbortSignal) {
    const change = parse(input)
    const { channelId, expectedRevision } = change
    const writerScope = { ...scope, actorUserId }
    const writer = new ScopedDocuments(db, writerScope)
    let committing = false
    const locked = <T>(run: (tx: SqlExecutor, doc: Awaited<ReturnType<typeof read>>, row?: SharedModelBinding) => Promise<T>) =>
      db.transaction(async tx => {
        await authorize(tx)
        await lockScope(tx, writerScope)
        const doc = await read(tx)
        const row = doc.value.channels.find(item => item.channelId === channelId)
        if (!row && expectedRevision) throw new AgentConsoleError('not_found')
        if ((row?.revision ?? 0) !== expectedRevision) throw conflict()
        const result = await run(tx, doc, row)
        await authorize(tx)
        signal.throwIfAborted()
        committing = true
        return result
      }, { mode: 'write', signal })

    if (change.action === 'slot-test') {
      const route = await locked(async (tx, _doc, row) => {
        if (!row || !registry.configured(row)) throw unavailable()
        const probe = await pool.claimProbeIn(tx, writerScope, channelId, sharedKeyId, Date.now(), 5000, true, true)
        if (!probe || probe.channel.track !== 'api' || probe.channel.endpointRef !== sharedEndpoint(row) ||
            probe.key.credentialRef !== sharedCredential(row)) throw conflict()
        return { channel: probe.channel, key: probe.key, model: row.model }
      })
      const start = Date.now()
      const { reachable, modelListed, failure } = await models.inspectShared(route, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      const latencyMs = Math.max(0, Date.now() - start)
      const inconclusive = modelListed === null && !failure
      await locked(async (tx, _doc, row) => {
        const delay = failure && failure !== 'rate_limited' && failure !== 'unavailable' ? 300_000 : 60_000
        if (!row || !await pool.finishProbeIn(tx, writerScope, route.key, Date.now(), latencyMs, failure, delay,
          !row.enabled || inconclusive)) throw conflict()
      })
      return { ok: true, channelId, revision: expectedRevision, reachable, modelListed, latencyMs, inconclusive }
    }

    // Validate and seal before taking SQL locks. Never bind a retained key to a different destination.
    let replacement: { baseUrl: string; sealed?: string } | undefined
    if (change.action === 'slot-save') {
      let baseUrl: string
      try { baseUrl = registry.normalize(change.baseUrl) } catch { throw invalid() }
      const fields = [baseUrl, change.baseUrl, change.model, change.slot, change.requestId ?? '', ...Object.keys(change.aliases)]
      if (fields.some(field => !models.allowsText(field) || change.apiKey && field.includes(change.apiKey))) throw invalid()
      if (change.apiKey) {
        const key = change.apiKey
        if (publicFields.some(field => field.includes(key))) throw invalid()
        try {
          replacement = { baseUrl, sealed: registry.seal({ channelId, slot: change.slot, baseUrl }, change.apiKey) }
        } catch { throw unavailable() }
      } else replacement = { baseUrl }
    }

    const secret = change.action === 'slot-save' ? change.apiKey : undefined
    const release = secret ? registry.reserveSecret(secret) : undefined
    try {
      const next = await locked(async (tx, doc, previous) => {
        const state = await pool.snapshotIn(tx, writerScope)
        const current = state.channels.find(item => item.channelId === channelId)
        if (previous && (current?.track !== 'api' || current.endpointRef !== sharedEndpoint(previous) ||
          current.enabled !== previous.enabled || !state.keys.some(k => k.channelId === channelId &&
            k.keyId === sharedKeyId && k.credentialRef === sharedCredential(previous)))) throw conflict()
        if (!previous && current) throw conflict()
        const channels = doc.value.channels.filter(item => item.channelId !== channelId)
        const revision = expectedRevision + 1
        const now = Date.now()
        let recentCreates = doc.value.recentCreates ?? []
        if (change.action === 'slot-delete') {
          await pool.deleteChannelIn(tx, writerScope, channelId, 'api')
        } else {
          let row: SharedModelBinding
          let route: ApiChannel
          if (change.action === 'slot-save' && replacement) {
            const { slot, model, enabled, aliases, weight, priority, requestId } = change
            const { baseUrl, sealed } = replacement
            if (previous && previous.slot !== slot) throw invalid()
            if (channels.filter(item => item.slot === slot).length >= limit(slot) ||
                occupied(models, slot) && (!previous || enabled)) throw conflict()
            if (!sealed && (!previous || previous.baseUrl !== baseUrl || !registry.configured(previous))) throw invalid()
            if (requestId) {
              const digest = requestDigest(requestId)
              if (recentCreates.includes(digest)) throw conflict()
              recentCreates = [...recentCreates.slice(-255), digest]
            }
            // Recheck under the lock against concurrently added secrets and already public metadata.
            if (![baseUrl, model, ...Object.keys(aliases)].every(text => models.allowsText(text)) ||
              secret && [JSON.stringify(state), ...models.endpointRefs, ...channels.flatMap(item => [item.baseUrl, item.model]),
                JSON.stringify({ ok: true, channelId, revision, enabled, priority, weight, aliases })]
                .some(text => !registry.allowsText(text))) throw invalid()
            row = { channelId, slot, baseUrl, model, enabled, revision, sealed: sealed ?? previous!.sealed,
              credentialGeneration: (previous?.credentialGeneration ?? 0) + (sealed ? 1 : 0),
              createdMs: previous?.createdMs ?? now, updatedMs: now }
            route = { channelId, track: 'api', provider: images(slot) ? 'images' : 'openai',
              endpointRef: sharedEndpoint(row), enabled, aliases, priority, weight }
          } else {
            if (!previous || current?.track !== 'api') throw invalid()
            const enabled = change.action === 'toggle-channel' ? change.enabled : previous.enabled
            if (enabled && (!registry.configured(previous) || occupied(models, previous.slot))) throw conflict()
            row = { ...previous, enabled, revision, updatedMs: now }
            route = { ...current, endpointRef: sharedEndpoint(row), enabled, ...(change.action === 'channel-route'
              ? { priority: change.priority, weight: change.weight } : {}) }
          }
          await pool.saveChannelIn(tx, writerScope, route, !previous)
          if (replacement?.sealed) await pool.saveKeyIn(tx, writerScope, channelId, sharedKeyId, sharedCredential(row), now)
          else await pool.invalidateProbeIn(tx, writerScope, channelId, sharedKeyId)
          channels.push(row)
        }
        const value: Stored = { schemaVersion: 1, channels, recentCreates }
        if (Buffer.byteLength(JSON.stringify(value)) > 1_048_576) throw new AgentConsoleError('body_too_large')
        const version = await writer.save(kind, key, value, doc.revision, tx)
        return { value, revision: version }
      })
      publish(next)
      return { ok: true, channelId, revision: expectedRevision + 1 }
    } catch (error) {
      if (!committing) throw error
      // An interrupted COMMIT cannot safely be retried. Reconcile from the durable version.
      try { publish(await read()) } catch { throw unavailable() }
      throw new AgentConsoleError('commit_outcome_unknown')
    } finally { release?.() }
  }
  return { registry, snapshot, change }
}
