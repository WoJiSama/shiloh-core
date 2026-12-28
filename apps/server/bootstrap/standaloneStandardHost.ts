import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { AGENT_CONSOLE_SERVICES, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { createAgentManagementBindings } from '../modules/runtime/infrastructure/agentManagementBindings.js'
import { createAgentSecretTextCheck } from '../../../plugins/channel-qq/modules/messaging/infrastructure/agentSecretText.js'
import { createAgentDiagnostics } from '../../../plugins/channel-qq/modules/runtime/infrastructure/agentDiagnostics.js'
import { openAgentOperationJournal } from '../../../plugins/channel-qq/modules/runtime/infrastructure/agentOperationJournal.js'
import { createStandaloneAgentCandidateValidator, type readStandaloneAgentConfig } from './standaloneAgentConfig.js'
import { nextStandaloneConfigDatabaseContent } from './standaloneAgentConfigDatabase.js'
import { checkStandaloneAgentConfigDatabaseDestination, publishStandaloneAgentConfigDatabase } from './standaloneAgentConfigSources.js'
import { readContainerSetupTicket } from './containerSetupTicket.js'
import { acquirePlatformHost } from './platformHostAuthority.js'
import { createStandaloneAgentConsole } from './standaloneAgentConsole.js'
import { openStandaloneAgentConsoleAuth } from './standaloneAgentConsoleAuth.js'
import { createStandaloneAgentConsolePersistence } from './standaloneAgentConsolePersistence.js'
import { createStandaloneAgentConsoleServices } from './standaloneAgentConsoleServices.js'
import { createStandaloneAgentWorkspace } from './standaloneAgentWorkspace.js'
import { standaloneAgentSecrets } from './standaloneAgentSecrets.js'
import { createStandaloneJarvisRuntime } from './standaloneJarvisRuntime.js'

type Config = ReturnType<typeof readStandaloneAgentConfig>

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
  createStandaloneAgentCandidateValidator(destination, process.env, { sourceSnapshot: {
    hostFile: destination, sources, versions: content.versions,
  } })(sources)
  publishStandaloneAgentConfigDatabase(destination, content, () => {})
}

/** Same kernel, device gateway, butler, auth, configuration CAS and console as a channel host. */
export async function openStandardHost(config: Config, options: {
  signal: AbortSignal
  onLost(): void
  sessions?: unknown
  onCommitted?(revision: string): void
  onFailure?: NonNullable<Parameters<typeof createAgentDiagnostics>[0]>['onFailure']
}) {
  if (config.usesChannelRuntime) throw new Error('Detected channel configuration in a local-only host')
  config.checkBindings()
  options.signal.throwIfAborted()
  const lease = acquirePlatformHost({ ...config, onLost: options.onLost })
  const shutdown = new AbortController()
  const signal = AbortSignal.any([shutdown.signal, options.signal])
  const authority = { signal, isCurrent: () => !signal.aborted && lease.isCurrent() }
  let runtime: ReturnType<typeof createStandaloneJarvisRuntime> | undefined
  let auth: Awaited<ReturnType<typeof openStandaloneAgentConsoleAuth>> | undefined
  let server: ReturnType<typeof createStandaloneAgentConsole> | undefined
  let journal: Awaited<ReturnType<typeof openAgentOperationJournal>> | undefined
  let closing: Promise<void> | undefined
  const secrets = new Set(standaloneAgentSecrets(config, process.env))
  let permits = createAgentSecretTextCheck([...secrets])
  const allowsText = Object.defineProperty((value:string) => permits(value),'maxSecretLength',{get:()=>permits.maxSecretLength??0})
  const diagnostics = createAgentDiagnostics({
    logger: console, allowsLabel: allowsText,
    sink: { async append(event, observe) { return await journal?.append(event, observe) ?? false } },
    ...(options.onFailure ? { onFailure: options.onFailure } : {}),
    get configurationRevision() { return config.sourceSnapshot.revision },
  })
  const close = () => closing ??= (async () => {
    shutdown.abort()
    const errors: unknown[] = []
    for (const step of [
      () => runtime?.closeTransports(), () => server?.close(), () => runtime?.close(), () => auth?.close(),
      () => diagnostics.flush(), async () => { if (journal && !await journal.close()) throw new Error('Journal flush failed') }, () => lease.close(),
    ]) {
      try { await step() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to drain standard host')
  })()
  try {
    journal = await openAgentOperationJournal({ dataDir: config.dataDir, ...config.operationLogging, allowsText })
    const persistence = createStandaloneAgentConsolePersistence({
      enabled: config.console.enabled, hostFile: config.sourceSnapshot.hostFile, loaded: config.sourceSnapshot, authority,
      ...(options.onCommitted ? { onCommitted(revision: string) {
        // Keep authority valid until the committed response reaches its client.
        void Promise.resolve(server?.close('restart')).then(() => options.onCommitted?.(revision)).catch(options.onLost)
      } } : {}),
      providerEnv: process.env,
      prepareLiveUpdate(section, sources) {
        const next = config.prepareLiveUpdate(section, sources)
        const updated = createAgentSecretTextCheck([...secrets, ...next.secrets])
        return snapshot => {
          for (const value of next.secrets) if (value) secrets.add(value)
          permits = updated
          next.apply(snapshot)
        }
      },
      resolveStoredProviderKey: (slot, index) => config.modelPools[slot]?.entries[index]?.backend.apiKey,
      resolveServiceKey: slot => slot === 'tools.search' ? config.tools.search?.apiKey :
        config.semanticMemory[slot === 'semanticMemory.embedding' ? 'embedding' : 'rerank']?.apiKey,
      validateCandidate: createStandaloneAgentCandidateValidator(config.sourceSnapshot.hostFile, process.env, { sourceSnapshot: config.sourceSnapshot }),
    })
    const current = () => authority.isCurrent() && persistence.execution.isCurrent()
    const executionSignal = AbortSignal.any([signal, persistence.execution.signal])
    const guardedFetch: typeof fetch = (url, init) => {
      if (!current()) throw new Error('Host authorization expired')
      return fetch(url, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([executionSignal, init.signal]) : executionSignal })
    }
    if (!current()) throw new Error('Host configuration changed during startup')
    const { agentId, ownerUserId } = config.identity
    runtime = createStandaloneJarvisRuntime({
      tenantId: config.identity.tenantId, principalId: config.identity.principalId, deviceId: config.identity.deviceId,
      channels: { qq: false, dingtalk: false, voice: config.voiceChannel },
      dataDir: config.dataDir, agentId, ownerUserId, personaLiving: config.personaLiving,
      scopedOwner: lease.scopedOwner, qqLegacyScopeOwner: null, diagnostics, allowsText,
      resolveChatBackend: () => config.modelPools.model.entries[0]!.backend,
      get chatPool() { return config.modelPools.model },
      resolveEmbeddingBackend: () => {
        const emb = config.semanticMemory.embedding
        return config.semanticMemory.enabled && emb ? { apiUrl: emb.baseUrl, apiKey: emb.apiKey, model: emb.name } : null
      },
      fetch: guardedFetch, fetchDirect: guardedFetch,
    })
    const hub = runtime
    executionSignal.addEventListener('abort', () => { void hub.closeTransports().catch(options.onLost) }, { once: true })
    await hub.start()
    executionSignal.throwIfAborted()
    const settings = config.console
    let address
    if (settings.enabled) {
      const bindings = createAgentManagementBindings(config.loadedBindings)
      auth = await openStandaloneAgentConsoleAuth({
        ...(settings.containerSetup ? {containerSetup:true,setupTicket:readContainerSetupTicket(process.env.SHILOH_SETUP_TICKET_FILE)} : {}),
        userFile: settings.userFile, authority, allowSetup: settings.allowSetup, secureCookies: settings.secureCookies,
        ...(settings.tokenEnv ? { tokenEnv: settings.tokenEnv } : {}),
        ...(settings.legacyUserFile ? { legacyUserFile: settings.legacyUserFile } : {}),
        policy: {
          operations: [...AGENT_CONSOLE_SERVICES.map(service => service.operation), 'bindings.list', 'bindings.read', 'agents.read', 'connections.read', 'observe.host', 'transfers.files', 'transfers.clipboard'],
          authorize: async (_principal, _operation, binding) => binding ? 'denied' : 'allowed',
        },
      }, options.sessions)
      const services: AgentConsoleService[] = [
        ...createStandaloneAgentConsoleServices({ bindings, auth, config: persistence.config,
          providers: persistence.providers, configuration: persistence.configuration, configState: persistence.state, commits: persistence.commits }),
        ...hub.services,
        { ...AGENT_CONSOLE_SERVICES.find(service => service.operation === 'host.readiness')!, async handle(_request, context) {
          return { kind: 'json', value: { ready: current(), accounts: [], configuration: persistence.state(context), managedRestart: false } }
        } },
      ]
      services.push(createStandaloneAgentWorkspace({ bindings, auth, agents: () => config.workspaceAgents,
        connections: () => [], services: () => services, configState: persistence.state }))
      server = createStandaloneAgentConsole({ channelActions:hub.channelActions, cliBriefing:hub.wsDeviceV2.claimBriefing, cliConfig:hub.cliConfig, automation:hub.automation, transfers: hub.transfers, enrollment: hub.enrollment, frontendDir: settings.frontendDir, host: settings.host, port: settings.port,
        authority, bindings, auth, services, execution: persistence.execution, commits: persistence.commits,
        allowsResponse: body => allowsText(typeof body === 'string' ? body : Buffer.from(body).toString('utf8')) })
      hub.wsDeviceServer.attachToHttpServer(server.server)
      hub.wsDeviceV2.attachToHttpServer(server.server)
      hub.deviceOtaService.attachHttpDownloadRoute(server.server)
      address = await server.listen()
    }
    if (!current()) throw new Error('Host authorization expired')
    diagnostics.emit({ stage: 'host', operation: 'host_start', outcome: 'succeeded' })
    return { runtime: hub, address, close, captureSessions: () => auth?.captureRestartSessions() }
  } catch (error) {
    await close()
    throw error
  }
}
