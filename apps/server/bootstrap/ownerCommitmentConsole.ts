import {
  AGENT_CONSOLE_SERVICES, AgentConsoleError,
  type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService,
} from '../../../packages/core/contracts/agentConsole.js'
import { protectKernelText, screenKernelTraceIdentifier } from '../../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { createOwnerCommitmentService, OwnerCommitmentRequestError, type OwnerCommitmentServiceOptions } from './ownerCommitments.js'

/** The authenticated host supplies the owner, the authorized partition and the allowed agents. */
export function ownerCommitmentConsole(options: {
  resolve(context: AgentConsoleContext): OwnerCommitmentServiceOptions | Promise<OwnerCommitmentServiceOptions>
  allowsText: (value: string) => boolean
}): AgentConsoleService[] {
  const prefix = 'jarvis.commitments.'
  return AGENT_CONSOLE_SERVICES.filter(item => item.operation.startsWith(prefix)).map(item => ({
    ...item, maxBodyBytes: 1024,
    async handle({ params, query, body }, context) {
      if (Object.keys(query).length || context.binding) throw new AgentConsoleError('invalid_request')
      const action = item.operation.slice(prefix.length)
      const id = params.id ?? ''
      if (action !== 'read' && screenKernelTraceIdentifier(id, options.allowsText) !== id) throw new AgentConsoleError('invalid_request')
      context.ensureCurrent()
      context.signal.throwIfAborted()
      const ports = await options.resolve(context)
      const service = createOwnerCommitmentService({
        ...ports,
        async ensureCurrent() {
          context.signal.throwIfAborted()
          context.ensureCurrent()
          await context.reauthorize?.()
          await ports.ensureCurrent?.()
          context.ensureCurrent()
        },
      })
      try {
        const result = action === 'read' ? await service.list() : await service.mutate(id, action, body, ports.ownerUserId)
        context.ensureCurrent()
        const json = JSON.stringify(result, (key, value: unknown) => {
          if (typeof value !== 'string') return value
          if (key === 'id' && screenKernelTraceIdentifier(value, options.allowsText) !== value) throw new AgentConsoleError('forbidden')
          return protectKernelText(value, options.allowsText)
        })
        if (!options.allowsText(json)) throw new AgentConsoleError('forbidden')
        return { kind: 'json', value: JSON.parse(json) as AgentConsoleJson }
      } catch (error) {
        if (error instanceof OwnerCommitmentRequestError) throw new AgentConsoleError(error.code)
        throw error
      }
    },
  }))
}
