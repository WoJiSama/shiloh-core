import type { AgentToolContext } from '../../../../../packages/plugin-sdk/contracts/agentTool.js'
import type { ChatResponseMessage, ChatTool } from '../../../../../packages/plugin-sdk/contracts/modelGateway.js'
import type { createGroupKnowledgeTool } from '../../memory/infrastructure/groupKnowledgeTool.js'
import type { AgentDiagnostics } from '../../../../../plugins/channel-qq/modules/runtime/infrastructure/agentDiagnostics.js'
import { classifyToolResult, isUnknownToolResult } from '../../tools/domain/toolResultGrounding.js'
import { authorizeAgentToolContext } from '../../../../../packages/core/control-plane/tools/infrastructure/agentToolAuthorization.js'
import { parseAgentToolArguments, validateAgentToolInput } from '../../../../../packages/core/control-plane/tools/infrastructure/agentToolSchema.js'

export const groupTextVideoToolNames = ['searchVideoTool', 'videoShareTool', 'videoDownloadTool'] as const
export const groupTextInteractionToolNames = ['pokeTool', 'likeTool', 'reactionTool', 'recallTool', 'jinyanTool', 'changeCardTool'] as const
export const groupTextQqActionToolNames = ['sendGiftTool', 'grabRedBagTool', 'qqZoneTool'] as const
export const groupTextScopedToolNames = [...groupTextVideoToolNames, 'searchMagnetTool', ...groupTextInteractionToolNames, ...groupTextQqActionToolNames] as const
export const groupTextToolNames = ['groupKnowledgeTool', ...groupTextScopedToolNames] as const
export function isRetiredGroupTextToolName(name: unknown): boolean {
  return name === 'commitmentTool' || name === 'delegateMemoryTool'
}
export const textRegistryToolNames = ['searchInformationTool', 'webParserTool', 'emojiSearchTool', 'bingImageSearchTool', 'sendLocalEmojiTool',
  'bananaTool', 'googleImageEditTool', 'textImageTool', 'aiMindMapTool', 'excelWorkbookTool', 'fileTextTool', 'searchMusicTool', 'voiceTool',
  'githubRepoTool', 'modrinthTool', 'deltaForceTool', 'pixivSearchTool', 'pixivDownloadTool', 'videoAnalysisTool'] as const
export function isTextRegistryToolName(value: unknown): value is string {
  return typeof value === 'string' && (textRegistryToolNames.some(name => name === value) || /^mcp_[A-Za-z0-9_-]{1,60}$/u.test(value))
}
export type GroupTextToolName = string

export interface GroupTextToolContext extends Pick<AgentToolContext, 'binding' | 'actor' | 'request' | 'isCurrent' | 'ensureCurrent'> {
  userText: string
  requestMessageId?: string
  requestAt?: number
  signal?: AbortSignal
  allowsText(text: string): boolean
  allowsToolInput?(text: string): boolean
  claimAction(): Promise<boolean>
}

type GroupTextToolResult = { text: string; attempted: boolean; failure?: 'failed' | 'unknown'; deliveryUnknown?: boolean }

type ModelCall = NonNullable<ChatResponseMessage['tool_calls']>[number] & { type?: unknown }

const unavailable = '本轮没有可用的调用结果。'
const uncertain = '这次工具操作的结果未确认，可能已经生效。请先核实再操作。'

export function createGroupTextTools(options: {
  knowledge?: ReturnType<typeof createGroupKnowledgeTool>
  diagnostics?: Pick<AgentDiagnostics, 'emit' | 'traceId'>
}) {
  const knowledge = options.knowledge
  const parameters = knowledge && { ...knowledge.parameters, type: 'object' as const, additionalProperties: false }
  const definition: ChatTool | undefined = knowledge && {
    type: 'function', function: { name: 'groupKnowledgeTool', description: knowledge.description, parameters: parameters! },
  }
  async function execute(call: ModelCall, allowed: readonly GroupTextToolName[], context: GroupTextToolContext): Promise<GroupTextToolResult | undefined> {
    const name = allowed.find(tool => tool === call.function?.name)
    let immediateDelivery = false
    let guardRejected = false
    const ensureContextCurrent = async () => {
      try {
        if (!context.isCurrent() || context.signal?.aborted) throw new Error('群文字工具来源已失效')
        await context.ensureCurrent?.()
        if (!context.isCurrent() || context.signal?.aborted) throw new Error('群文字工具来源已失效')
      } catch (error) {
        guardRejected = true
        throw error
      }
    }
    const log = (outcome: 'started' | 'succeeded' | 'failed' | 'unknown' | 'cancelled', code: string, error?: unknown) => {
      try { options.diagnostics?.emit({ stage: 'tool', operation: name ?? 'group_text_tool', outcome, code, ...(error === undefined ? {} : { error }) }) }
      catch { /* Optional observers cannot affect tool execution or its receipt. */ }
    }
    const reply = (text: string, attempted = false, failure?: 'failed' | 'unknown'): GroupTextToolResult => {
      if (!context.allowsText(text)) { text = unavailable; failure = attempted ? 'unknown' : 'failed' }
      const state = classifyToolResult(text)
      failure ??= isUnknownToolResult(text) || /^(?:这次工具操作的结果未确认|本次操作未获有效确认|本次通知结果未确认)/u.test(text)
        ? 'unknown' : ['error', 'empty'].includes(state.kind) || text === unavailable || text === '本次通知未发送成功。' ? 'failed' : undefined
      const deliveryUnknown = immediateDelivery && failure === 'unknown'
      log(failure ?? 'succeeded', failure ? 'tool_result_unconfirmed' : 'tool_result_ready')
      return { text, attempted, ...(failure ? { failure } : {}), ...(deliveryUnknown ? { deliveryUnknown: true } : {}) }
    }
    const rejected = (text = unavailable) => reply(text, false, 'failed')
    if (name !== 'groupKnowledgeTool' || !knowledge || !parameters || !context.signal ||
        context.binding.target.kind !== 'group' || (call.type !== undefined && call.type !== 'function')) {
      return rejected('这项工具在当前会话没有开放。')
    }
    const params = parseAgentToolArguments(call.function?.arguments, 4_096)
    if (!validateAgentToolInput({ parameters }, params) || context.allowsToolInput?.(JSON.stringify(params)) === false) {
      log('failed', 'invalid_tool_arguments')
      return rejected()
    }
    if (!authorizeAgentToolContext({ effect: { actor: 'user', metadata: ['request'] } }, params, context)) return rejected()
    const { request, actor } = context
    if (!request || !actor.user) return rejected()
    const validation = knowledge.validateParameters(params)
    if (validation !== true) return rejected(String(validation))
    const action = params.action
    immediateDelivery = name === 'groupKnowledgeTool' && action === 'notify'
    const begin = async (mutating: boolean) => {
      try { await ensureContextCurrent() } catch { return false }
      if (!context.isCurrent()) return false
      if (mutating) {
        if (!await context.claimAction()) return false
        try { await ensureContextCurrent() } catch { return false }
      }
      return context.isCurrent()
    }
      const attempted = action !== 'list'
      if (!await begin(attempted) || !context.isCurrent()) return undefined
      log('started', 'tool_execution_started')
      try {
        const result = await knowledge.executeForRequest(params, {
          binding: context.binding, actor, signal: context.signal, requestMessageId: request.messageId, userText: context.userText,
          isCurrent: context.isCurrent, allowsText: context.allowsText, ensureCurrent: ensureContextCurrent,
        })
        await ensureContextCurrent()
        return reply(result, attempted)
      } catch (error) {
        log(attempted ? 'unknown' : 'failed', 'tool_execution_failed', error)
        if (guardRejected || !context.isCurrent() || context.signal?.aborted) return undefined
        return reply(attempted ? uncertain : unavailable, attempted, attempted ? 'unknown' : 'failed')
      }

  }

  return {
    definitions: (allowed: readonly GroupTextToolName[], privateChat = false) => !privateChat && definition && allowed.includes('groupKnowledgeTool') ? [definition] : [],
    execute,
  }
}
