import { createHash, randomUUID } from 'node:crypto'
import { AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { compileScenePack, matchesPackSchema } from '../../../packages/core/control-plane/extensions/infrastructure/scenePack.js'
import { hasCapability } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import { batchInspectionPack, hubBatchHealth } from '../../../plugins/batch-inspection/index.js'
import { hubHealth, inspectionPack } from '../../../plugins/hub-observer/index.js'
import type { PlatformHub } from './platformHub.js'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const installed = [
  { pack: inspectionPack, title: { 'zh-CN': '中台巡检', 'en-US': 'Hub inspection' } },
  { pack: batchInspectionPack, title: { 'zh-CN': '批量中台巡检', 'en-US': 'Batch hub inspection' } },
].map(({ pack, title }) => {
  const validated = compileScenePack(pack, {
    resolveTool: id => [hubHealth, hubBatchHealth].find(tool => tool.id === id),
    approvedMcp: () => false,
    dispatcher: { async dispatch() { throw new AgentConsoleError('forbidden') } },
  })
  const { manifest } = validated
  if (manifest.capabilities.some(cap => cap.risk !== 'L0_READ' || cap.permissions.some(permission => permission !== 'hub.statistics'))) {
    throw new Error('Unapproved platform pack declaration')
  }
  return { pack, title, manifest, sha256: digest(pack) }
})
type Installation = { sha256: string }
type Pin = { pinned: boolean }
function exact(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      fields.some(key => !Object.hasOwn(value, key))) throw new AgentConsoleError('invalid_request')
  return value as Record<string, AgentConsoleJson>
}
const json = (value: unknown) => ({ kind: 'json' as const, value: JSON.parse(JSON.stringify(value)) as AgentConsoleJson })
const packageKey = (id: string) => 'pack-' + id
const pinKey = (id: string) => 'pin-' + id

export function createPlatformPlugins(hub: PlatformHub, db: SqlDatabase): AgentConsoleService[] {
  const scope = hub.auth.scope
  const owner = [scope.tenantId, scope.ownerUserId] as const
  const records = (sql: SqlExecutor) => platformRecords(sql, scope, 'plugin_records')
  const shared=(sql:SqlExecutor)=>platformRecords(sql,{...hub.auth.rootScope,actorUserId:scope.actorUserId},'plugin_records')
  function ensure(guard: AgentConsoleContext) {
    guard.ensureCurrent()
    if (guard.principal.via !== 'session' || guard.signal.aborted || !hub.current()) throw new AgentConsoleError('forbidden')
  }
  async function lockOwner(sql: SqlExecutor) {
    if (hub.scheduler) await hub.auth.assertCurrent(sql,hub.scheduler)
    const row = await sql.one('SELECT user_id FROM platform_users WHERE tenant_id=? AND owner_user_id=? AND user_id=?' + sql.forUpdate,
      [...owner, scope.ownerUserId])
    if (!row) throw new AgentConsoleError('forbidden')
  }
  async function inventory(sql: SqlExecutor, guard: AgentConsoleContext) {
    const repo = records(sql)
    const plugins = []
    const packs = []
    const pages = []
    for (const entry of installed) {
      const { id, version, kind, capabilities } = entry.manifest
      const record = await shared(sql).get<Installation>(packageKey(id))
      const configured = record ?? (scope.ownerUserId===hub.auth.rootScope.ownerUserId ?
        await shared(sql).put(packageKey(id), 'enabled', {sha256:entry.sha256}) : {state:'enabled',value:{sha256:entry.sha256}})
      const enabled = configured.state === 'enabled' && configured.value.sha256 === entry.sha256
      const pin = enabled ? await repo.get<Pin>(pinKey(id)) : undefined
      plugins.push({ id, version, kind, enabled, phase: enabled ? 'running' : 'disabled', capabilities: enabled ? capabilities.map(item => item.id) : [] })
      if (enabled && entry.pack.ui) {
        for (const capability of capabilities) packs.push({ id, capabilityId: capability.id, schema: entry.pack.ui })
      }
      pages.push({ id, pluginId: id, title: entry.title, pinned: pin?.state === 'pinned' && pin.value.pinned === true, enabled })
    }
    ensure(guard)
    return { plugins, packs, pages }
  }
  async function countUnknown(tx: SqlExecutor) {
    const row = await tx.one<{ total: number | bigint | string }>(
      'SELECT COUNT(*) AS total FROM sql_exec_runs WHERE tenant_id=? AND owner_user_id=? AND execution_state=?', [...owner, 'unknown'])
    const total = Number(row?.total)
    if (!Number.isSafeInteger(total) || total < 0) throw new AgentConsoleError('unavailable')
    return total
  }
  function countDevices() {
    return hub.devices.nodesList().nodes.filter(node => node.online).length
  }
  return [
    { operation: 'plugins.list', method: 'GET', path: '/api/plugins', scope: 'global',
      async handle(request, guard) {
        exact(request.query, [])
        ensure(guard)
        return json(await db.transaction(async tx => {
          await lockOwner(tx)
          ensure(guard)
          return inventory(tx, guard)
        }, { mode: 'write', signal: guard.signal }))
      },
    },
    { operation:'platform.plugins.change',method:'POST',path:'/api/platform/plugins',scope:'global',maxBodyBytes:512,
      async handle(request,guard) {
        exact(request.query,[])
        const {id,enabled}=exact(request.body,['id','enabled'])
        const plugin=installed.find(entry=>entry.manifest.id===id)
        if (!plugin || typeof id!=='string' || typeof enabled!=='boolean') throw new AgentConsoleError('invalid_request')
        ensure(guard)
        const actor=await hub.auth.authenticatedOwner('console',guard.principal.id,guard.signal)
        if (!hasCapability(actor,'host.manage')) throw new AgentConsoleError('forbidden')
        await db.transaction(async tx=>{
          await hub.auth.assertCurrent(tx,actor)
          const store=shared(tx)
          const prior=await store.get(packageKey(id),true)
          ensure(guard)
          await store.put(packageKey(id),enabled?'enabled':'disabled',{sha256:plugin.sha256},prior?.revision)
        })
        return json({id,enabled})
      },
    },
    { operation: 'platform.pin', method: 'POST', path: '/api/platform/pin', scope: 'global', maxBodyBytes: 512,
      async handle(request, guard) {
        exact(request.query, [])
        const { id, pinned } = exact(request.body, ['id', 'pinned'])
        const plugin = installed.find(entry => entry.manifest.id === id)
        if (!plugin || typeof id !== 'string' || typeof pinned !== 'boolean') throw new AgentConsoleError('invalid_request')
        ensure(guard)
        await db.transaction(async tx => {
          await lockOwner(tx)
          const repo = records(tx)
          const current = await shared(tx).get<Installation>(packageKey(id))
          if (current && (current.state !== 'enabled' || current.value.sha256 !== plugin.sha256)) throw new AgentConsoleError('unavailable')
          const prior = await repo.get<Pin>(pinKey(id))
          ensure(guard)
          if (!current && scope.ownerUserId===hub.auth.rootScope.ownerUserId) await shared(tx).put(packageKey(id), 'enabled', { sha256: plugin.sha256 })
          if (prior?.value.pinned !== pinned) await repo.put(pinKey(id), pinned ? 'pinned' : 'unpinned', { pinned }, prior?.revision)
          ensure(guard)
        }, { mode: 'write', signal: guard.signal })
        return json({ id, pinned })
      },
    },
    { operation: 'plugins.invoke', method: 'POST', path: '/api/plugins/invoke', scope: 'global', maxBodyBytes: 2048,
      async handle(request, guard) {
        exact(request.query, [])
        const { packId, capabilityId, input } = exact(request.body, ['packId', 'capabilityId', 'input'])
        const plugin = installed.find(entry => entry.manifest.id === packId)
        const scene = plugin?.pack.scenes.find(item => item.id === capabilityId)
        const payload = JSON.stringify(input)
        if (!plugin || !scene || input === undefined || !payload || Buffer.byteLength(payload) > plugin.pack.budgets.maxInputBytes ||
            !matchesPackSchema(scene.inputSchema, input) || !hub.models.allowsText(payload)) throw new AgentConsoleError('invalid_request')
        ensure(guard)
        const deadlineMs = Date.now() + plugin.pack.budgets.timeoutMs
        const taskId = randomUUID()
        const executionId = randomUUID()
        const output = await db.transaction(async tx => {
          await lockOwner(tx)
          const repo = records(tx)
          const key = packageKey(plugin.manifest.id)
          const installation = await shared(tx).get<Installation>(key)
          if (installation && (installation.state !== 'enabled' || installation.value.sha256 !== plugin.sha256)) throw new AgentConsoleError('unavailable')
          ensure(guard)
          let output
          if (capabilityId === 'inspection.count') {
            const { view } = exact(input, ['view'])
            if (view !== 'execution' && view !== 'device') throw new AgentConsoleError('invalid_request')
            output = { metric: view, count: view === 'device' ? countDevices() : await countUnknown(tx) }
          } else if (capabilityId === 'batch-inspection.overview') {
            const { scope } = exact(input, ['scope'])
            if (scope !== 'hub') throw new AgentConsoleError('invalid_request')
            output = { status: 'succeeded', unknownExecutions: await countUnknown(tx), onlineDevices: countDevices(),
              nodes: ['device', 'execution', 'summary'].map(id => ({ id, status: 'succeeded', attempt: 1 })) }
          } else throw new AgentConsoleError('forbidden')
          const text = JSON.stringify(output)
          if (Date.now() >= deadlineMs || Buffer.byteLength(text) > plugin.pack.budgets.maxOutputBytes ||
              !matchesPackSchema(scene.outputSchema, output) || !hub.models.allowsText(text)) throw new AgentConsoleError('unavailable')
          ensure(guard)
          if (!installation && scope.ownerUserId===hub.auth.rootScope.ownerUserId) await shared(tx).put(key, 'enabled', { sha256: plugin.sha256 })
          await repo.put('run-' + executionId, 'succeeded', {
            taskId, executionId, packId, capabilityId, manifestSha256: plugin.sha256, evidenceSha256: digest(output),
          })
          ensure(guard)
          return output
        }, { mode: 'write', deadlineMs, signal: guard.signal })
        ensure(guard)
        return json({ taskId, executionId, status: 'succeeded', output })
      },
    },
  ]
}
