import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { McpKernelBridgePort } from '../../../packages/plugin-sdk/contracts/butlerBrain.js'
import { createOwnerMemoryHandlers, type OwnerMemoryManagementPorts } from './ownerMemoryManagement.js'

export interface StandalonePhase8ConsolePorts extends OwnerMemoryManagementPorts {
  readonly mcpBridge?: McpKernelBridgePort
  readonly sanitizeText?: (text: string) => string
}

const serverNamePattern = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/u

export function createStandalonePhase8ConsoleServices(ports: StandalonePhase8ConsolePorts): readonly AgentConsoleService[] {
  const { mcpBridge } = ports
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    ...createOwnerMemoryHandlers(ports),
    async 'jarvis.mcp.read'() {
      return { kind: 'json', value: { available: Boolean(mcpBridge), servers: mcpBridge?.listServers().map(server => ({ ...server })) ?? [] } }
    },

    async 'jarvis.mcp.probe'({ params }, context) {
      if (!mcpBridge) throw new AgentConsoleError('unavailable')
      const { name } = params
      if (name === undefined || !serverNamePattern.test(name)) throw new AgentConsoleError('invalid_request')
      context.ensureCurrent()
      const server = await mcpBridge.probeServer(name, { signal: context.signal })
      if (!server) throw new AgentConsoleError('not_found')
      return { kind: 'json', value: { ok: true, server: { ...server } } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    if (!handle) return []
    const guarded: AgentConsoleService = {
      ...service,
      maxBodyBytes: 16_384,
      async handle(request, context) {
        if (service.method !== 'GET' && Object.keys(request.query).length) throw new AgentConsoleError('invalid_request')
        context.ensureCurrent()
        const result = await handle(request, context)
        context.ensureCurrent()
        return result
      },
    }
    return [guarded]
  })
}
