import { hasCapability } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { requireHost } from '../../../packages/core/storage-sql/execution/infrastructure/platformHost.js'
import type { SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { chatFiles } from './platformAttachments.js'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleRequest,
  type AgentConsoleResponse, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { AuthorizationContext, Permission, ResourceKind } from '../../../packages/core/contracts/authorization.js'
import type { WorkflowDecision, WorkflowRun, WorkflowTrigger } from '../../../packages/core/contracts/workflows.js'
import { childViews } from './platformPolicy.js'
import { convertWorkflowGraph, exportWorkflowGraph, id, importWorkflowGraph, integer, record, validateGraph, validateTaskBook,
  WorkflowError } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { workflowTemplates } from '../../../packages/core/control-plane/workflows/infrastructure/workflowTemplates.js'
import type { PlatformHub } from './platformHub.js'
import { modelChatError, ownerChatAlias } from './platformModels.js'
import { randomUUID } from 'node:crypto'
import { WEB_SESSION_ID_PATTERN } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import { ConversationError, ConversationTurnError } from './platformConversation.js'
import { WEB_CHAT_MAX_MESSAGE_CHARS, WEB_CHAT_MAX_REQUEST_BYTES } from '../../../packages/plugin-sdk/contracts/jarvisWebAttachments.js'

const max = Number.MAX_SAFE_INTEGER
const invalid = () => new AgentConsoleError('invalid_request')
const forbidden = () => new AgentConsoleError('forbidden')
const notFound = () => new AgentConsoleError('not_found')
const managedActions = new Set(['slot-save','slot-delete','slot-test','add-cli-channel','remove-cli-channel','toggle-channel','channel-route'])
const managedId = (id: string) => /^(?:shared|cli)-v1:/u.test(id)
const identifier = (value: unknown) => { id(value); return value }
const number = (value: unknown, minimum = 0, maximum = max) => { integer(value, minimum, maximum); return value }
const format = (value: unknown) => { if (value === 'yaml' || value === 'json') return value; throw invalid() }
const hash = (value: unknown) => { if (typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)) return value; throw invalid() }
const mcpRun = (run: Awaited<ReturnType<PlatformHub['engine']['trigger']>>) => ({
  id: run.id, workflowId: run.workflowId, status: run.status,
  steps: run.steps.map(({ id, nodeId, state, waitReason }) => ({ id, nodeId, state, waitReason })),
})
const aliasesField = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 128) throw invalid()
  const entries = Object.entries(value)
  const valid = (text: unknown): text is string => typeof text === 'string' && text.trim() === text && !!text &&
    [...text].length <= 128 && !/[\u0000-\u001f\ud800-\udfff]/u.test(text)
  if (entries.some(([alias, model]) => !valid(alias) || !valid(model))) throw invalid()
  return Object.fromEntries(entries) as Record<string, string>
}

function json(value: unknown): AgentConsoleResponse {
  return { kind: 'json', value: JSON.parse(JSON.stringify(value)) as AgentConsoleJson }
}
function decision(value: unknown): WorkflowDecision {
  const { action, stepId, answer } = record(value, ['action', 'stepId','answer'])
  if(action==='answer' && typeof answer==='string' && answer.trim() && Buffer.byteLength(answer)<=1024)
    return {action,stepId:identifier(stepId),answer}
  if(answer!==undefined) throw invalid()
  if (action === 'settle_late_success' || action === 'settle_executed_failure' || action === 'mark_not_executed') return { action, stepId: identifier(stepId) }
  if (action !== 'approve' && action !== 'retry' && action !== 'add_round' && action !== 'stop') {
    throw invalid()
  }
  return stepId === undefined ? { action } : { action, stepId: identifier(stepId) }
}

export function platformServices(hub: PlatformHub, options: { conversation?: boolean } = {}): AgentConsoleService[] {
  type Handler = (request: AgentConsoleRequest, actor: AuthorizationContext, guard: AgentConsoleContext) => Promise<AgentConsoleResponse>
  function service(method: 'GET' | 'POST', path: string, operation: string, run: Handler): AgentConsoleService {
    return {
      method, path, operation, scope: 'global',
      ...(method === 'POST' ? { maxBodyBytes: operation==='jarvis.chat.stream' ? WEB_CHAT_MAX_REQUEST_BYTES : operation==='tools.run'?9*1024*1024:128 * 1024 } : {}),
      async handle(request, guard) {
        try {
          guard.ensureCurrent()
          const token = guard.principal.via === 'token'
          if (token && operation !== 'workflows.trigger' && operation !== 'workflows.run') throw forbidden()
          const actor = await hub.auth.authenticatedOwner(token ? 'mcp' : 'console', guard.principal.id, guard.signal)
          guard.ensureCurrent()
          if (method === 'POST') {
            const data = request.body
            if (operation === 'platform.accounts.update' && data && typeof data === 'object' &&
                'action' in data && typeof data.action === 'string' && managedActions.has(data.action)) {
              if (!hub.sharedModels || actor.role !== 'owner' || guard.principal.via !== 'session') throw forbidden()
              // Only the write-only field can contain a re-entered credential.
              const {apiKey: _key, ...metadata} = data as Record<string, unknown>
              if (!hub.models.allowsText(JSON.stringify(data.action === 'slot-save' ? metadata : data))) throw invalid()
            } else if (operation === 'platform.accounts.update' && data && typeof data === 'object' &&
                'action' in data && data.action === 'private-save') {
              // A key may legitimately be re-entered. Metadata must remain safe for this user.
              const {apiKey, ...metadata} = data
              if (!hub.models.allowsText(JSON.stringify(metadata)) ||
                  typeof apiKey==='string' && !hub.models.allowsPublicText(apiKey)) throw invalid()
            } else if (!hub.models.allowsText(JSON.stringify(data))) throw invalid()
          }
          const response = await run(request, actor, guard)
          guard.ensureCurrent()
          if (response.kind === 'json' && !hub.models.allowsText(JSON.stringify(response.value))) throw forbidden()
          return response
        } catch (cause) {
          if (cause instanceof AgentConsoleError) throw cause
          if (cause instanceof WorkflowError || cause instanceof ConversationError) throw new AgentConsoleError(cause.code)
          throw new AgentConsoleError('request_failed')
        }
      },
    }
  }
  async function permit(actor: AuthorizationContext, guard: AgentConsoleContext, permission: Permission,
    kind: ResourceKind, id: string) {
    try { await hub.auth.authorize(actor, permission, { kind, id }) } catch { throw forbidden() }
    guard.ensureCurrent()
  }
  // Read-only projection. No device evidence or transient flags go into the stored run.
  async function showReceipts(actor: AuthorizationContext, runs: WorkflowRun[]) {
    const pending = runs.flatMap(run => run.steps.filter(step => step.state === 'UNKNOWN' && step.leaseId))
    if (!pending.length) return
    const outcomes = await hub.executions.lateOutcomes(actor, pending.map(step => step.leaseId!))
    for (const step of pending) {
      const outcome = outcomes.get(step.leaseId!)
      if (outcome === 'succeeded') step.lateSuccess = true
      if (outcome === 'failed') step.lateFailure = true
    }
  }
  const workflow = (method: 'GET' | 'POST', route: string, run: Handler) =>
    service(method, '/api/workflows' + (route ? '/' + route : ''), 'workflows.' + (route==='draft'&&method==='GET'?'draft.read':route || 'list'), run)
  const services = [
    workflow('GET', '', async (request, actor, guard) => {
      record(request.query, [])
      await permit(actor, guard, 'read', 'workflow', 'all')
      const definitions = await hub.engine.list(actor)
      return json({ definitions, templates: workflowTemplates(), devices: hub.devices.online() })
    }),
    workflow('GET', 'run', async (request, actor, guard) => {
      const { runId } = record(request.query, ['runId'])
      const resolved = identifier(runId)
      await permit(actor, guard, 'read', 'workflow', resolved)
      const run = await hub.engine.getRun(actor, resolved)
      if (!run) throw notFound()
      if (actor.source !== 'mcp') await showReceipts(actor, [run])
      return json(actor.source === 'mcp' ? mcpRun(run) : run)
    }),
    workflow('GET', 'runs', async (request, actor, guard) => {
      const { workflowId } = record(request.query, ['workflowId'])
      const resolved = identifier(workflowId)
      await permit(actor, guard, 'read', 'workflow', resolved)
      const runs = await hub.engine.listRuns(actor, resolved)
      await showReceipts(actor, runs)
      return json({ runs })
    }),
    workflow('GET', 'watch', async (request, actor, guard) => {
      const { runId, nodeId } = record(request.query, ['runId', 'nodeId'])
      const selectedRun = identifier(runId)
      const selectedNode = identifier(nodeId)
      await permit(actor, guard, 'watch', 'workflow', selectedRun)
      const run = await hub.engine.getRun(actor, selectedRun)
      if (!run?.graph.nodes.some(node => node.id === selectedNode && ['cli','action','coordinator'].includes(node.kind)) && !run.steps.some(step=>step.childId===selectedNode)) throw notFound()
      guard.ensureCurrent()
      return { kind: 'sse', stream: hub.live.stream(selectedRun, selectedNode, guard.signal) }
    }),
    workflow('POST','convert',async(request,actor,guard)=>{
      const graph=convertWorkflowGraph(record(request.body,['graph']).graph)
      await permit(actor,guard,'read','workflow',graph.id)
      return json(graph)
    }),
    workflow('GET','draft',async(request,actor,guard)=>{
      const key=identifier(record(request.query,['id']).id)
      await permit(actor,guard,'read','workflow',key)
      const draft=await hub.documents.read<{graph:unknown}>('lane_draft',key)
      if(!draft?.value.graph) throw notFound()
      return json({graph:validateGraph(draft.value.graph)})
    }),
    workflow('POST','draft',async(request,actor,guard)=>{
      await permit(actor,guard,'execute','workflow','draft')
      return json(await hub.draft(actor,request.body))
    }),
    workflow('GET','children',async(request,actor,guard)=>{
      const runId=identifier(record(request.query,['runId']).runId)
      await permit(actor,guard,'read','workflow',runId)
      return json({children:childViews(await hub.engine.getRun(actor,runId))})
    }),
    service('GET','/api/platform/inbox','platform.inbox',async(request,actor,guard)=>{
      record(request.query,[])
      await permit(actor,guard,'read','workflow','all')
      return json(await hub.inbox())
    }),
    service('GET','/api/platform/policy','platform.policy.read',async(request,actor,guard)=>{
      record(request.query,[])
      await permit(actor,guard,'read','agent',actor.agentId)
      return json(await hub.policy.read())
    }),
    service('POST','/api/platform/policy','platform.policy.change',async(request,actor,guard)=>{
      await permit(actor,guard,'write','agent',actor.agentId)
      return json(await hub.policy.change(actor,request.body))
    }),
    service('GET','/api/projects','projects.read',async(request,actor,guard)=>{
      record(request.query,[])
      await permit(actor,guard,'read','workspace','all')
      return json(await hub.projects.view())
    }),
    service('POST','/api/projects','projects.change',async(request,actor,guard)=>{
      await permit(actor,guard,'write','workspace','all')
      try { return json(await hub.projects.action(request.body)??{ok:true}) }
      catch (error) {
        if (error instanceof Error) {
          if (['workspace_recovery_stale','workspace_recovery_blocked','workspace_slot_unavailable',
            'workspace_operation_conflict','workspace_cleanup_preview_stale'].includes(error.message)) throw new AgentConsoleError('conflict')
          if (error.message==='workspace_record_missing') throw notFound()
          if (error.message==='workspace_owner_confirmation_required') throw invalid()
        }
        throw error
      }
    }),
    workflow('POST', 'save', async (request, actor, guard) => {
      const { graph, expectedRevision } = record(request.body, ['graph', 'expectedRevision'])
      const input = validateGraph(graph)
      const revision = number(expectedRevision)
      await permit(actor, guard, 'write', 'workflow', input.id)
      return json(await hub.engine.save(actor, input, revision))
    }),
    workflow('POST', 'grant', async (request, actor, guard) => {
      const { workflowId, hash: fingerprint, expectedGeneration, expiresMs } = record(request.body,
        ['workflowId', 'hash', 'expectedGeneration', 'expiresMs'])
      const resolved = identifier(workflowId)
      const input = { hash: hash(fingerprint), expectedGeneration: number(expectedGeneration), expiresMs: number(expiresMs, 1) }
      await permit(actor, guard, 'approve', 'workflow', resolved)
      return json(await hub.engine.grant(actor, resolved, input))
    }),
    workflow('POST', 'revoke', async (request, actor, guard) => {
      const { workflowId, expectedGeneration } = record(request.body, ['workflowId', 'expectedGeneration'])
      const resolved = identifier(workflowId)
      const generation = number(expectedGeneration)
      await permit(actor, guard, 'approve', 'workflow', resolved)
      return json(await hub.engine.revoke(actor, resolved, generation))
    }),
    workflow('POST', 'trigger', async (request, actor, guard) => {
      const { workflowId,...raw }=record(request.body,['workflowId','requestId','taskBook','revision','hash','bindings','mode'])
      const resolved=identifier(workflowId)
      const input=raw as WorkflowTrigger
      if (input.taskBook!==undefined) validateTaskBook(input.taskBook)
      if (actor.source==='mcp' && (input.bindings!==undefined || input.mode!==undefined ||
        (input.taskBook && 'path' in input.taskBook))) throw forbidden()
      await permit(actor, guard, 'execute', 'workflow', resolved)
      const run = await hub.engine.trigger(actor, resolved, input)
      guard.ensureCurrent()
      hub.schedule(run.id)
      return json(actor.source === 'mcp' ? mcpRun(run) : run)
    }),
    workflow('POST', 'decide', async (request, actor, guard) => {
      const input = record(request.body, ['runId', 'decision'])
      const resolved = identifier(input.runId)
      const action = decision(input.decision)
      await permit(actor, guard, 'approve', 'workflow', resolved)
      const run = await hub.decide(actor, resolved, action)
      await showReceipts(actor, [run])
      return json(run)
    }),
    workflow('POST', 'import', async (request, actor, guard) => {
      const { source, format: encoding } = record(request.body, ['source', 'format'])
      if (typeof source !== 'string') throw invalid()
      const graph = importWorkflowGraph(source, format(encoding))
      if (!hub.models.allowsText(JSON.stringify(graph))) throw invalid()
      await permit(actor, guard, 'write', 'workflow', graph.id)
      return json(graph)
    }),
    workflow('POST', 'export', async (request, actor, guard) => {
      const { graph, format: encoding } = record(request.body, ['graph', 'format'])
      const validated = validateGraph(graph)
      await permit(actor, guard, 'export', 'workflow', validated.id)
      return json({ source: exportWorkflowGraph(validated, format(encoding)) })
    }),
    service('GET', '/api/platform/transport', 'platform.transport.read', async (request, actor, guard) => {
      record(request.query, [])
      await permit(actor, guard, 'read', 'agent', actor.agentId)
      return json(await hub.transport.read())
    }),
    service('POST', '/api/platform/transport', 'platform.transport.update', async (request, actor, guard) => {
      const body = record(request.body, ['allowInsecureHttp', 'publicOrigin', 'expectedRevision', 'confirmInsecureHttp'])
      if (typeof body.allowInsecureHttp !== 'boolean' || typeof body.publicOrigin !== 'string' ||
          (body.confirmInsecureHttp !== undefined && typeof body.confirmInsecureHttp !== 'boolean')) throw invalid()
      const expectedRevision = number(body.expectedRevision)
      await permit(actor, guard, 'administer', 'agent', actor.agentId)
      try {
        return json(await hub.transport.update(actor, {
          allowInsecureHttp: body.allowInsecureHttp,
          publicOrigin: body.publicOrigin,
          expectedRevision,
          ...(body.confirmInsecureHttp !== undefined ? { confirmInsecureHttp: body.confirmInsecureHttp } : {}),
        }))
      } catch (cause) {
        const message = (cause as Error)?.message ?? ''
        if (message === 'Concurrent document change') throw new AgentConsoleError('conflict')
        if (message === 'forbidden') throw forbidden()
        if (message === 'invalid_request') throw invalid()
        throw cause
      }
    }),
    service('GET', '/api/platform/accounts', 'platform.accounts.read', async (request, actor, guard) => {
      record(request.query, [])
      await permit(actor, guard, 'read', 'account', 'pool')
      const now = Date.now()
      const managed = actor.role === 'owner' ? await hub.sharedModels?.snapshot(hub.models) : undefined
      const [{ channels, keys }, hourly, dailyBudgets] = await Promise.all([managed ?? hub.pool.snapshot(hub.auth.rootScope),
        hub.budgets.hourly(actor, Math.max(0, now - 7 * 86_400_000), now + 1), hub.models.dailyBudgets()])
      const readiness = await hub.models.chatReadiness({ channels, keys }, dailyBudgets)
      const metadata={canManagePublic:actor.role==='owner',canRoutePublic:hasCapability(actor,'host.manage'),
        canUsePrivate:hasCapability(actor,'personal.models'),privateChannels:await hub.models.privateChannels?.()??[],dailyBudgets,
        ...readiness,
        hourly:hourly.map(({units,calls,...row})=>({...row,
          ...(managedId(row.accountId) && row.model === ownerChatAlias ? { model: 'model' } : {}),
          usedUnits:units,callCount:calls}))}
      if (actor.role!=='owner') return json({...metadata,keys:[],endpointRefs:[],
        channels:channels.filter(channel=>channel.track==='api').map(channel=>({
          channelId:channel.channelId,track:'api',enabled:channel.enabled,provider:channel.provider,
          priority:channel.priority,weight:channel.weight,aliases:{model:channel.aliases.model},
          ...(managedId(channel.channelId) ? {canRoute:false} : {})
        }))})
      const cli = await hub.cliInventory?.snapshot()
      guard.ensureCurrent()
      return json({...metadata,
        ...(managed ? { management: { sharedSlots:true, cliInventory:!!cli, cliChannels:!!cli },
          slotCapabilities: managed.slotCapabilities, cliInventory:cli?.cliInventory, cliHostStatus:cli?.cliHostStatus } : {}),
        endpointRefs: hub.models.endpointRefs,
        channels: [...channels.filter(channel => channel.track !== 'cli' || !managedId(channel.channelId)).map(channel => {
          if (channel.track === 'cli') return channel
          const { endpointRef: _endpointRef, aliases, ...row } = channel
          return { ...row, ...managed?.describe(channel),
            aliases: Object.fromEntries(Object.entries(aliases).filter(([alias]) => alias !== ownerChatAlias)) }
        }), ...(cli?.channels ?? [])],
        keys: keys.map(({ channelId, keyId, state, reason, changedMs, cooldownUntil, latencyMs }) =>
          ({ channelId, keyId, state, reason, changedMs, cooldownUntil, latencyMs })),
      })
    }),
    service('POST', '/api/platform/accounts', 'platform.accounts.update', async (request, actor, guard) => {
      const action=request.body && typeof request.body==='object' && 'action' in request.body ? request.body.action : undefined
      if (typeof action === 'string' && managedActions.has(action)) {
        if (actor.role !== 'owner' || !hub.sharedModels || guard.principal.via !== 'session') throw forbidden()
        record(request.query, [])
        await permit(actor, guard, 'administer', 'account', 'pool')
        const authorize = async (tx: SqlExecutor) => {
          guard.ensureCurrent()
          try { await hub.auth.assertCurrent(tx, actor) } catch { throw forbidden() }
          try { await requireHost(tx, hub.auth.rootScope, hub.hostFence, Date.now()) }
          catch { throw new AgentConsoleError('conflict') }
          guard.ensureCurrent()
        }
        const id = (request.body as Record<string, unknown>).channelId
        const cli = action === 'add-cli-channel' || action === 'remove-cli-channel' ||
          (action === 'channel-route' || action === 'toggle-channel') && typeof id === 'string' && id.startsWith('cli-v1:')
        try {
          if (cli) {
            if (!hub.cliInventory) throw forbidden()
            return json(await hub.cliInventory.change(request.body, authorize))
          }
          return json(await hub.sharedModels.change(request.body, actor.actorUserId, hub.models, authorize, guard.signal))
        } catch (error) {
          if (error instanceof Error && error.message === 'Concurrent document change') throw new AgentConsoleError('conflict')
          throw error
        }
      }
      if (action==='private-save'||action==='private-delete'||action==='private-test') {
        if (!hasCapability(actor,'personal.models')) throw forbidden()
        try {
          const privateChannels=await hub.models.changePrivate(request.body,async tx=>{
            await hub.auth.assertCurrent(tx,actor)
            guard.ensureCurrent()
          }, guard.signal)
          return json({ok:true,privateChannels})
        } catch (error) {
          if (error instanceof AgentConsoleError) throw error
          if (error instanceof Error && error.message==='Concurrent document change') throw new AgentConsoleError('conflict')
          if (error instanceof Error && ['Authorization denied','Inactive platform identity','forbidden'].includes(error.message)) throw forbidden()
          throw invalid()
        }
      }
      if (actor.role!=='owner' && (action!=='route'||!hasCapability(actor,'host.manage'))) throw forbidden()
      const poolScope={...hub.auth.rootScope,actorUserId:actor.actorUserId}
      const body = record(request.body, ['action', 'channelId', 'keyId', 'priority', 'weight', 'aliases',
        'provider', 'endpointRef', 'credentialRef', 'enabled'])
      const channelId = identifier(body.channelId)
      if (managedId(channelId)) throw forbidden()
      await permit(actor, guard, 'administer', 'account', channelId)
      if (body.action === 'add-channel') {
        record(body, ['action', 'channelId', 'provider', 'endpointRef', 'priority', 'weight', 'aliases', 'enabled'])
        const provider = identifier(body.provider)
        const endpointRef = identifier(body.endpointRef)
        if (!hub.models.hasEndpoint(endpointRef) || (channelId.startsWith('v8-') || channelId.startsWith('private-v1:'))) throw invalid()
        if (!/^config:(?:model|developmentModel|textTriggerModel|vision|personMemoryExtraction|midtermSummary|groupMemoryExtraction|tools\.search|tools\.images\.(?:generation|edit)|semanticMemory\.embedding|semanticMemory\.rerank):\d+$/u.test(endpointRef)) throw invalid()
        const aliases = aliasesField(body.aliases)
        const priority=number(body.priority)
        const weight=number(body.weight,1,100)
        if (typeof body.enabled !== 'boolean' || Object.hasOwn(aliases, ownerChatAlias)) throw invalid()
        if (endpointRef.startsWith('config:model:') && aliases.model) aliases[ownerChatAlias]=aliases.model
        await hub.pool.saveChannel(poolScope, { channelId, track: 'api', provider, endpointRef,
          priority, weight, enabled: body.enabled, aliases },true)
        return json({ ok: true })
      }
      if (body.action === 'add-key') {
        record(body, ['action', 'channelId', 'keyId', 'credentialRef'])
        const keyId = identifier(body.keyId)
        if (typeof body.credentialRef !== 'string' || !/^env:SHILOH_MODEL_[A-Z0-9_]{1,119}$/u.test(body.credentialRef)) throw invalid()
        const channel = (await hub.pool.snapshot(poolScope)).channels.find(row => row.channelId === channelId)
        if (!channel || channel.track !== 'api') throw notFound()
        if (keyId==='legacy-v8' || !hub.models.permitsKey(channel.endpointRef,body.credentialRef)) throw forbidden()
        await hub.pool.saveKey(poolScope, channelId, keyId, body.credentialRef, Date.now())
        return json({ ok: true })
      }
      if (body.action === 'route') {
        record(body, ['action', 'channelId', 'priority', 'weight', 'aliases'])
        const priority = number(body.priority)
        const weight = number(body.weight, 1, 100)
        const aliases = aliasesField(body.aliases)
        if (Object.hasOwn(aliases, ownerChatAlias)) throw invalid()
        const channel = (await hub.pool.snapshot(poolScope)).channels.find(row => row.channelId === channelId)
        if (!channel) throw notFound()
        guard.ensureCurrent()
        if (actor.role!=='owner') {
          if (channel.track!=='api' || Object.keys(aliases).some(key=>key!=='model')) throw forbidden()
          for (const [key,value] of Object.entries(channel.aliases)) if (key!=='model' || !aliases.model) aliases[key]=value
        }
        if (channel.track === 'api') {
          if (Object.hasOwn(channel.aliases, ownerChatAlias)) aliases[ownerChatAlias] = aliases.model ?? channel.aliases[ownerChatAlias]!
          await hub.pool.saveChannel(poolScope, { ...channel, priority, weight, aliases })
        } else {
          if (Object.keys(aliases).length) throw invalid()
          await hub.pool.saveChannel(poolScope, { ...channel, priority, weight })
        }
        return json({ ok: true })
      }
      record(body, ['action', 'channelId', 'keyId'])
      const keyId = identifier(body.keyId)
      if (body.action !== 'probe' && body.action !== 'enable' && body.action !== 'disable') throw invalid()
      const state = await hub.pool.snapshot(poolScope)
      if (!state.keys.some(key => key.channelId === channelId && key.keyId === keyId)) throw notFound()
      guard.ensureCurrent()
      if (body.action === 'probe') return json({ ok: true, reachable: await hub.accounts.probe(poolScope, channelId, keyId, hub.models.probe) })
      await hub.pool.setKeyEnabled(poolScope, channelId, keyId, body.action === 'enable', Date.now())
      return json({ ok: true })
    }),
  ]
  if (!options.conversation) return services
  const conversation = hub.conversation
  const sid = (value: unknown) => {
    if (typeof value !== 'string' || !WEB_SESSION_ID_PATTERN.test(value)) throw invalid()
    return value
  }
  const text = (value: unknown, maximum: number) => {
    if (typeof value !== 'string' || !value.trim() || value.length > maximum || !hub.models.allowsText(value)) throw invalid()
    return value.trim()
  }
  const sequence = (value: unknown, minimum = 0) => {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || !/^\d+$/u.test(value)) throw invalid()
    return number(Number(value), minimum)
  }
  const page = (value: unknown) => Math.min(100, sequence(value, 1) ?? 50)
  const workspace = async (actor: AuthorizationContext) => ({ ...await conversation.workspace(),
    canCreateRoles: actor.role === 'owner', devices: hub.devices.online().filter(id=>hub.devices.transferAllowed(id)).map(deviceId => ({ deviceId })) })
  services.push(
    service('POST','/api/platform/tools','tools.run',async(request,actor,guard)=>{
      const {tool,prompt,image,confirm}=record(request.body,['tool','prompt','image','confirm'])
      if(confirm!==true) throw forbidden()
      await permit(actor,guard,'execute','account','pool')
      return json(await hub.models.tool(tool,prompt,image,guard.signal))
    }),
    service('GET','/api/platform/pet','platform.pet.read',async(request,actor,guard)=>{
      record(request.query,[])
      if (!hasCapability(actor,'personal.devices')) throw forbidden()
      return json(await hub.pet.view())
    }),
    service('POST','/api/platform/pet','platform.pet.change',async(request,actor,guard)=>{
      if (!hasCapability(actor,'personal.devices')) throw forbidden()
      return json(await hub.pet.change(request.body))
    }),
    service('POST','/api/device-nodes/action','nodes.action',async(request,actor,guard)=>{
      const command = request.body
      if (command && typeof command==='object' && 'action' in command && (command.action==='start'||command.action==='stop')) {
        const { deviceId } = record(command,['action','deviceId'])
        const id = identifier(deviceId)
        await permit(actor,guard,'administer','device',id)
        return json(await hub.devices.setStaticEnabled(id,command.action==='start',async tx=>{
          await hub.auth.assertCurrent(tx,actor)
          guard.ensureCurrent()
        }))
      }
      if (!hasCapability(actor,'host.ssh')) throw forbidden()
      return json(await hub.nodes.action(request.body,guard))
    }),
    service('GET', '/api/jarvis/sessions', 'jarvis.sessions.read', async (request, actor, guard) => {
      const { cursor, q, limit } = record(request.query, ['cursor', 'q', 'limit'])
      const parsed = cursor === undefined ? undefined : /^(\d+):([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u.exec(String(cursor))
      if (parsed === null) throw invalid()
      const search = q === undefined ? undefined : text(q, 160)
      await permit(actor, guard, 'read', 'session', 'all')
      return json(await conversation.list({ limit: page(limit), ...(search ? { search } : {}), ...(parsed ? {
        after: { updatedAt: number(Number(parsed[1])), scopeId: 'web:' + parsed[2] },
      } : {}) }))
    }),
    { ...service('POST', '/api/jarvis/sessions/:sessionId', 'jarvis.sessions.rename', async (request, actor, guard) => {
      const id = sid(request.params.sessionId)
      const { title } = record(request.body, ['title'])
      const value = text(title, 80)
      await permit(actor, guard, 'write', 'session', id)
      return json(await conversation.rename(id, value, actor))
    }), method: 'PUT' },
    service('GET', '/api/jarvis/sessions/:sessionId/messages', 'jarvis.messages.read', async (request, actor, guard) => {
      const id = sid(request.params.sessionId)
      const query = record(request.query, ['limit', 'beforeSeq', 'afterSeq', 'personaId'])
      const beforeSeq = sequence(query.beforeSeq, 1)
      const afterSeq = sequence(query.afterSeq)
      if (beforeSeq !== undefined && afterSeq !== undefined) throw invalid()
      await permit(actor, guard, 'read', 'session', id)
      return json(await conversation.history(id, { limit: page(query.limit), ...(query.personaId === undefined ? {} : { personaId: sid(query.personaId) }),
        ...(beforeSeq === undefined ? {} : { beforeSeq }), ...(afterSeq === undefined ? {} : { afterSeq }) }))
    }),
    service('GET', '/api/jarvis/sessions/:sessionId/messages/stream', 'jarvis.messages.stream', async (request, actor, guard) => {
      const id = sid(request.params.sessionId)
      const { afterRevision } = record(request.query, ['afterRevision'])
      await permit(actor, guard, 'watch', 'session', id)
      return { kind: 'sse', stream: conversation.watch(id, guard.signal, sequence(afterRevision)) }
    }),
    service('GET', '/api/jarvis/sessions/:sessionId/turns/:turnId', 'jarvis.turns.read', async (request, actor, guard) => {
      const id = sid(request.params.sessionId)
      const turnId = identifier(request.params.turnId)
      record(request.query, [])
      await permit(actor, guard, 'read', 'session', id)
      return json(await conversation.turnStatus(actor, id, turnId))
    }),
    service('POST', '/api/jarvis/chat/stream', 'jarvis.chat.stream', async (request, actor, guard) => {
      const input = record(request.body, ['sessionId', 'text', 'clientTurnId', 'personaId', 'revision', 'attachments'])
      const id = sid(input.sessionId ?? 'default')
      const message = input.text
      if (typeof message !== 'string' || !message.trim() || message.length > WEB_CHAT_MAX_MESSAGE_CHARS) throw invalid()
      const files=chatFiles(input.attachments,hub.models.allowsText)
      const turnId = input.clientTurnId === undefined ? randomUUID() : identifier(input.clientTurnId)
      const personaId = input.personaId === undefined ? undefined : sid(input.personaId)
      const revision = input.revision === undefined ? undefined : number(input.revision)
      await permit(actor, guard, 'execute', 'session', id)
      const stream = async function* () {
        try {
          guard.ensureCurrent()
          let pending = ''
          let wake: (() => void) | undefined
          let ended = false
          const reply = conversation.replyWeb(actor, { id, text: message, turnId, files,
            ...(personaId === undefined ? {} : { personaId }), ...(revision === undefined ? {} : { revision }) },
          guard.principal.username ?? 'Owner', delta => {
            guard.ensureCurrent()
            pending += delta
            wake?.()
          }).then(value => ({ value }), error => ({ error })).finally(() => {
            ended = true
            wake?.()
          })
          let emitted = false
          while (!ended || pending) {
            if (!pending) await new Promise<void>(resolve => { wake = resolve })
            wake = undefined
            if (!pending) continue
            guard.ensureCurrent()
            const delta = pending
            pending = ''
            emitted = true
            yield { event: 'text_delta', data: { type: 'text_delta', delta } }
          }
          const result = await reply
          if ('error' in result) throw result.error
          const replyText = result.value
          guard.ensureCurrent()
          if (!emitted) yield { event: 'text_delta', data: { type: 'text_delta', delta: replyText } }
          yield { event: 'turn_complete', data: { type: 'turn_complete', result: { turnId, replyText, status: 'completed', rounds: 1,
            classification: { mode: 'owner_direct', intent: 'casual_chat', taskFirst: false, requiresParticipationPreCheck: false, reason: '' }, toolCallsExecuted: 0,
            pendingApprovals: [], suppressedPersonaExtensions: [], activePersonaExtensions: [] } } }
        } catch (error) {
          if (guard.isCurrent()) yield { event: 'error', data: { type: 'error', ...(
            error instanceof ConversationTurnError ? { code: error.code, message: {
              turn_inflight: 'This turn is still running. Check its status shortly.',
              turn_unknown: 'The model may have processed this turn. Check its status before sending it again.',
              turn_cancelled: 'This turn was cancelled and can be retried.',
              turn_lease_expired: 'This turn stopped before reaching the model. Retry the same turn.',
            }[error.code] } : error instanceof ConversationError ? { code: error.code, message: error.code === 'conflict' ?
              'This chat changed. Reload the conversation and try again.' : 'Unable to continue this chat.' } :
              modelChatError(error) ?? { code: 'request_failed', message: 'The model did not complete the request.' }
          ) } }
        }
      }
      return { kind: 'sse', stream: stream() }
    }),
    service('GET', '/api/jarvis/personas', 'jarvis.personas.read', async (request, actor, guard) => {
      record(request.query, [])
      await permit(actor, guard, 'read', 'agent', actor.agentId)
      return json(await conversation.personas())
    }),
    service('GET', '/api/workspace-sessions', 'workspace.sessions.read', async (request, actor, guard) => {
      record(request.query, [])
      await permit(actor, guard, 'read', 'session', 'all')
      return json(await workspace(actor))
    }),
    service('POST', '/api/workspace-sessions', 'workspace.sessions.change', async (request, actor, guard) => {
      const input = record(request.body, ['action', 'name', 'personaId', 'title', 'sessionId', 'revision', 'focusDeviceId'])
      if (input.action === 'session') {
        record(input, ['action', 'personaId', 'title'])
        const id = 'ws-' + randomUUID()
        await permit(actor, guard, 'write', 'session', id)
        await conversation.bind(id, sid(input.personaId), 0, actor, text(input.title, 96))
      } else if (input.action === 'role') {
        record(input, ['action', 'name'])
        await permit(actor, guard, 'write', 'agent', actor.agentId)
        await conversation.createPersona(text(input.name, 64), actor, () => guard.ensureCurrent())
      } else if (input.action === 'bind') {
        record(input, ['action', 'personaId', 'sessionId', 'revision'])
        const id = sid(input.sessionId)
        await permit(actor, guard, 'write', 'session', id)
        await conversation.bind(id, sid(input.personaId), number(input.revision), actor)
      } else if (input.action === 'focus') {
        record(input, ['action', 'personaId', 'sessionId', 'revision', 'focusDeviceId'])
        const id = sid(input.sessionId)
        const target = input.focusDeviceId === null ? null : identifier(input.focusDeviceId)
        if (target && (!hub.devices.transferAllowed(target) || !hub.devices.online().includes(target))) throw notFound()
        await permit(actor, guard, 'write', 'session', id)
        await conversation.focus(id, sid(input.personaId), number(input.revision), target, actor)
      } else throw invalid()
      return json(await workspace(actor))
    }),
  )
  return services
}

export function createPlatformPersonaServices(hub: PlatformHub): AgentConsoleService[] {
  return AGENT_CONSOLE_SERVICES.filter(service => service.operation === 'persona.read' || service.operation === 'persona.write').map(service => ({
    ...service, ...(service.method === 'PUT' ? { maxBodyBytes: 1024 * 1024 } : {}),
    async handle(request, context) {
      if (context.principal.via !== 'session') throw new AgentConsoleError('forbidden')
      if (Object.keys(request.query).length) throw invalid()
      context.ensureCurrent()
      const actor = await hub.auth.authenticatedOwner('console', context.principal.id, context.signal)
      await hub.auth.authorize(actor, service.method === 'GET' ? 'read' : 'write', { kind: 'agent', id: actor.agentId })
      context.ensureCurrent()
      if (service.method!=='GET' && actor.role!=='owner') throw forbidden()
      const data = service.method === 'GET' ? await hub.conversation.personaLibrary() :
        { view: await hub.conversation.savePersonaLibrary(request.body, actor, () => context.ensureCurrent()), requiresRestart: false }
      context.ensureCurrent()
      const serialized = JSON.stringify(data)
      if (!hub.models.allowsText(serialized)) throw new AgentConsoleError('forbidden')
      return { kind: 'json' as const, value: JSON.parse(serialized) as AgentConsoleJson }
    },
  }))
}
