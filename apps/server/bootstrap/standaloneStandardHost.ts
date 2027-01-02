import { taskCapability } from './platformBusinessTasks.js'
import { createPlatformButler } from './platformButler.js'
import { createPlatformPlugins } from './platformPlugins.js'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import { databaseUrl } from '../../../packages/core/storage-sql/sql/infrastructure/database.js'
import { isStandaloneConfigDatabase, nextStandaloneConfigDatabaseContent } from './standaloneAgentConfigDatabase.js'
import { checkStandaloneAgentConfigDatabaseDestination, publishStandaloneAgentConfigDatabase, readStandaloneAgentSourceSnapshot, isStandaloneAgentSourceSnapshotCurrent } from './standaloneAgentConfigSources.js'
import { readConfigJson, readStandaloneConfigDocument } from './standaloneAgentConfigDocument.js'
import { modelDataDir } from './standaloneModelCredentials.js'
import { readStandaloneAgentConsoleConfig } from './standaloneAgentConsoleConfig.js'
import { resolvePlatformIdentity } from '../modules/runtime/domain/platformIdentity.js'
import { readContainerSetupTicket } from './containerSetupTicket.js'
import { createStandaloneAgentConsole } from './standaloneAgentConsole.js'
import { openStandaloneAgentConsoleAuth } from './standaloneAgentConsoleAuth.js'
import { hasCapability } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { AgentConsolePrincipal,AgentConsoleGuard,AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { openPlatformHub, type PlatformHub } from './platformHub.js'
import { createPlatformPersonaServices, platformServices } from './platformServices.js'
import { createPlatformOwnerData } from './platformOwnerData.js'
import type { readStandaloneAgentConfig } from './standaloneAgentConfig.js'

export { standardReadinessPath } from './standaloneAgentConsole.js'

export function initializeStandardHost(file: string, options:{container?:boolean}={}) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const destination = checkStandaloneAgentConfigDatabaseDestination(file)
  const sources = {
    format: 'json' as const,
    host: JSON.stringify({ version: 1, instance: 'shiloh', assembly: 'standard', identity: {
      tenantId: 'shiloh', agentId: 'shiloh', ownerUserId: 'owner', deviceId: 'hub', principalId: 'owner',
    }, console: options.container ? {enabled:true,host:'0.0.0.0',port:8787,allowSetup:false,containerSetup:true} : { enabled: true, host: '127.0.0.1', port: 8787, allowSetup: true } }),
    bindings: JSON.stringify({ version: 1, agents: [{ id: 'shiloh', personaId: null }], connections: [], bindings: [] }),
    personas: undefined,
  }
  const content = nextStandaloneConfigDatabaseContent(sources)
  publishStandaloneAgentConfigDatabase(destination, content, () => {})
}

type FullConfig = ReturnType<typeof readStandaloneAgentConfig>
type Options = Parameters<FullConfig['openLocalConsoleHost']>[1] & { hostMode?: 'standard' | 'compat' }
/** Route fresh installations to the same SQLite host as remote databases.
 * An existing pre-v27 store must never silently appear as a new empty workspace. */
export function isStandardStartup(file: string) {
  file = path.resolve(file)
  if (!isStandaloneConfigDatabase(file) || !existsSync(file)) return false
  const snapshot = readStandaloneAgentSourceSnapshot(file)
  const raw = readConfigJson(snapshot.sources.host)
  if (raw.assembly !== 'standard' || (Array.isArray(raw.connections) && raw.connections.length)) return false
  if (typeof raw.instance !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(raw.instance)) throw new Error('Invalid standard instance')
  return !existsSync(path.join(modelDataDir(file,raw.instance,raw.dataDir),'jarvis-unified.sqlite'))
}
export function readStandardConfig(file:string, env:NodeJS.ProcessEnv = process.env) {
  const sourceSnapshot = readStandaloneAgentSourceSnapshot(path.resolve(file))
  const raw = readConfigJson(sourceSnapshot.sources.host)
  if (raw.assembly !== 'standard' || raw.version !== 1 || typeof raw.instance !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(raw.instance) ||
    raw.connections !== undefined && (!Array.isArray(raw.connections) || raw.connections.length > 0)) throw new Error('Expected standalone standard configuration')
  const identity = resolvePlatformIdentity(raw.identity,raw.instance)
  const dataDir = modelDataDir(file,raw.instance,raw.dataDir)
  if (existsSync(path.join(dataDir,'jarvis-unified.sqlite'))) throw new Error('Existing local data requires offline migration')
  const settings = readStandaloneAgentConsoleConfig(raw.console ?? {enabled:true,allowSetup:true},{
    directory:path.dirname(path.resolve(file)),dataDir,env,requireCredentials:true,
  })
  return { hostMode:'standard' as const,sourceSnapshot,identity,instance:raw.instance,dataDir,console:settings,usesChannelRuntime:false,env }
}

export async function openStandardHost(config: FullConfig | ReturnType<typeof readStandardConfig>, options:Options) {
  if (config.usesChannelRuntime) throw new Error('External transports must register separately')
  const env = 'env' in config ? config.env : config.hostEnvironment ?? process.env
  const hostMode = options.hostMode ?? config.hostMode
  if (hostMode === 'compat') {
    if (!('openLocalConsoleHost' in config) || databaseUrl(env) || env.SHILOH_STANDARD_SQL === '1' || env.SHILOH_WORKFLOW_DEVICES_CONFIG)
      throw new Error('Compatibility mode requires the local console and local storage')
    return config.openLocalConsoleHost(config,options)
  }
  if (hostMode !== 'standard') throw new Error('Explicit host mode required')
  if (existsSync(path.join(config.dataDir,'jarvis-unified.sqlite'))) throw new Error('Existing local data requires offline migration or explicit compatibility mode')
  const {identity,instance,sourceSnapshot,dataDir,console:settings}=config
  const host = readStandaloneConfigDocument(sourceSnapshot.sources.host,sourceSnapshot.sources.format).toJS()
  const source=sourceSnapshot.sources
  const platform=await openPlatformHub({identity,instance,host,dataDir,env,signal:options.signal,onLost:options.onLost,
    personas:readStandaloneConfigDocument(source.personas,source.format).toJS(),
    bindings:readStandaloneConfigDocument(source.bindings,source.format).toJS()})
  const authority={signal:options.signal,isCurrent:()=>platform.current() && isStandaloneAgentSourceSnapshotCurrent(sourceSnapshot)}
  let auth:Awaited<ReturnType<typeof openStandaloneAgentConsoleAuth>>|undefined
  let server:ReturnType<typeof createStandaloneAgentConsole>|undefined
  let closed:Promise<void>|undefined
  const close=()=>closed??=(async()=>{
    try { await platform.rawDevices.close(); await server?.close() }
    finally { try { await auth?.close() } finally { await platform.close() } }
  })()
  try {
    const epoch=randomUUID()
    function available(actor:AuthorizationContext,operation:string) {
      if (operation.startsWith('platform.users.') || operation==='persona.write') return actor.role==='owner'
      if (operation.startsWith('platform.transport.') || operation==='platform.plugins.change') return hasCapability(actor,'host.manage')
      if (operation.startsWith('projects.')) return hasCapability(actor,'host.workspace')
      if (operation==='nodes.action') return hasCapability(actor,'host.ssh') || hasCapability(actor,'host.manage') ||
        Object.values(actor.deviceAcl??{}).some(rights=>rights.includes('administer'))
      if (operation.startsWith('platform.pet.') || operation.startsWith('transfers.') ||
          operation.startsWith('enrollment.') && operation!=='enrollment.list') return hasCapability(actor,'personal.devices')
      return true
    }
    async function resolve(principal:AgentConsolePrincipal,guard:AgentConsoleGuard) {
      const token=principal.via==='token'
      const snapshot=auth?.identity?.(principal)
      if (!token && (!snapshot || snapshot.tenantId!==identity.tenantId)) throw new AgentConsoleError('unauthorized')
      const authority=platform.rootAuth.forUser(snapshot?.userId??identity.ownerUserId)
      const actor=await authority.authenticatedOwner(token?'mcp':'console',principal.id,guard.signal)
        .catch(()=>{throw new AgentConsoleError('unauthorized')})
      if (snapshot && (actor.policyRevision!==snapshot.policyRevision || actor.grantGeneration!==snapshot.grantGeneration ||
          actor.role!==snapshot.role)) throw new AgentConsoleError('unauthorized')
      guard.ensureCurrent()
      return actor
    }
    const users=platform.directory, businessTasks=platform.businessTasks
    const catalogue=new WeakMap<PlatformHub,Map<string,AgentConsoleService>>()
    function servicesFor(view:PlatformHub) {
      let result=catalogue.get(view)
      if (result) return result
      const installed=build(view)
      result=new Map(installed.map(service=>[service.operation,service]))
      if (result.size!==installed.length) throw new Error('Duplicate platform operation')
      catalogue.set(view,result)
      return result
    }
    const services:AgentConsoleService[]=[...servicesFor(platform).values()].map(definition=>({
      ...definition,
      async handle(request,context) {
        const actor=await resolve(context.principal,context)
        if (!available(actor,definition.operation)) throw new AgentConsoleError('forbidden')
        const view=await platform.forActor(actor)
        // The console ends this signal after the last byte, including SSE.
        view.retain(context.signal)
        const handler=servicesFor(view).get(definition.operation)
        if (!handler?.handle) throw new AgentConsoleError('unavailable')
        context.ensureCurrent()
        const result=await handler.handle(request,context)
        if (result.kind==='json' && !view.models.allowsText(JSON.stringify(result.value))) throw new AgentConsoleError('forbidden')
        return result
      }
    }))
    function build(platform:PlatformHub):AgentConsoleService[] {
      const services=[...platformServices(platform,{conversation:true}), ...createPlatformPersonaServices(platform)]
      const personal = [...createPlatformButler(platform,platform.db,platform.auth.scope.ownerUserId===identity.ownerUserId?env:{}),...createPlatformPlugins(platform,platform.db), ...platform.preferenceServices, ...createPlatformOwnerData(platform)]
      for (const service of personal) services.push({...service,async handle(request,ctx){
        if (ctx.principal.via==='token' || !service.handle) throw new Error('Owner console required')
        const actor=await platform.auth.authenticatedOwner('console',ctx.principal.id,ctx.signal)
        await platform.auth.authorize(actor,service.method==='GET'?'read':'write',{kind:'agent',id:identity.agentId})
        ctx.ensureCurrent()
        return service.handle(request,ctx)
      }})
      const state=()=>({hostMode,processEpoch:epoch,loadedRevision:sourceSnapshot.revision,storedRevision:sourceSnapshot.revision,
        phase:'active',requiresRestart:false})
      const read=(operation:string, get:()=>unknown)=>{
        const definition=AGENT_CONSOLE_SERVICES.find(s=>s.operation===operation)!
        services.push({...definition,async handle(_,ctx){
          const actor=await platform.auth.authenticatedOwner('console',ctx.principal.id,ctx.signal)
          await platform.auth.authorize(actor,'read',{kind:'agent',id:identity.agentId})
          const value=await get()
          ctx.ensureCurrent()
          return {kind:'json',value:value as AgentConsoleJson}
        }})
      }
      read('host.readiness',()=>({hostMode,ready:authority.isCurrent(),accounts:[],configuration:state(),managedRestart:false,
        database:platform.dialect,cache:platform.cache.status()}))
      read('config-state.read',state)
      read('workspace.read',async()=>{
        const permissions=await users.taskAccess.taskPermissions(platform.auth.scope.ownerUserId)
        return {hostMode,mode:'standalone',version:1,tenantId:identity.tenantId,userId:platform.auth.scope.ownerUserId,observedAt:Date.now(),revision:sourceSnapshot.revision,
        ...(platform.transport.current().allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        agents:[{id:identity.agentId,name:identity.agentId==='shiloh'?'Hespera':identity.agentId,personaId:'default',personaName:identity.agentId==='shiloh'?'Hespera':identity.agentId,conversations:[]}],
        connections:[],configState:state(),cognition:{status:'planned'},capabilities:services.filter(s=>available(platform.scheduler,s.operation) && taskCapability(s.operation,permissions)).map(s=>({operation:s.operation,
          scope:s.scope,status:'available',effect:s.method==='GET'?'read':'write',reason:''}))}
      })
      services.push({ method: 'GET', path: '/api/jarvis/workspace', operation: 'jarvis.workspace.read', scope: 'global',
        async handle(request, ctx) {
          if (ctx.principal.via !== 'session' || Object.keys(request.query).length) throw new AgentConsoleError('forbidden')
          const actor = await platform.auth.authenticatedOwner('console', ctx.principal.id, ctx.signal)
          await platform.auth.authorize(actor, 'read', { kind: 'agent', id: identity.agentId })
          const has = (operation: string) => services.some(service => service.operation === operation && !!service.handle) && available(actor, operation)
          const builtInTools = has('tools.run') ? await platform.models.builtInTools() : []
          ctx.ensureCurrent()
          return { kind: 'json', value: { builtInTools, attachmentProfile: 'standard',
            approvals: { list: has('jarvis.approvals.read'), decide: has('jarvis.approvals.approve') && has('jarvis.approvals.reject'), createInChat: false },
            reminders: { list: has('jarvis.commitments.read'), createInChat: false },
            turnStatus: has('jarvis.turns.read'),
          } }
        },
      })
      read('jarvis.devices.read',()=>({devices:platform.devices.status()}))
      read('tasks.list',async()=>({nativeSessions:false,tasks:await platform.executions.recentTaskCenter(platform.auth.scope),sessions:(await platform.inbox()).sessions,
        ...(hasCapability(platform.scheduler,'host.manage') || platform.scheduler.deviceAcl?.[identity.deviceId]?.includes('read') ? {selfDeviceId:identity.deviceId} : {})}))
      const taskActionDef = AGENT_CONSOLE_SERVICES.find(s => s.operation === 'tasks.action')!
      services.push({
        ...taskActionDef,
        async handle(request, ctx) {
          if (ctx.principal.via === 'token') throw new AgentConsoleError('forbidden')
          const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? request.body as Record<string, AgentConsoleJson> : undefined
          const action = typeof body?.action === 'string' ? body.action : ''
          if (!action) throw new AgentConsoleError('invalid_request')
          const actor = await platform.auth.authenticatedOwner('console', ctx.principal.id, ctx.signal)
          await platform.auth.authorize(actor, action === 'discover' ? 'read' : 'write', { kind: 'agent', id: identity.agentId })
          ctx.ensureCurrent()
          if (action === 'discover') {
            const { sessions } = await platform.inbox()
            return { kind: 'json', value: { ok: true, discovered: sessions.length, onlineDevices: platform.devices.online().length } }
          }
          throw new AgentConsoleError('unavailable')
        },
      })
      read('nodes.list',async()=>({
        ...(hasCapability(platform.scheduler,'host.ssh')?await platform.nodes.list():platform.devices.nodesList()),
        controls:platform.devices.controls()
      }))
      services.push(...platform.enrollment.services(!!settings.containerSetup))
      read('account-pool.read',async()=>{
        const [snapshot, dailyBudgets] = await Promise.all([
          platform.pool.snapshot(platform.auth.rootScope), platform.models.dailyBudgets(),
        ])
        const { channels, keys } = snapshot
        // Never project personal bindings from the raw root pool into a different owner's view.
        const cli = platform.scheduler.role === 'owner' ? await platform.cliInventory?.snapshot() : undefined
        const visible = [...channels.filter(row => row.track === 'api' ||
          platform.scheduler.role === 'owner' && !row.channelId.startsWith('cli-v1:')), ...(cli?.channels ?? [])]
        const readiness = await platform.models.chatReadiness(snapshot, dailyBudgets)
        return {managedBy:'platform', dailyBudgets, ...readiness,
          settings:{cliStrategy:'ordered',apiStrategy:'CacheFirst',accountSwitch:'auto_quiet',scenes:{}},
          entries:visible.map(channel=>({
            id:channel.channelId,track:channel.track,provider:channel.provider,label:channel.channelId,
            quotaSubjectId:channel.channelId,enabled:channel.enabled,windows:[],localCooldownUntil:null,
            ...(channel.track==='api'?{model:channel.aliases.model,configured:keys.some(key=>key.channelId===channel.channelId &&
              platform.models.credentialAvailable(channel,key))}:
              {deviceId:channel.deviceId,profileId:channel.profileId}),
          }))}
      })
      const memberService=(method:'GET'|'POST'):AgentConsoleService=>({
        operation:method==='GET'?'platform.users.read':'platform.users.change',method,path:'/api/platform/users',scope:'global',
        async handle(request,ctx) {
          if (ctx.principal.via!=='session'||Object.keys(request.query).length) throw new AgentConsoleError('forbidden')
          const actor=await resolve(ctx.principal,ctx)
          const value=method==='GET'?await users.list(actor):await users.manage(actor,request.body,()=>ctx.ensureCurrent())
          return {kind:'json',value:JSON.parse(JSON.stringify(value)) as AgentConsoleJson}
        },
      })
      services.push(memberService('GET'),memberService('POST'), ...businessTasks.services(ctx=>resolve(ctx.principal,ctx)))
      return services
    }
    let address
    if (settings.enabled) {
      auth=await openStandaloneAgentConsoleAuth({
        directoryStore:users,authority,userFile:settings.userFile,env,allowSetup:settings.allowSetup,secureCookies:settings.secureCookies,
        ...(settings.sessionTtlMs !== undefined ? {sessionTtlMs:settings.sessionTtlMs} : {}),
        ...(settings.tokenEnv?{tokenEnv:settings.tokenEnv}:{}),
        ...(settings.containerSetup ? {containerSetup:true,setupTicket:readContainerSetupTicket(env.SHILOH_SETUP_TICKET_FILE)}:{}),
        policy:{operations:[...services.map(s=>s.operation),'bindings.list','bindings.read','transfers.files'],
          authorize:async(actor,operation,binding)=>binding || actor.via === 'token' &&
            operation !== 'workflows.trigger' && operation !== 'workflows.run' ? 'denied' : 'allowed'},
      },options.sessions)
      const integration=()=>platform.forUser(identity.ownerUserId)
      server=createStandaloneAgentConsole({auth,services,authority,externalTasks:businessTasks.external,bindings:{list:()=>[],resolve:()=>undefined},
        async consoleTransfers(principal,guard) {
          const actor=await resolve(principal,guard)
          if (!hasCapability(actor,'personal.devices')) throw new AgentConsoleError('forbidden')
          const view=await platform.forActor(actor)
          view.retain(guard.signal)
          return view.transfers
        },
        transfers:{async handle(input) {
          const view=await platform.forDevice(input.req.headers['x-shiloh-device'])
          return view.transfers.handle(input)
        }},
        secureNodeRead:platform.rawDevices.secure,enrollment:platform.rawEnrollment,
        modelProxyHost:platform.trustedProxyHost,
        frontendDir:settings.frontendDir,host:settings.host,port:settings.port,standardReadiness:true,
        channelInbound:async (...args)=>(await integration()).channels.receive(...args),
        workflowGithub:async (...args)=>(await integration()).github(...args),
        workflowQuota:async (...args)=>(await integration()).observeQuota(...args),
        petUpload:async(req,body)=>{
          const view=await platform.forDevice(body.deviceId)
          const release=view.retain()
          try { return await view.pet.upload(req,body) } finally { release() }
        },
        cliBriefing:platform.rawDevices.claimBriefing,secureBriefing:platform.rawDevices.secure,
        allowsResponse:body=>platform.publicModels.allowsPublicText(typeof body==='string'?body:Buffer.from(body).toString('utf8'))})
      platform.rawDevices.attachToHttpServer(server.server)
      address=await server.listen()
    }
    if (!authority.isCurrent()) throw new Error('Platform authority expired during startup')
    return {hostMode,runtime:{platform},address,close,captureSessions:()=>auth?.captureRestartSessions()}
  } catch(error) { await close(); throw error }
}
