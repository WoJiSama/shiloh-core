import { createHash } from 'node:crypto'
import { neutralAgentPersonaId } from '../../../../plugin-sdk/contracts/agentBinding.js'
import type { KernelToolContext, KernelToolDefinition } from '../../../../plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../../../plugin-sdk/contracts/agentTool.js'
import type { JarvisMcpServerSetting, McpKernelBridgePort, McpKernelServerStatus } from '../../../../plugin-sdk/contracts/butlerBrain.js'
import type { UnifiedScopeKey } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { MCPClientManager } from '../../tools/infrastructure/MCPClient.js'
import { openAgentMcpTools, type AgentMcpServerConfig, type AgentMcpTools, type AgentMcpToolsOptions } from '../../tools/infrastructure/agentMcpTools.js'

export interface McpKernelBridgeOptions {
  readonly hostMcp?: AgentMcpTools
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: typeof fetch
  readonly openMcpTools?: typeof openAgentMcpTools
  readonly onServerFailure?: (event: {
    readonly name: string
    readonly code: 'mcp_settings_open_failed' | 'mcp_settings_probe_failed'
    readonly error?: unknown
  }) => void
  readonly onConnectionFailure?: AgentMcpToolsOptions['onConnectionFailure']
  readonly now?: () => number
}

type ProbeStatus = Pick<McpKernelServerStatus, 'lastProbedAt' | 'errorMessage'>
type HostStatus = ReturnType<AgentMcpTools['status']>[number]

interface SettingsServer {
  readonly name: string
  readonly trustDomain: JarvisMcpServerSetting['trustDomain']
  readonly defaultRiskTier: JarvisMcpServerSetting['defaultRiskTier']
  readonly config: AgentMcpServerConfig | undefined
  readonly fingerprint: string
  readonly secrets: readonly string[]
  handle?: AgentMcpTools
  openError?: string
  probe?: ProbeStatus
}

const names = new MCPClientManager()
const authorizationScheme = /^[a-z][a-z0-9+.-]*[ \t]+/iu
const probeError = 'Could not reload MCP server tools'

function settingsServer(setting: JarvisMcpServerSetting, env: McpKernelBridgeOptions['env']): SettingsServer {
  const { name, trustDomain, defaultRiskTier, transport: type } = setting
  const envValue = (key: string) => env && Object.hasOwn(env, key) ? env[key] : undefined
  const filters = {
    ...(setting.includeTools?.length ? { includeTools: [...setting.includeTools].sort() } : {}),
    ...(setting.excludeTools?.length ? { excludeTools: [...setting.excludeTools].sort() } : {}),
  }
  let config: AgentMcpServerConfig | undefined
  let secrets: string[] = []
  if (setting.enabled && type === 'stdio') {
    const forwarded = Object.fromEntries([...new Set(setting.envNames ?? [])].sort().flatMap(key => {
      const value = envValue(key)
      return value === undefined ? [] : [[key, value] as const]
    }))
    config = { type, ...filters,
      ...(setting.command === undefined ? {} : { command: setting.command }),
      ...(setting.args?.length ? { args: [...setting.args] } : {}),
      ...(setting.cwd === undefined ? {} : { cwd: setting.cwd }),
      ...(Object.keys(forwarded).length ? { env: forwarded } : {}),
    }
    secrets = Object.values(forwarded).filter(Boolean)
  } else if (setting.enabled) {
    const header = setting.authHeaderName?.trim() || 'Authorization'
    const authorization = header.toLowerCase() === 'authorization'
    const token = setting.authTokenEnv ? envValue(setting.authTokenEnv)?.trim() : undefined
    const value = token && authorization && !authorizationScheme.test(token) ? `Bearer ${token}` : token
    const baseUrl = setting.baseUrl?.trim()
    config = { type, ...filters,
      ...(baseUrl === undefined ? {} : { baseUrl: URL.canParse(baseUrl) ? new URL(baseUrl).href : baseUrl }),
      ...(value ? { headers: { [header]: value } } : {}),
    }
    if (token) secrets = [token, ...(authorization ? [token.replace(authorizationScheme, '')] : [])].filter(Boolean)
  }
  const normalized = config && { ...config, headers: Object.entries(config.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]) }
  const fingerprint = createHash('sha256').update(JSON.stringify({ trustDomain, defaultRiskTier, config: normalized })).digest('hex')
  return { name, trustDomain, defaultRiskTier, config, fingerprint, secrets }
}

function containsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some(secret => text.includes(secret))
}

function toHostStatus(server: HostStatus, probe?: ProbeStatus): McpKernelServerStatus {
  const toolNames = [...server.tools].sort()
  return { name: server.name, source: 'host', enabled: true, state: server.state, trustDomain: 'owner',
    defaultRiskTier: 'L1_SAFE_WRITE', toolCount: toolNames.length, toolNames, ...probe }
}

function toSettingsStatus(server: SettingsServer): McpKernelServerStatus {
  const live = server.handle?.status().find(status => status.name === server.name)
  const toolNames = (live?.tools ?? []).filter(name => !containsSecret(name, server.secrets)).sort()
  const state = live?.state ?? (server.handle || server.openError ? 'unavailable' : server.config ? 'connecting' : 'disabled')
  return { name: server.name, source: 'settings', enabled: server.config !== undefined, state, trustDomain: server.trustDomain,
    defaultRiskTier: server.defaultRiskTier, toolCount: toolNames.length, toolNames,
    ...(server.openError === undefined ? {} : { errorMessage: server.openError }), ...server.probe }
}

function toAgentContext(kernel: KernelToolContext, available: () => boolean): AgentToolContext {
  const { platform, scope, senderId } = kernel
  const scopeKey = serializeUnifiedScopeKey(scope)
  const signal = kernel.signal ?? new AbortController().signal
  const isCurrent = () => !signal.aborted && available() && kernel.isCurrent()
  const identity = { platform, namespace: scope.trustDomain }
  return {
    binding: {
      source: 'configured', id: scopeKey, revision: 'kernel', agentId: scope.agentId,
      personaId: neutralAgentPersonaId, connectionId: platform,
      target: { account: { ...identity, id: scope.agentId }, id: scope.scopeId,
        kind: scope.scopeKind === 'group' || scope.scopeKind === 'channel' ? scope.scopeKind : 'private' },
    },
    actor: { kind: 'user', user: { ...identity, id: senderId } },
    signal, isCurrent,
    async ensureCurrent() {
      if (!isCurrent()) throw new Error('MCP tool authority revoked')
      await kernel.ensureCurrent()
      if (!isCurrent()) throw new Error('MCP tool authority revoked')
    },
  }
}

async function closeHandles(handles: readonly AgentMcpTools[]): Promise<void> {
  await Promise.allSettled(handles.map(async handle => { await handle.close() }))
}

export function createMcpKernelBridge(options: McpKernelBridgeOptions): McpKernelBridgePort {
  const { hostMcp, env, fetchImpl } = options
  const openMcpTools = options.openMcpTools ?? openAgentMcpTools
  const now = options.now ?? Date.now
  const lifetime = new AbortController()
  const settings = new Map<string, SettingsServer>()
  const hostProbes = new Map<string, ProbeStatus>()
  let pendingSync = Promise.resolve()
  let closing: Promise<void> | undefined

  function reportServerFailure(server: SettingsServer, code: 'mcp_settings_open_failed' | 'mcp_settings_probe_failed', error?: unknown): void {
    if (lifetime.signal.aborted || settings.get(server.name) !== server) return
    try { options.onServerFailure?.({ name: server.name, code, ...(error === undefined ? {} : { error }) }) }
    catch { /* Observers cannot change MCP server state. */ }
  }

  function listServers(): McpKernelServerStatus[] {
    const host = [...(hostMcp?.status() ?? [])].sort((a, b) => a.name.localeCompare(b.name))
    const configured = [...settings.values()].sort((a, b) => a.name.localeCompare(b.name))
    return [...host.map(server => toHostStatus(server, hostProbes.get(server.name))), ...configured.map(toSettingsStatus)]
  }

  return {
    listServers,
    resolveKernelTools(scope: UnifiedScopeKey): KernelToolDefinition[] {
      const tools = new Map<string, KernelToolDefinition>()
      for (const server of listServers()) {
        if (server.state !== 'ready' || scope.trustDomain === 'public' && server.trustDomain !== 'public') continue
        const managed = server.source === 'settings' ? settings.get(server.name) : undefined
        const handle = server.source === 'host' ? hostMcp : managed?.handle
        if (!handle) continue
        const registered = new Map((handle.registry.custom ?? []).map(tool => [tool.name, tool]))
        const prefix = `mcp_${names.sanitizeName(server.name, 'server')}_`
        for (const toolName of server.toolNames) {
          const tool = registered.get(toolName)
          if (!tool) continue
          // The manager already namespaces its aliases with this server prefix.
          const rawName = toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
          const base = `${prefix}${names.sanitizeName(rawName)}`
          let alias = base.slice(0, 64)
          for (let index = 2; tools.has(alias); index++) {
            const suffix = `_${index}`
            alias = `${base.slice(0, 64 - suffix.length)}${suffix}`
          }
          const { defaultRiskTier: riskTier } = server
          const { description, parameters, timeoutMs } = tool
          tools.set(alias, {
            name: alias, description, parameters, riskTier,
            readOnly: riskTier === 'L0_READ', deviceTool: false, ...(timeoutMs === undefined ? {} : { timeoutMs }),
            async execute(input, context) {
              const available = () => (!managed || !lifetime.signal.aborted && settings.get(server.name) === managed) &&
                (context.scope.trustDomain === 'owner' || server.trustDomain === 'public')
              return executeTool(tool, input, toAgentContext(context, available), managed?.secrets ?? [])
            },
          })
        }
      }
      return [...tools.values()]
    },

    async probeServer(name, probeOptions) {
      const { signal } = probeOptions ?? {}
      signal?.throwIfAborted()
      const host = hostMcp?.status().find(server => server.name === name)
      const managed = host ? undefined : settings.get(name)
      const handle = host ? hostMcp : managed?.handle
      if (handle) {
        let failed = false
        let probeFailure: unknown
        try {
          await handle.reload()
          const state = handle.status().find(server => server.name === name)?.state
          failed = state === undefined || state === 'unavailable' || state === 'retrying'
        } catch (error) {
          failed = true
          probeFailure = error
        }
        const probe = { lastProbedAt: now(), ...(failed ? { errorMessage: probeError } : {}) }
        if (host) hostProbes.set(name, probe)
        else if (managed && settings.get(name) === managed) managed.probe = probe
        signal?.throwIfAborted()
        if (managed && failed) reportServerFailure(managed, 'mcp_settings_probe_failed', probeFailure)
      }
      return listServers().find(server => server.name === name) ?? null
    },

    async syncSettingsServers(servers) {
      if (lifetime.signal.aborted) return
      const next = new Map(servers.map(setting => [setting.name, settingsServer(setting, env)]))
      const sync = pendingSync.then(async () => {
        if (lifetime.signal.aborted) return
        const retired: AgentMcpTools[] = []
        for (const [name, server] of settings) {
          if (next.get(name)?.fingerprint === server.fingerprint) continue
          settings.delete(name)
          if (server.handle && server.handle !== hostMcp) retired.push(server.handle)
        }
        for (const [name, server] of next) if (!settings.has(name)) settings.set(name, server)
        await closeHandles(retired)
        if (lifetime.signal.aborted) return
        await Promise.all([...settings.values()].map(async server => {
          if (!server.config || server.handle) return
          delete server.openError
          try {
            server.handle = await openMcpTools({ servers: { [server.name]: server.config },
              secrets: server.secrets, signal: lifetime.signal, ...(fetchImpl === undefined ? {} : { fetchImpl }),
              onConnectionFailure(name, code) {
                // The open rejection reports failures during the initial connection.
                if (!server.handle || lifetime.signal.aborted || settings.get(server.name) !== server) return
                try { options.onConnectionFailure?.(name, code) }
                catch { /* Observers cannot change MCP server state. */ }
              } })
          } catch (error) {
            server.openError = 'Could not open MCP server'
            reportServerFailure(server, 'mcp_settings_open_failed', error)
          }
        }))
      })
      pendingSync = sync.catch(() => {})
      return sync
    },

    close() {
      if (closing) return closing
      lifetime.abort()
      closing = pendingSync.then(async () => {
        const handles = [...settings.values()].flatMap(server => server.handle && server.handle !== hostMcp ? [server.handle] : [])
        settings.clear()
        await closeHandles(handles)
      })
      return closing
    },
  }
}

async function executeTool(
  tool: AgentTool, input: Record<string, unknown>, context: AgentToolContext, secrets: readonly string[],
): ReturnType<KernelToolDefinition['execute']> {
  try {
    await context.ensureCurrent?.()
    if (!context.isCurrent()) throw new Error('MCP tool authority revoked')
  } catch {
    return { status: 'failed', content: 'MCP tool authority revoked' }
  }
  try {
    const { status, content } = await tool.execute(input, context)
    if (!context.isCurrent()) return { status: 'unknown', content: 'MCP tool authority revoked after dispatch' }
    if (containsSecret(content, secrets)) return { status: 'unknown', content: 'MCP tool output contained credentials' }
    return { status, content: content.slice(0, 16_000) }
  } catch {
    return { status: 'unknown', content: 'MCP tool execution outcome is unknown' }
  }
}
