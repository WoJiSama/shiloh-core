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
import { openPlatformHub } from './platformHub.js'
import { createPlatformPersonaServices, platformServices } from './platformServices.js'
import { createPlatformOwnerData } from './platformOwnerData.js'
import type { readStandaloneAgentConfig } from './standaloneAgentConfig.js'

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
type Options = Parameters<FullConfig['openLocalConsoleHost']>[1]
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
  return { sourceSnapshot,identity,instance:raw.instance,dataDir,console:settings,usesChannelRuntime:false,env }
}

export async function openStandardHost(config: FullConfig | ReturnType<typeof readStandardConfig>, options:Options) {
  if (config.usesChannelRuntime) throw new Error('External transports must register separately')
  const env = 'env' in config ? config.env : process.env
  const url=databaseUrl(env)
  // Existing local installations can supply the original console extensions. They cannot create a remote shadow database.
  if (!url && 'openLocalConsoleHost' in config && !env.SHILOH_WORKFLOW_DEVICES_CONFIG) {
    return config.openLocalConsoleHost(config,options)
  }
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
    try { await platform.devices.close(); await server?.close() }
    finally { try { await auth?.close() } finally { await platform.close() } }
  })()
  try {
    const services=[...platformServices(platform,{conversation:true}), ...createPlatformPersonaServices(platform)]
    const ownerOnly = [...createPlatformButler(platform,platform.db,env),...createPlatformPlugins(platform,platform.db), ...platform.preferenceServices, ...createPlatformOwnerData(platform)]
    for (const service of ownerOnly) services.push({...service,async handle(request,ctx){
      if (ctx.principal.via==='token' || !service.handle) throw new Error('Owner console required')
      const actor=await platform.auth.authenticatedOwner('console',ctx.principal.id,ctx.signal)
      await platform.auth.authorize(actor,service.method==='GET'?'read':'write',{kind:'agent',id:identity.agentId})
      ctx.ensureCurrent()
      return service.handle(request,ctx)
    }})
    const epoch=randomUUID()
    const state=()=>({processEpoch:epoch,loadedRevision:sourceSnapshot.revision,storedRevision:sourceSnapshot.revision,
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
    read('host.readiness',()=>({ready:authority.isCurrent(),accounts:[],configuration:state(),managedRestart:false,
      database:platform.dialect,cache:platform.cache.status()}))
    read('config-state.read',state)
    read('workspace.read',()=>({mode:'standalone',version:1,observedAt:Date.now(),revision:sourceSnapshot.revision,
      ...(platform.transport.current().allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      agents:[{id:identity.agentId,name:identity.agentId,personaId:'default',personaName:identity.agentId,conversations:[]}],
      connections:[],configState:state(),cognition:{status:'planned'},capabilities:services.map(s=>({operation:s.operation,
        scope:s.scope,status:'available',effect:s.method==='GET'?'read':'write',reason:''}))}))
    read('jarvis.devices.read',()=>({devices:platform.devices.status()}))
    read('tasks.list',async()=>({tasks:await platform.executions.recentTaskCenter(identity),sessions:(await platform.inbox()).sessions,selfDeviceId:identity.deviceId}))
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
    read('nodes.list',()=>platform.nodes.list())
    services.push(...platform.enrollment.services(!!settings.containerSetup))
    read('account-pool.read',async()=>{
      const {channels, keys} = await platform.pool.snapshot(platform.auth.scope)
      return {managedBy:'platform', settings:{cliStrategy:'ordered',apiStrategy:'CacheFirst',accountSwitch:'auto_quiet',scenes:{}},
        entries:channels.map(channel=>({
          id:channel.channelId,track:channel.track,provider:channel.provider,label:channel.channelId,
          quotaSubjectId:channel.channelId,enabled:channel.enabled,windows:[],localCooldownUntil:null,
          ...(channel.track==='api'?{model:channel.aliases.model,configured:keys.some(key=>key.channelId===channel.channelId)}:
            {deviceId:channel.deviceId,profileId:channel.profileId}),
        }))}
    })
    let address
    if (settings.enabled) {
      auth=await openStandaloneAgentConsoleAuth({
        authority,userFile:settings.userFile,env,allowSetup:settings.allowSetup,secureCookies:settings.secureCookies,
        ...(settings.tokenEnv?{tokenEnv:settings.tokenEnv}:{}),
        ...(settings.containerSetup ? {containerSetup:true,setupTicket:readContainerSetupTicket(env.SHILOH_SETUP_TICKET_FILE)}:{}),
        policy:{operations:[...services.map(s=>s.operation),'bindings.list','bindings.read','transfers.files'],
          authorize:async(actor,operation,binding)=>binding || actor.via === 'token' &&
            operation !== 'workflows.trigger' && operation !== 'workflows.run' ? 'denied' : 'allowed'},
      },options.sessions)
      server=createStandaloneAgentConsole({auth,services,authority,bindings:{list:()=>[],resolve:()=>undefined},
        transfers:platform.transfers,secureNodeRead:platform.devices.secure,enrollment:platform.enrollment,
        frontendDir:settings.frontendDir,host:settings.host,port:settings.port,
        channelInbound:platform.channels.receive,workflowGithub:platform.github,workflowQuota:platform.observeQuota,
        petUpload:platform.pet.upload,cliBriefing:platform.devices.claimBriefing,secureBriefing:platform.devices.secure,
        allowsResponse:body=>platform.models.allowsText(typeof body==='string'?body:Buffer.from(body).toString('utf8'))})
      platform.devices.attachToHttpServer(server.server)
      address=await server.listen()
    }
    if (!authority.isCurrent()) throw new Error('Platform authority expired during startup')
    return {runtime:{platform},address,close,captureSessions:()=>auth?.captureRestartSessions()}
  } catch(error) { await close(); throw error }
}
