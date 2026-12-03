import { importBilibiliHost } from './bilibiliQualitySource.mjs'
const { createModelExecutor } = await importBilibiliHost('modules/models/application/modelExecution.js')
import { removeToolPromptsFromMessages } from '../../dist/backend/modules/foundation/domain/textUtils.js'
import { resolveChatCompletionUrl } from '../../dist/backend/modules/models/domain/chatCompletionUrl.js'
import { resolveAgentBackend, shouldAcceptPlannerTextResponse, summarizeToolResultForAgent } from '../../dist/backend/modules/conversation/domain/agentIntelligence.js'
export function modelExecutor(fetcher = fetch, logger = { info() {}, warn() {}, error() {} }) {
  return createModelExecutor({ fetch: fetcher, logger, removeToolPromptsFromMessages,
    resolveChatCompletionUrl, resolveAgentBackend,
    shouldAcceptPlannerTextResponse, summarizeToolResultForAgent })
}
