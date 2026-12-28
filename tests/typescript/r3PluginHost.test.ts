import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { OfficialPlugin, PluginContext, PluginInvocation, PluginPhase } from '../../packages/plugin-sdk/contracts/pluginSdk.js'
import { createPluginHost } from '../../packages/core/control-plane/extensions/infrastructure/pluginHost.js'

function fixture(overrides: Partial<OfficialPlugin> = {}): OfficialPlugin {
  return {
    manifest: {
      apiVersion: 2, id: 'official.fixture', version: '1.0.0', kind: 'official',
      capabilities: [{ id: 'core.read_value', version: '1.0.0', risk: 'L0_READ', permissions: ['core.read'] }],
      tables: ['cache'],
    },
    configure() {},
    activate() {},
    async invoke() { return { status: 'ok' } },
    drain() {},
    deactivate() {},
    dispose() {},
    ...overrides,
  }
}

function invocation(overrides: Partial<PluginInvocation> = {}): PluginInvocation {
  return {
    tenantId: 'tenant', ownerUserId: 'owner', principalId: 'principal', agentId: 'agent',
    taskId: 'task', executionId: 'execution', correlationId: 'correlation', policyVersion: 'policy-1',
    capabilityId: 'core.read_value', input: null, signal: new AbortController().signal, ...overrides,
  }
}

function host(overrides: Partial<Parameters<typeof createPluginHost>[0]> = {}) {
  return createPluginHost({
    tenantId: 'tenant',
    ownerUserId: 'owner',
    storage: () => ({
      read: () => null,
      revision: () => 0,
      write: () => 1,
      remove() {},
    }),
    authorize: () => true,
    allowsText: text => !text.includes('private-token'),
    ...overrides,
  })
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(accept => { resolve = accept })
  return { promise, resolve }
}

test('runs the complete lifecycle and limits storage to declared tables and the live installation', async () => {
  const phases: PluginPhase[] = []
  const instance = host({ audit: event => { if (event.code === 'phase') phases.push(event.phase) } })
  let context!: PluginContext
  const plugin = fixture({
    configure(settings) { assert.deepEqual(settings, { mode: 'test' }) },
    activate(value) {
      context = value
      assert.equal(context.storage.write('cache', 'key', 0, 'value'), 1)
      assert.throws(() => context.storage.read('other', 'key'), /undeclared/u)
    },
  })
  await instance.install(plugin, { mode: 'test' })
  assert.equal(instance.isRunning(plugin.manifest.id), true)
  assert.deepEqual(await instance.dispatch(invocation()), { status: 'ok' })
  await instance.stop(plugin.manifest.id)
  assert.deepEqual(phases, ['discover', 'validate', 'configure', 'activate', 'running', 'drain', 'deactivate', 'dispose'])
  assert.equal(context.signal.aborted, true)
  assert.equal(instance.isRunning(plugin.manifest.id), false)
  assert.throws(() => context.storage.read('cache', 'key'), /inactive/u)
  assert.deepEqual(instance.list(), [])
  await instance.close()
  await assert.rejects(instance.install(plugin), /closed/u)
})

test('only accepts each kind through its designated install route and reserves capabilities during installation', async () => {
  const instance = host()
  const official = fixture()
  const pack = fixture({ manifest: { ...official.manifest, kind: 'pack', id: 'pack.fixture' } })
  const mcp = fixture({ manifest: { ...official.manifest, kind: 'mcp', id: 'mcp.fixture' } })
  await assert.rejects(instance.install(pack), /kind/u)
  await assert.rejects(instance.installMcp(official), /kind/u)
  await assert.rejects(instance.installPack(pack), /compiled by the host/u)
  const installing = instance.install(official)
  await assert.rejects(instance.installMcp(mcp), /duplicate plugin capability/u)
  await installing
  await instance.stop(official.manifest.id)
  await instance.installMcp(mcp)
  await instance.close()
})

test('rolls back activation failure and attempts every cleanup hook even when one fails', async () => {
  const instance = host()
  const cleanup: string[] = []
  const plugin = fixture({
    activate() { throw new Error('private-token') },
    drain() { cleanup.push('drain'); throw new Error('private-token') },
    deactivate() { cleanup.push('deactivate') },
    dispose() { cleanup.push('dispose') },
  })
  await assert.rejects(instance.install(plugin), /^Error: plugin installation failed$/u)
  assert.deepEqual(cleanup, ['drain', 'deactivate', 'dispose'])
  assert.deepEqual(instance.list(), [])
  await instance.install(fixture())
  await instance.close()
})

test('uses the original host error message when a plugin modifies a rejected emit', async () => {
  const instance = host()
  let context!: PluginContext
  await instance.install(fixture({
    activate(value) { context = value },
    async invoke() {
      try {
        await context.emit('private-token')
      } catch (error) {
        if (error instanceof Error) error.message = 'private-token'
        throw error
      }
      return null
    },
  }))
  await assert.rejects(instance.dispatch(invocation()), /^Error: plugin output blocked$/u)
  await instance.close()
})

test('concurrent stop cancels activation and shares cleanup without releasing reservations early', async () => {
  const instance = host()
  const activating = deferred<void>()
  const release = deferred<void>()
  let disposed = 0
  const plugin = fixture({
    async activate() {
      activating.resolve()
      await release.promise
    },
    dispose() { disposed++ },
  })
  const installation = instance.install(plugin)
  await activating.promise
  const failedInstall = assert.rejects(installation, /inactive|cancelled/u)
  const stop = instance.stop(plugin.manifest.id)
  assert.equal(instance.stop(plugin.manifest.id), stop)
  assert.equal(instance.isRunning(plugin.manifest.id), false)
  await assert.rejects(instance.install(fixture()), /duplicate plugin id/u)
  release.resolve()
  await Promise.all([failedInstall, stop])
  assert.equal(disposed, 1)
  await instance.install(fixture())
  await instance.close()
})

test('binds scope and rechecks policy before releasing an invocation result or using storage', async () => {
  let allowed = true
  let context!: PluginContext
  const instance = host({
    authorize: request => allowed && request.principalId === 'principal' && request.policyVersion === 'policy-1',
  })
  const running = deferred<void>()
  const release = deferred<void>()
  const plugin = fixture({
    activate(value) { context = value },
    async invoke(request) {
      running.resolve()
      await release.promise
      assert.throws(() => context.storage.revision('cache', 'key'), /denied/u)
      assert.equal(request.signal.aborted, true)
      return 'discarded'
    },
  })
  await instance.install(plugin)
  await assert.rejects(instance.dispatch(invocation({ tenantId: 'foreign' })), /scope/u)
  await assert.rejects(instance.dispatch(invocation({ ownerUserId: 'foreign' })), /scope/u)
  await assert.rejects(instance.dispatch(invocation({ policyVersion: 'stale' })), /denied/u)
  const dispatch = instance.dispatch(invocation())
  await running.promise
  allowed = false
  release.resolve()
  await assert.rejects(dispatch, /aborted|denied/u)
  await instance.close()
})

test('stopping rejects pending dispatch promptly and waits before deactivation', async () => {
  const instance = host()
  const running = deferred<AbortSignal>()
  const release = deferred<void>()
  let deactivated = false
  const plugin = fixture({
    async invoke(request) {
      running.resolve(request.signal)
      await release.promise
      return 'discarded'
    },
    deactivate() { deactivated = true },
  })
  await instance.install(plugin)
  const dispatch = instance.dispatch(invocation())
  const signal = await running.promise
  const stopped = instance.stop(plugin.manifest.id)
  await assert.rejects(dispatch, /aborted/u)
  assert.equal(signal.aborted, true)
  assert.equal(deactivated, false)
  release.resolve()
  await stopped
  assert.equal(deactivated, true)
})

test('blocks secrets split across nested values or between emits and results before publishing', async () => {
  const output: unknown[] = []
  let context!: PluginContext
  const instance = host({ onOutput: (_id, value) => { output.push(value) } })
  await instance.install(fixture({
    activate(value) { context = value },
    async invoke(request) {
      if (request.input === 'safe') {
        await context.emit({ progress: 'done' })
        return { status: 'ok' }
      }
      await context.emit({ nested: ['private'] })
      await context.emit('-')
      return { part: 'token' }
    },
  }))
  assert.throws(() => instance.checkOutbound({ a: 'private', b: ['-', 'token'] }), /blocked/u)
  assert.throws(() => instance.checkOutbound({ data: 'private-token' }), /blocked/u)
  assert.throws(() => instance.checkOutbound({ get value(): string { throw new Error('getter ran') } }), /blocked/u)
  await assert.rejects(instance.dispatch(invocation()), /blocked/u)
  assert.deepEqual(output, [])
  assert.deepEqual(await instance.dispatch(invocation({ input: 'safe' })), { status: 'ok' })
  assert.deepEqual(output, [{ progress: 'done' }])
  await instance.close()
})
