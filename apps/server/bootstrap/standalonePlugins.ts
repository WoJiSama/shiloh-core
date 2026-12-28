import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService,
} from '../../../packages/core/contracts/agentConsole.js'
import type { KernelToolContext, KernelToolDefinition, KernelToolExecutionResult } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import type { CapabilityDeclaration, OfficialPlugin, PluginData, PluginInvocation, PluginRisk } from '../../../packages/plugin-sdk/contracts/pluginSdk.js'
import type { PackTool, ScenePack } from '../../../packages/plugin-sdk/contracts/scenePack.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import { createPluginHost } from '../../../packages/core/control-plane/extensions/infrastructure/pluginHost.js'
import { compileScenePack, createScenePackToolLock, matchesPackSchema } from '../../../packages/core/control-plane/extensions/infrastructure/scenePack.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { createSqlitePluginStorage } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqlitePluginStorage.js'
import { batchInspectionPack, hubBatchHealth } from '../../../plugins/batch-inspection/index.js'
import { createStandaloneDag, executeBatchInspection } from './standaloneDag.js'
import { hubHealth, inspectionPack } from '../../../plugins/hub-observer/index.js'

export interface ManagedChannel {
  readonly id: 'channel-qq' | 'channel-dingtalk' | 'channel-voice' | 'channel-example' | 'persona-living'
  start?(): Promise<void> | void
  stop(): void
  idle?(): Promise<void>
  close?(): void
}

export interface ApprovedPackTool {
  /** Host-owned registration and live policy. Never read these from a pack. */
  describe(): PackTool
  allowed(request: PluginInvocation): boolean
  execute(request: PluginInvocation): Promise<PluginData>
}

import type { WorkDispatcher } from '../../../packages/plugin-sdk/contracts/pluginSdk.js'

interface PluginRuntimeOptions {
  readonly work?: (host: WorkDispatcher) => WorkDispatcher
  readonly identity: PlatformIdentity
  readonly db: DatabaseSync
  readonly executions: ExecutionStore
  readonly now: () => number
  readonly signal: AbortSignal
  readonly allowsText: (text: string) => boolean
  readonly onlineCount: () => number
  readonly audit: (pluginId: string, phase: string, code: string) => void
  readonly packs?: readonly ScenePack[]
  readonly catalog?: readonly ApprovedPackTool[]
  readonly approvedMcp?: (source: string) => boolean
}

interface CallAuthority {
  readonly taskId: string
  readonly executionId: string
  readonly current: () => boolean
  readonly capabilities: ReadonlySet<string>
  readonly kernel?: { readonly tool: KernelToolDefinition; readonly context: KernelToolContext }
}

const risks: readonly PluginRisk[] = ['L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED']
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Bridge = 'qq-verticals' | 'mcp-bridge' | 'core-extensions'

function revocable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Scoped capability retired'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Host-only constructor. No dynamic module name or executable is accepted from configuration. */
function managed(id: string, capabilities: readonly CapabilityDeclaration[],
  invoke: OfficialPlugin['invoke'], hooks?: ManagedChannel, kind: 'official' | 'mcp' = 'official'): OfficialPlugin {
  let active = false
  return {
    manifest: { apiVersion: 2, version: '1.0.0', id, kind, capabilities, tables: [] },
    configure(settings) {
      if (settings !== null) throw new Error('This component accepts only host configuration')
    },
    async activate(context) {
      context.signal.throwIfAborted()
      active = true
      await hooks?.start?.()
    },
    async invoke(request) {
      if (!active) throw new Error('Plugin retired')
      request.signal.throwIfAborted()
      return invoke(request)
    },
    async drain() {
      active = false
      hooks?.stop()
      await hooks?.idle?.()
    },
    deactivate() { if (active) hooks?.stop(); active = false },
    dispose() { hooks?.close?.() },
  }
}

export function createStandalonePlugins(options: PluginRuntimeOptions) {
  const { db, executions, identity, signal, allowsText, now } = options
  const { tenantId, ownerUserId } = identity
  const scope = { tenantId, ownerUserId }
  const ambient = new AsyncLocalStorage<CallAuthority>()
  const trusted = new Map<string, ApprovedPackTool>()
  const scenes = new Map<string, { pack: ScenePack; declaration: CapabilityDeclaration }>()
  const host = createPluginHost({
    ...scope, allowsText,
    storage: (manifest, isCurrent) => createSqlitePluginStorage(db, {
      ...scope, pluginId: manifest.id, tables: manifest.tables, isCurrent: () => !signal.aborted && isCurrent(),
    }),
    authorize(request, capability) {
      const authority = ambient.getStore()
      if (signal.aborted || !authority || !authority.current() || !authority.capabilities.has(capability.id) ||
          authority.executionId !== request.executionId || authority.taskId !== request.taskId) return false
      if (authority.kernel) {
        const { context, tool } = authority.kernel
        return context.isCurrent() && context.scope.agentId === request.agentId && tool.riskTier === capability.risk &&
          (capability.risk !== 'L2_CONFIRM_REQUIRED' || !!context.approvalId || !!context.currentTaskLease?.())
      }
      const run = executions.getExecution(request)
      if (!run || run.status !== 'running' || run.agentId !== request.agentId || run.taskId !== request.taskId ||
          run.policyVersion !== request.policyVersion || run.principalId !== request.principalId ||
          run.correlationId !== request.correlationId || run.deadlineMs <= now()) return false
      const lease = executions.getLease(run)
      if (!lease || lease.revokedAt !== null || lease.expiresAt <= now()) return false
      const handler = trusted.get(capability.id)
      return handler ? handler.allowed(request) : scenes.has(capability.id)
    },
    audit: event => options.audit(event.pluginId, event.phase, event.code),
  })

  const dag = createStandaloneDag({db,executions,now})
  const batch: ApprovedPackTool = {
    describe: () => hubBatchHealth,
    allowed: request => request.agentId === identity.agentId && request.principalId === identity.principalId &&
      host.isRunning(hubHealth.source.id) && ambient.getStore()?.capabilities.has('batch-inspection.overview') === true,
    async execute(request) {
      const authority = ambient.getStore()
      if (!authority?.current()) throw new Error('Stale DAG authority')
      return executeBatchInspection(request, dag, child => {
        if (child.capabilityId !== hubHealth.id || !authority.current()) throw new Error('Unapproved DAG capability')
        return ambient.run({ taskId: child.taskId, executionId: child.executionId,
          current: authority.current, capabilities: new Set([hubHealth.id]) }, () => dispatcher.dispatch(child))
      })
    },
  }
  const inspection: ApprovedPackTool = {
    describe: () => hubHealth,
    allowed: request => request.agentId === identity.agentId && request.principalId === identity.principalId,
    async execute(request) {
      const view = (request.input as Record<string, unknown>)?.view
      if (view === 'device' || view === '在线设备') return { metric: view, count: options.onlineCount() }
      if (view !== 'execution' && view !== '待核实执行') throw new Error('Unsupported inspection')
      const row = db.prepare("SELECT COUNT(*) AS n FROM executions WHERE tenant_id=? AND owner_user_id=? AND status='unknown'")
        .get(tenantId, ownerUserId)
      return { metric: view, count: Number(row?.n) }
    },
  }

  /** The kernel has already resolved scope, action risk and approval. Do not accept its context from JSON. */
  function bridge(id: Bridge) {
    return managed(id, risks.map(risk => ({ id: id + '.' + risk, version: '1.0.0', risk, permissions: [id] })), async request => {
      const bound = ambient.getStore()?.kernel
      if (!bound || request.capabilityId !== id + '.' + bound.tool.riskTier) throw new Error('Missing scoped tool')
      const { tool, context } = bound
      await context.ensureCurrent()
      request.signal.throwIfAborted()
      const result = await revocable(request.signal, tool.execute(request.input as Record<string, unknown>, {
        ...context, signal: request.signal,
        isCurrent: () => !request.signal.aborted && context.isCurrent(),
        async ensureCurrent() { await context.ensureCurrent(); request.signal.throwIfAborted() },
      }))
      await context.ensureCurrent()
      return { status: result.status, content: result.content,
        ...(result.data === undefined ? {} : { data: result.data as PluginData }) }
    }, undefined, id === 'mcp-bridge' ? 'mcp' : 'official')
  }

  function project(id: Bridge, tools: readonly KernelToolDefinition[],
    resolve: () => readonly KernelToolDefinition[]): KernelToolDefinition[] {
    if (!host.isRunning(id) || (id === 'qq-verticals' && !host.isRunning('channel-qq'))) return []
    return tools.map(tool => ({
      ...tool,
      async execute(input, context): Promise<KernelToolExecutionResult> {
        const capabilityId = id + '.' + tool.riskTier
        const current = () => (id !== 'qq-verticals' || host.isRunning('channel-qq')) && context.isCurrent() && !context.signal?.aborted && resolve().some(candidate =>
          candidate.name === tool.name && candidate.riskTier === tool.riskTier &&
          candidate.readOnly === tool.readOnly && digest(candidate.parameters) === digest(tool.parameters))
        if (!current()) return { status: 'failed', content: 'Tool access revoked.' }
        const taskId = context.taskId ?? context.turnId
        const executionId = context.executionId ?? context.approvalId ?? context.turnId
        try {
          const value = await ambient.run({ current, taskId, executionId, capabilities: new Set([capabilityId]), kernel: { context, tool } },
            () => dispatcher.dispatch({
              ...scope, taskId, executionId, capabilityId, agentId: context.scope.agentId,
              principalId: context.trustDomain === 'owner' ? identity.principalId :
                digest([context.platform, context.accountId, context.senderId, context.scope]),
              correlationId: context.turnId, policyVersion: 'kernel-2',
              input: input as PluginData, signal: context.signal ? AbortSignal.any([signal, context.signal]) : signal,
            }))
          return value as unknown as KernelToolExecutionResult
        } catch {
          throw new Error('Plugin execution or output could not be confirmed')
        }
      },
    }))
  }

  const dispatcher = options.work?.(host) ?? host

  async function start(channels: readonly ManagedChannel[], verticals: boolean) {
    try {
      if (verticals) await host.install(bridge('qq-verticals'))
      await host.install(bridge('core-extensions'))
      for (const hooks of channels) {
        await host.install(managed(hooks.id, [], async () => { throw new Error('Channel has no callable tools') }, hooks))
      }
      await host.installMcp(bridge('mcp-bridge'))
      const sources = new Map<string, Map<string, { definition: PackTool; expected: string; tool: ApprovedPackTool }>>()
      for (const tool of [inspection, batch, ...options.catalog ?? []]) {
        const definition = tool.describe()
        if (trusted.has(definition.id)) throw new Error('Duplicate approved tool')
        if (definition.source.kind === 'mcp' && options.approvedMcp?.(definition.source.id) !== true) {
          throw new Error('Unapproved MCP source')
        }
        if (!sources.has(definition.source.id)) sources.set(definition.source.id, new Map())
        sources.get(definition.source.id)!.set(definition.id, {
          definition, expected: createScenePackToolLock(definition).fingerprint, tool,
        })
        trusted.set(definition.id, tool)
      }
      for (const [id, entries] of sources) {
        const declarations = [...entries.values()].map(row => row.definition)
        const kind = declarations[0]!.source.kind
        if (declarations.some(d => d.source.kind !== kind)) throw new Error('Mixed trust domain')
        const plugin = managed(id, declarations, async request => {
          const resolved = entries.get(request.capabilityId)
          if (!resolved || resolved.expected !== createScenePackToolLock(resolved.tool.describe()).fingerprint ||
              !resolved.tool.allowed(request) || (kind === 'mcp' && options.approvedMcp?.(id) !== true)) {
            throw new Error('Capability drift')
          }
          return resolved.tool.execute(request)
        }, undefined, kind === 'mcp' ? 'mcp' : 'official')
        if (kind === 'mcp') await host.installMcp(plugin)
        else await host.install(plugin)
      }
      for (const source of [inspectionPack, batchInspectionPack, ...options.packs ?? []]) {
        const plugin = compileScenePack(source, {
          resolveTool: id => trusted.get(id)?.describe(),
          dispatcher, approvedMcp: id => options.approvedMcp?.(id) === true,
        })
        const pack = structuredClone(source)
        await host.installPack(plugin)
        for (const declaration of plugin.manifest.capabilities) scenes.set(declaration.id, { pack, declaration })
      }
    } catch (error) {
      await host.close()
      throw error
    }
  }

  async function invoke(body: AgentConsoleJson, context: AgentConsoleContext) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 3) throw new AgentConsoleError('invalid_request')
    const { packId, capabilityId, input } = body as Record<string, AgentConsoleJson>
    const match = typeof capabilityId === 'string' ? scenes.get(capabilityId) : undefined
    if (!match || typeof capabilityId !== 'string' || match.pack.manifest.id !== packId || !input ||
        typeof input !== 'object' || Array.isArray(input) || !allowsText(JSON.stringify(input))) throw new AgentConsoleError('invalid_request')
    const { pack, declaration } = match
    const scene = pack.scenes.find(row => row.id === capabilityId)!
    if (!host.isRunning(packId) || scene.steps.some(step => !host.isRunning(trusted.get(step.toolId)!.describe().source.id))) {
      throw new AgentConsoleError('unavailable')
    }
    if (Buffer.byteLength(JSON.stringify(input)) > pack.budgets.maxInputBytes || !matchesPackSchema(scene.inputSchema, input)) {
      throw new AgentConsoleError('invalid_request')
    }
    const isBatch = capabilityId === 'batch-inspection.overview' && packId === batchInspectionPack.manifest.id
    if (isBatch && (input as Record<string, unknown>).scope !== 'hub') throw new AgentConsoleError('invalid_request')
    const taskId = randomUUID(), executionId = randomUUID(), approvalId = randomUUID(), correlationId = randomUUID()
    const policyVersion = digest([pack, declaration])
    context.ensureCurrent()
    signal.throwIfAborted()
    const at = now(), deadlineMs = at + pack.budgets.timeoutMs
    executions.createTask({ ...identity, taskId, subject: digest([capabilityId, input]), correlationId,
      workspaceId: 'hub', policyVersion, deadlineMs, maxAttempts: 1, budgetUnits: pack.budgets.maxSteps, now: at })
    executions.requestApproval({ ...scope, taskId, approvalId, expectedAttempt: 1, now: at })
    // Only the explicit, owner-initiated, read-only statistics policy grants unattended approval.
    if (declaration.risk !== 'L0_READ' || declaration.permissions.some(p => p !== 'hub.statistics') ||
        scene.steps.some(step => step.toolId !== (isBatch ? hubBatchHealth.id : hubHealth.id))) {
      return { taskId, status: 'awaiting_approval' } as const
    }
    context.ensureCurrent()
    const run = executions.approveAndDispatch({ ...scope, approvalId, executionId, now: now(), leaseExpiresAt: deadlineMs })
    const binding = { ...scope, executionId, deviceId: run.deviceId, leaseGeneration: run.leaseGeneration }
    executions.startExecution({ ...binding, now: now() })
    const current = () => context.isCurrent() && !context.signal.aborted && !signal.aborted && now() < deadlineMs
    try {
      const output = await ambient.run({ current, taskId, executionId, capabilities: new Set([capabilityId, ...scene.steps.map(s => s.toolId)]) },
        () => dispatcher.dispatch({ ...identity, taskId, executionId, correlationId, policyVersion,
          signal: AbortSignal.any([signal, context.signal]), capabilityId, input }))
      context.ensureCurrent()
      const result = isBatch ? dag.inspect({ ...identity, taskId, executionId, correlationId, policyVersion,
        signal, capabilityId, input })?.status : 'succeeded'
      const status = result === 'succeeded' || result === 'failed' ? result : 'unknown'
      executions.acceptReceipt({ ...binding, now: now(), status, evidenceSha256: digest(output) })
      return { taskId, executionId, status:result ?? status, output } as const
    } catch {
      if (current()) executions.acceptReceipt({ ...binding, now: now(), status: 'failed', evidenceSha256: digest(['pack_failed', executionId]) })
      else executions.expireLeases({ ...scope, now: now() })
      throw new AgentConsoleError('request_failed')
    }
  }

  const services: AgentConsoleService[] = AGENT_CONSOLE_SERVICES.filter(s => s.operation.startsWith('plugins.')).map(service => ({
    ...service,
    async handle(request, context) {
      context.ensureCurrent()
      if (service.operation === 'plugins.invoke') return { kind: 'json', value: await invoke(request.body, context) }
      const plugins = host.list().map(({ manifest, phase }) => ({
        id: manifest.id, version: manifest.version, kind: manifest.kind, phase, capabilities: manifest.capabilities.map(c => c.id),
      }))
      const packs = [...scenes.values()].flatMap(({ pack, declaration }) => pack.ui && host.isRunning(pack.manifest.id)
        ? [{ id: pack.manifest.id, capabilityId: declaration.id, schema: pack.ui }] : [])
      return { kind: 'json', value: host.checkOutbound({ plugins, packs } as unknown as PluginData) }
    },
  }))
  return { start, project, services, host }
}
