import { statfs } from 'node:fs/promises'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleContext, AgentConsoleJson, AgentConsoleRequest, AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { agentConversationKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import type { InvocationCatalogEntry } from '../modules/runtime/domain/invocationStats.js'
import type { AgentInvocationStats, InvocationQueryView } from '../modules/runtime/infrastructure/agentInvocationStats.js'
import type { createAgentTraffic } from '../modules/runtime/infrastructure/agentTraffic.js'
import type { createStandaloneAgentConsoleDirectory } from './standaloneAgentConsoleDirectory.js'

const json = (value: unknown) => ({ kind: 'json' as const, value: JSON.parse(JSON.stringify(value)) as AgentConsoleJson })
type Readiness = { ready: boolean; accounts: readonly { connectionId: string; state: string }[] }
type Journal = { degraded: boolean; written: number; failed: number }

export async function readStandaloneAgentHealth(dataDir: string, state: Readiness, journal: Journal, visible?: ReadonlySet<string>) {
  const disk = await statfs(dataDir)
  const availableMiB = Math.floor(disk.bavail * disk.bsize / 1048576)
  const accounts = state.accounts.filter(row => !visible || visible.has(row.connectionId))
  const alerts = [
    ...(!state.ready ? [{ code: 'core_pending' }] : []),
    ...(journal.degraded ? [{ code: 'journal_degraded' }] : []),
    ...(availableMiB < 2048 || disk.blocks > 0 && disk.bavail / disk.blocks < 0.05 ? [{ code: 'disk_low' }] : []),
    ...accounts.filter(row => row.state !== 'ready').map(row => ({
      code: row.state === 'disconnected' ? 'qq_disconnected' : 'account_recovery', connectionId: row.connectionId,
    })),
  ]
  return { status: alerts.length ? 'degraded' : 'ready', alerts, availableMiB, journal, accounts }
}

export function createStandaloneAgentOperations(options: {
  readonly directory: ReturnType<typeof createStandaloneAgentConsoleDirectory>
  readonly traffic: ReturnType<typeof createAgentTraffic>
  readonly invocations?: AgentInvocationStats
  readonly invocationCatalog?: () => readonly InvocationCatalogEntry[]
  readonly readiness: () => Readiness
  readonly journal: () => Journal
  readonly dataDir: string
  readonly apps: Readonly<Record<string, boolean>>
}): AgentConsoleService[] {
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'overview.read'(_request, context) {
      return json({ ...await options.directory.read(context), readiness: options.readiness().ready })
    },
    async 'stats.read'(request, context) { return traffic(request, context) },
    async 'bot-stats.read'(request, context) { return traffic(request, context, true) },
    ...(options.invocations && options.invocationCatalog ? {
      async 'invocations.read'(request: AgentConsoleRequest, context: AgentConsoleContext) {
        const allowedKeys = new Set(['days', 'agentId', 'scopeKey'])
        if (Object.keys(request.query).some(key => !allowedKeys.has(key))) throw new AgentConsoleError('invalid_request')
        const daysRaw = request.query.days ?? '7'
        if (!/^[0-9]{1,2}$/u.test(daysRaw)) throw new AgentConsoleError('invalid_request')
        const days = Number(daysRaw)
        if (!Number.isInteger(days) || days < 1 || days > 30) throw new AgentConsoleError('invalid_request')
        const agentId = request.query.agentId
        const scopeKey = request.query.scopeKey
        if (agentId !== undefined && scopeKey !== undefined) throw new AgentConsoleError('invalid_request')
        if (agentId !== undefined && (!agentId.trim() || agentId.length > 128 || /[\u0000-\u001f\u007f]/u.test(agentId))) {
          throw new AgentConsoleError('invalid_request')
        }
        if (scopeKey !== undefined && (!scopeKey.trim() || scopeKey.length > 256 || /[\u0000-\u001f\u007f]/u.test(scopeKey))) {
          throw new AgentConsoleError('invalid_request')
        }
        let view: InvocationQueryView = { kind: 'global' }
        if (agentId !== undefined || scopeKey !== undefined) {
          const visible = (await options.directory.visibleBindings(context)).map(row => row.binding)
          if (agentId !== undefined) {
            if (!visible.some(binding => binding.agentId === agentId)) throw new AgentConsoleError('not_found')
            view = { kind: 'agent', agentId }
          } else {
            const matched = visible.find(binding => agentConversationKey(binding) === scopeKey)
            if (!matched) throw new AgentConsoleError('not_found')
            view = { kind: 'scope', binding: matched }
          }
        }
        const result = await options.invocations!.query({ view, days, catalog: options.invocationCatalog!() })
        context.ensureCurrent()
        return json({
          ...result,
          scope: view.kind === 'global'
            ? { kind: 'global' }
            : view.kind === 'agent'
              ? { kind: 'agent', agentId: view.agentId }
              : { kind: 'scope', scopeKey: agentConversationKey(view.binding), agentId: view.binding.agentId },
        })
      },
    } : {}),
    async 'sentinel.read'(_request, context) {
      const accounts = await options.directory.accounts(context)
      context.ensureCurrent()
      const visible = new Set(accounts.map(row => row.connectionId))
      const { status, alerts, availableMiB, journal } = await readStandaloneAgentHealth(options.dataDir, options.readiness(), options.journal(), visible)
      context.ensureCurrent()
      return json({ status, alerts, availableMiB, journal })
    },
    async 'apps.read'(_request, context) {
      context.ensureCurrent()
      return json({ apps: Object.entries(options.apps).map(([name, enabled]) => ({ name, enabled })),
        ready: options.readiness().ready })
    },
  }
  async function traffic(request: AgentConsoleRequest, context: AgentConsoleContext, onlyAccount = false) {
    const days = Number(request.query.days ?? '7')
    const account = request.query.qq
    if (!Number.isInteger(days) || days < 1 || days > 30 || Object.keys(request.query).some(key => key !== 'days' && key !== 'qq') ||
        onlyAccount !== (account !== undefined) || account !== undefined && !/^[1-9]\d{4,11}$/u.test(account)) throw new AgentConsoleError('invalid_request')
    const visible = (await options.directory.visibleBindings(context)).map(row => row.binding)
    const bindings = account === undefined ? visible : visible.filter(row => row.target.account.id === account)
    const result = await options.traffic.list(bindings, days)
    context.ensureCurrent()
    return json({ ...result, timezone: 'Asia/Shanghai' })
  }
  return AGENT_CONSOLE_SERVICES.flatMap(service => Object.hasOwn(handlers, service.operation)
    ? [{ ...service, handle: handlers[service.operation]! }] : [])
}
