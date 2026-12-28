import { createHash } from 'node:crypto'
import type { AgentBindingSnapshot } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentLifeThreadContext } from '../../../packages/plugin-sdk/contracts/agentLifeThread.js'
import type { AgentQzoneLedger } from '../../../packages/plugin-sdk/contracts/agentQzone.js'
import type { PlatformConnectionAdapter } from '../../../packages/plugin-sdk/contracts/platformConnection.js'
import { agentBindingToken } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import { createAgentQzoneRuntime } from '../modules/runtime/infrastructure/agentQzoneRuntime.js'
import { createAgentLifeThreadProvider } from '../modules/simulation/infrastructure/agentLifeThreadProvider.js'
import type { readStandaloneAgentConfig } from './standaloneAgentConfig.js'
import type { StandaloneJarvisRuntimeOptions } from './standaloneJarvisRuntime.js'

export function createStandaloneInnerLifeChannels(input: {
  config: ReturnType<typeof readStandaloneAgentConfig>
  adapters: readonly PlatformConnectionAdapter[]
  agentId: string
  qzoneLedger: AgentQzoneLedger
  executionSignal: AbortSignal
  isCurrent(): boolean
  allowsText(text: string): boolean
  buildOwnerWebContext(signal: AbortSignal): AgentLifeThreadContext
}): Pick<StandaloneJarvisRuntimeOptions, 'lifeSources' | 'lifeQzone' | 'lifeGroup'> {
  const { config, adapters, agentId, qzoneLedger, executionSignal, allowsText } = input
  function channel(snapshot: AgentBindingSnapshot) {
    const { target } = snapshot
    const adapter = adapters.find(a => a.id === snapshot.connectionId && a.account.platform === 'qq' && a.account.id === target.account.id)
    const binding = config.resolvePersona(target)?.binding
    if (!adapter || !binding || binding.source !== 'configured' || binding.agentId !== agentId ||
        binding.connectionId !== adapter.id || agentBindingToken(snapshot) !== agentBindingToken(binding)) return
    const isCurrent = () => !executionSignal.aborted && input.isCurrent() && adapter.isReady() &&
      config.observeConfigCurrent(() => {
        const current = config.resolvePersona(target)?.binding
        return !!current && agentBindingToken(current) === agentBindingToken(binding)
      })
    if (!isCurrent()) return
    function guard(signal: AbortSignal, current: () => boolean) {
      const combined = AbortSignal.any([executionSignal, signal])
      const live = () => !combined.aborted && current() && isCurrent()
      return { signal: combined, isCurrent: live, async ensureCurrent() {
        if (!live()) throw new Error('自主表达授权已失效')
      } }
    }
    return { binding, adapter, isCurrent, guard }
  }

  function hasQzoneGrant(connectionId: string) {
    return config.personalSocial.some(g => g.agentId === agentId && g.connectionId === connectionId && g.publishQzone === true) &&
      config.connections.some(c => c.connection.id === connectionId && c.qqActions?.qzone === true)
  }

  return {
    lifeSources: { anime: { provider: createAgentLifeThreadProvider({ allowsText }), context: input.buildOwnerWebContext } },
    lifeGroup(scope) {
      if (scope.agentId !== agentId || scope.scopeKind !== 'group' || scope.trustDomain !== 'public') return
      const matches = config.loadedBindings.filter(({ target, agentId: role }) => role === agentId && target.kind === 'group' &&
        target.account.platform === 'qq' && [target.id, 'qq:shared:' + target.id, 'qq:account:' + target.account.id + ':' + target.id].includes(scope.scopeId))
      if (matches.length !== 1) return
      const route = channel(matches[0]!)
      if (!route) return
      const { binding, adapter, isCurrent, guard } = route
      const { target, personaId } = binding
      return { accountId: adapter.account.id, groupId: target.id, personaId, isCurrent,
        async send(text, signal, current) {
          if (!allowsText(text)) return { state: 'failed', code: 'forbidden_text' }
          const fence = guard(signal, current)
          await fence.ensureCurrent()
          return adapter.actions.send({ version: 1, kind: 'message.send', target, binding, parts: [{ kind: 'text', text }] }, fence)
        },
      }
    },
    lifeQzone() {
      const grant = config.personalSocial.find(g => g.agentId === agentId && g.publishQzone === true)
      if (!grant || !hasQzoneGrant(grant.connectionId)) return
      const snapshot = config.loadedBindings.find(b => b.agentId === agentId && b.connectionId === grant.connectionId)
      const route = snapshot && channel(snapshot)
      if (!route?.adapter.qzone) return
      const { binding, guard } = route
      const isCurrent = () => route.isCurrent() && hasQzoneGrant(grant.connectionId)
      const publisher = createAgentQzoneRuntime({ provider: route.adapter.qzone, ledger: qzoneLedger,
        personal: { read: false, publish: true } })
      return { isCurrent, async send(text, signal, current, dayKey) {
        const fence = guard(signal, () => current() && isCurrent())
        const result = await publisher.execute({
          binding, actor: { kind: 'autonomous' }, identity: 'personal:publish:' + createHash('sha256').update('inner-life:' + dayKey).digest('hex'),
          operation: { kind: 'publish', text }, ...fence,
          authorize: async () => fence.isCurrent(),
          allowsText: async value => allowsText(value),
        })
        return result.state === 'confirmed'
      } }
    },
  }
}
