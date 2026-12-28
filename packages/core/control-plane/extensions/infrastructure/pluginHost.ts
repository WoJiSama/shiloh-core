import { getScenePackMetadata } from './scenePack.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { addAbortListener } from 'node:events'
import { types } from 'node:util'

import { SHILOH_PLUGIN_API } from '../../../../plugin-sdk/contracts/pluginSdk.js'
import type {
  CapabilityDeclaration, OfficialPlugin, PluginData, PluginInvocation, PluginManifest, PluginPhase,
  PluginStorage, WorkDispatcher,
} from '../../../../plugin-sdk/contracts/pluginSdk.js'
import {
  validatePluginId, validatePluginStorageKey, validatePluginSubject, validatePluginTable,
} from '../../../contracts/modules/storage/domain/pluginNamespace.js'

interface PluginHostOptions {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly storage: (manifest: PluginManifest, isCurrent: () => boolean) => PluginStorage
  readonly authorize: (request: PluginInvocation, capability: CapabilityDeclaration, manifest: PluginManifest) => boolean
  readonly allowsText: (text: string) => boolean
  readonly onOutput?: (pluginId: string, value: PluginData) => Promise<void> | void
  readonly audit?: (event: { pluginId: string, phase: PluginPhase, code: string }) => void
}

export interface PluginHost extends WorkDispatcher {
  /** Called by host composition with a trusted in-process official plugin. */
  install(plugin: OfficialPlugin, settings?: PluginData): Promise<void>
  /** Called by host composition with a host-compiled declarative adapter. */
  installPack(plugin: OfficialPlugin): Promise<void>
  /** Called by host composition with an approved host MCP connector. */
  installMcp(plugin: OfficialPlugin): Promise<void>
  stop(pluginId: string): Promise<void>
  close(): Promise<void>
  list(): readonly { manifest: PluginManifest, phase: PluginPhase }[]
  isRunning(pluginId: string): boolean
  checkOutbound(value: PluginData): PluginData
}

interface Entry {
  readonly plugin: OfficialPlugin
  readonly manifest: PluginManifest
  readonly lifetime: AbortController
  readonly pending: Set<Promise<PluginData>>
  phase: PluginPhase
  startedActivation: boolean
  installing?: Promise<void>
  cleaning?: Promise<void>
  stopping?: Promise<void>
}

interface OutputScope {
  readonly entry: Entry
  readonly check: () => void
  readonly emitted: PluginData[]
  bytes: number
  accepting: boolean
  blocked: boolean
}

const maxOutputBytes = 1024 * 1024
const maxOutputDepth = 64
const maxEmits = 1024

const safeHostErrors = new WeakMap<object, string>()

function hostError(message: string): Error {
  const error = new Error(message)
  safeHostErrors.set(error, message)
  return error
}

function protectError(error: unknown, fallback: string): Error {
  return hostError(typeof error === 'object' && error !== null ? safeHostErrors.get(error) ?? fallback : fallback)
}

function immutableManifest(input: PluginManifest, kind: PluginManifest['kind']): PluginManifest {
  if (input.apiVersion !== SHILOH_PLUGIN_API || input.kind !== kind) throw hostError('invalid plugin kind or SDK version')
  const id = validatePluginId(input.id)
  const version = validatePluginSubject(input.version)
  if (!Array.isArray(input.capabilities) || !Array.isArray(input.tables)) throw hostError('invalid plugin manifest')
  const capabilities = Array.from(input.capabilities, (capability: CapabilityDeclaration) => {
    const risk = capability.risk
    if (risk !== 'L0_READ' && risk !== 'L1_SAFE_WRITE' && risk !== 'L2_CONFIRM_REQUIRED') {
      throw hostError('invalid plugin risk')
    }
    if (!Array.isArray(capability.permissions)) throw hostError('invalid plugin permissions')
    const permissions = Array.from(capability.permissions, validatePluginSubject)
    if (new Set(permissions).size !== permissions.length) throw hostError('duplicate plugin permissions')
    return Object.freeze({
      id: validatePluginSubject(capability.id),
      version: validatePluginSubject(capability.version),
      risk,
      permissions: Object.freeze(permissions),
    })
  })
  if (new Set(capabilities.map(capability => capability.id)).size !== capabilities.length) {
    throw hostError('duplicate plugin capability')
  }
  const tables = Array.from(input.tables, validatePluginTable)
  if (new Set(tables).size !== tables.length) throw hostError('duplicate plugin table')
  return Object.freeze({
    apiVersion: SHILOH_PLUGIN_API, id, version, kind,
    capabilities: Object.freeze(capabilities),
    tables: Object.freeze(tables),
  })
}

function snapshotOutput(input: unknown, allowsText: (text: string) => boolean): { value: PluginData, bytes: number } {
  const pieces: string[] = []
  let bytes = 0
  const ancestors = new Set<object>()
  const invalid = () => hostError('invalid plugin output')

  function append(piece: string): void {
    bytes += Buffer.byteLength(piece)
    if (bytes > maxOutputBytes) throw hostError('plugin output exceeds size limit')
    pieces.push(piece)
  }

  function checkString(value: string): void {
    if (value.length > maxOutputBytes) throw hostError('plugin output exceeds size limit')
    if (value && allowsText(value) !== true) throw hostError('plugin output blocked')
    append(JSON.stringify(value))
  }

  function visit(value: unknown, depth: number): void {
    if (depth > maxOutputDepth) throw invalid()
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
      append(JSON.stringify(value))
      return
    }
    if (typeof value === 'string') {
      checkString(value)
      return
    }
    if (typeof value !== 'object' || !value || types.isProxy(value) || ancestors.has(value)) throw invalid()
    const keys = Reflect.ownKeys(value)
    const array = Array.isArray(value)
    const prototype = Object.getPrototypeOf(value)
    if (array ? prototype !== Array.prototype || keys.length !== value.length + 1
      : prototype !== Object.prototype && prototype !== null) throw invalid()
    ancestors.add(value)
    append(array ? '[' : '{')
    let count = 0
    for (const key of keys) {
      if (array && key === 'length') continue
      if (typeof key !== 'string' || array && key !== String(count)) throw invalid()
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw invalid()
      if (count++) append(',')
      if (!array) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw invalid()
        checkString(key)
        append(':')
      }
      visit(field.value, depth + 1)
    }
    append(array ? ']' : '}')
    ancestors.delete(value)
  }

  visit(input, 0)
  const json = pieces.join('')
  if (allowsText(json) !== true) throw hostError('plugin output blocked')
  return { value: JSON.parse(json) as PluginData, bytes }
}

function checkOutputGroup(values: readonly PluginData[], allowsText: (text: string) => boolean): void {
  const leaves: string[] = []
  function collect(value: PluginData): void {
    if (typeof value === 'string') leaves.push(value)
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect)
  }
  values.forEach(collect)
  const combined = leaves.join('')
  if (combined && allowsText(combined) !== true) throw hostError('plugin output blocked')
}

export function createPluginHost(options: PluginHostOptions): PluginHost {
  const tenantId = validatePluginSubject(options.tenantId)
  const ownerUserId = validatePluginSubject(options.ownerUserId)
  const entries = new Map<string, Entry>()
  const capabilities = new Map<string, Entry>()
  const outputScope = new AsyncLocalStorage<OutputScope>()
  let closing: Promise<void> | undefined

  function audit(pluginId: string, phase: PluginPhase, code: string): void {
    try {
      if (options.audit) options.audit({ pluginId: options.allowsText(pluginId) === true ? pluginId : 'redacted', phase, code })
    } catch {
      // Audit observers are isolated from plugin lifecycle and dispatch.
    }
  }

  function transition(entry: Entry, phase: PluginPhase): void {
    entry.phase = phase
    audit(entry.manifest.id, phase, 'phase')
  }

  function isCurrent(entry: Entry): boolean {
    return !closing && !entry.lifetime.signal.aborted && entries.get(entry.manifest.id) === entry &&
      (entry.phase === 'activate' || entry.phase === 'running')
  }

  function assertCurrent(entry: Entry): void {
    if (!isCurrent(entry)) throw hostError('plugin is inactive')
  }

  function scopedStorage(entry: Entry): PluginStorage {
    const port = options.storage(entry.manifest, () => isCurrent(entry))
    const tables = new Set(entry.manifest.tables)
    function check(table: string, key: string): void {
      assertCurrent(entry)
      const scope = outputScope.getStore()
      if (scope?.entry === entry) scope.check()
      if (!tables.has(table)) throw hostError('undeclared plugin table')
      validatePluginStorageKey(key)
    }
    return Object.freeze<PluginStorage>({
      read(table, key) {
        check(table, key)
        return port.read(table, key)
      },
      revision(table, key) {
        check(table, key)
        return port.revision(table, key)
      },
      write(table, key, expectedRevision, value) {
        check(table, key)
        return port.write(table, key, expectedRevision, value)
      },
      remove(table, key, expectedRevision) {
        check(table, key)
        port.remove(table, key, expectedRevision)
      },
    })
  }

  async function emit(entry: Entry, value: PluginData): Promise<void> {
    const scope = outputScope.getStore()
    if (scope?.entry !== entry || !scope.accepting) throw hostError('plugin output scope is inactive')
    scope.check()
    try {
      const snapshot = snapshotOutput(value, options.allowsText)
      scope.bytes += snapshot.bytes
      if (scope.bytes > maxOutputBytes || scope.emitted.length >= maxEmits) {
        throw hostError('plugin output exceeds size limit')
      }
      scope.emitted.push(snapshot.value)
    } catch {
      scope.blocked = true
      audit(entry.manifest.id, entry.phase, 'output_blocked')
      throw hostError('plugin output blocked')
    }
  }

  function newOutputScope(entry: Entry, check: () => void): OutputScope {
    return { entry, check, emitted: [], bytes: 0, accepting: true, blocked: false }
  }

  async function publish(scope: OutputScope, result?: PluginData): Promise<void> {
    scope.check()
    if (scope.blocked) throw hostError('plugin output blocked')
    checkOutputGroup(result === undefined ? scope.emitted : [...scope.emitted, result], options.allowsText)
    for (const value of scope.emitted) {
      scope.check()
      await options.onOutput?.(scope.entry.manifest.id, value)
    }
    scope.check()
  }

  function cleanup(entry: Entry): Promise<void> {
    if (entry.cleaning) return entry.cleaning
    entry.cleaning = Promise.resolve().then(async () => {
      let failed = false
      async function run(phase: PluginPhase, callback: () => void | Promise<void>): Promise<void> {
        transition(entry, phase)
        try {
          await callback.call(entry.plugin)
        } catch {
          failed = true
          audit(entry.manifest.id, phase, 'cleanup_failed')
        }
      }
      entry.lifetime.abort()
      try {
        if (entry.startedActivation) {
          await run('drain', entry.plugin.drain)
          await Promise.allSettled(entry.pending)
          await run('deactivate', entry.plugin.deactivate)
        }
        await run('dispose', entry.plugin.dispose)
      } finally {
        for (const capability of entry.manifest.capabilities) capabilities.delete(capability.id)
        entries.delete(entry.manifest.id)
      }
      if (failed) throw hostError('plugin cleanup failed')
    })
    return entry.cleaning
  }

  async function install(plugin: OfficialPlugin, kind: PluginManifest['kind'], settings: PluginData): Promise<void> {
    if (closing) throw hostError('plugin host is closed')
    const manifest = immutableManifest(plugin.manifest, kind)
    if (entries.has(manifest.id)) throw hostError('duplicate plugin id')
    if (manifest.capabilities.some(capability => capabilities.has(capability.id))) {
      throw hostError('duplicate plugin capability')
    }
    const entry: Entry = {
      plugin, manifest, lifetime: new AbortController(), pending: new Set(),
      phase: 'discover', startedActivation: false,
    }
    entries.set(manifest.id, entry)
    for (const capability of manifest.capabilities) capabilities.set(capability.id, entry)

    entry.installing = Promise.resolve().then(async () => {
      function checkInstallation(): void {
        if (closing || entry.lifetime.signal.aborted) throw hostError('plugin installation cancelled')
      }
      try {
        transition(entry, 'discover')
        transition(entry, 'validate')
        checkInstallation()
        transition(entry, 'configure')
        checkInstallation()
        await plugin.configure(settings)
        checkInstallation()

        transition(entry, 'activate')
        checkInstallation()
        const storage = scopedStorage(entry)
        checkInstallation()
        const scope = newOutputScope(entry, () => assertCurrent(entry))
        entry.startedActivation = true
        try {
          await outputScope.run(scope, () => plugin.activate(Object.freeze({
            storage, signal: entry.lifetime.signal, emit: (value: PluginData) => emit(entry, value),
          })))
        } finally {
          scope.accepting = false
        }
        await publish(scope)
        checkInstallation()
        transition(entry, 'running')
        checkInstallation()
      } catch (error) {
        audit(manifest.id, entry.phase, 'installation_failed')
        await cleanup(entry).catch(() => undefined)
        throw protectError(error, 'plugin installation failed')
      }
    })
    return entry.installing
  }

  function stop(pluginId: string): Promise<void> {
    const entry = entries.get(pluginId)
    if (!entry) return Promise.resolve()
    if (!entry.stopping) {
      entry.stopping = Promise.resolve().then(async () => {
        await entry.installing?.catch(() => undefined)
        await cleanup(entry)
      })
      entry.lifetime.abort()
    }
    return entry.stopping
  }

  function close(): Promise<void> {
    closing ??= Promise.resolve().then(async () => {
      const outcomes = await Promise.allSettled([...entries.keys()].map(stop))
      if (outcomes.some(outcome => outcome.status === 'rejected')) throw hostError('plugin host cleanup failed')
    })
    return closing
  }

  function checkOutbound(value: PluginData): PluginData {
    try {
      const snapshot = snapshotOutput(value, options.allowsText)
      checkOutputGroup([snapshot.value], options.allowsText)
      return snapshot.value
    } catch {
      throw hostError('plugin output blocked')
    }
  }

  async function dispatch(incoming: PluginInvocation): Promise<PluginData> {
    if (closing) throw hostError('plugin host is closed')
    const callerSignal = incoming.signal
    const controller = new AbortController()
    const entry = capabilities.get(incoming.capabilityId)
    const capability = entry?.manifest.capabilities.find(item => item.id === incoming.capabilityId)
    if (!entry || !capability || entry.phase !== 'running') throw hostError('plugin capability is unavailable')
    const cancellation = AbortSignal.any([callerSignal, entry.lifetime.signal])
    const signal = AbortSignal.any([cancellation, controller.signal])
    if (signal.aborted) throw hostError('plugin invocation aborted')
    const request: PluginInvocation = Object.freeze({
      tenantId: incoming.tenantId,
      principalId: incoming.principalId,
      ownerUserId: incoming.ownerUserId,
      agentId: incoming.agentId,
      taskId: incoming.taskId,
      executionId: incoming.executionId,
      correlationId: incoming.correlationId,
      policyVersion: incoming.policyVersion,
      capabilityId: incoming.capabilityId,
      input: incoming.input,
      signal,
    })
    if (request.tenantId !== tenantId || request.ownerUserId !== ownerUserId || request.capabilityId !== capability.id) {
      throw hostError('invalid plugin invocation scope')
    }
    for (const subject of [request.principalId, request.agentId, request.taskId, request.executionId,
      request.correlationId, request.policyVersion]) validatePluginSubject(subject)

    const check = (): void => {
      if (signal.aborted) throw hostError('plugin invocation aborted')
      assertCurrent(entry)
      let allowed = false
      try {
        allowed = options.authorize(request, capability, entry.manifest) === true
      } catch {
        // Policy exceptions deny the request.
      }
      if (!allowed) {
        controller.abort()
        throw hostError('plugin invocation denied')
      }
      if (signal.aborted) throw hostError('plugin invocation aborted')
      assertCurrent(entry)
    }

    const scope = newOutputScope(entry, check)
    const work = Promise.resolve().then(async () => {
      check()
      let result: PluginData
      try {
        result = await outputScope.run(scope, () => entry.plugin.invoke(request))
      } finally {
        scope.accepting = false
      }
      check()
      try {
        const snapshot = snapshotOutput(result, options.allowsText)
        if (scope.bytes + snapshot.bytes > maxOutputBytes) throw hostError('plugin output exceeds size limit')
        await publish(scope, snapshot.value)
        return snapshot.value
      } catch (error) {
        audit(entry.manifest.id, entry.phase, 'output_failed')
        throw protectError(error, 'plugin output failed')
      }
    }).catch((error: unknown) => {
      audit(entry.manifest.id, entry.phase, 'invocation_failed')
      throw protectError(error, 'plugin invocation failed')
    }).finally(() => {
      entry.pending.delete(work)
      controller.abort()
    })

    entry.pending.add(work)
    return new Promise<PluginData>((resolve, reject) => {
      const observation = addAbortListener(cancellation, () => reject(hostError('plugin invocation aborted')))
      void work.then(resolve, reject).finally(() => observation[Symbol.dispose]())
    })
  }

  return {
    install: (plugin, settings = null) => install(plugin, 'official', settings),
    async installPack(plugin) {
      if (!getScenePackMetadata(plugin)) throw hostError('pack must be compiled by the host')
      await install(plugin, 'pack', null)
    },
    installMcp: plugin => install(plugin, 'mcp', null),
    stop,
    close,
    list: () => [...entries.values()].map(({ manifest, phase }) => ({ manifest, phase })),
    isRunning: pluginId => {
      const entry = entries.get(pluginId)
      return !closing && entry?.phase === 'running' && isCurrent(entry)
    },
    checkOutbound,
    dispatch,
  }
}
