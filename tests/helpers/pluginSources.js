import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const pluginRoot = fileURLToPath(new URL('../../', import.meta.url))

export function readSource(file) {
  return readFileSync(new URL('../../' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

export function readPluginSources() {
  return [
    'apps/server/modules/host/infrastructure/chatPlugin.ts',
    'apps/server/modules/platform/infrastructure/admin/adminCommands.ts',
    'apps/server/modules/conversation/application/finalReply.ts',
    'apps/server/modules/conversation/application/memoryReplies.ts',
    'apps/server/modules/conversation/domain/teachingFacts.ts',
    'apps/server/modules/conversation/infrastructure/avatarReference.ts',
    'apps/server/modules/conversation/infrastructure/promptContext.ts',
    'apps/server/modules/conversation/infrastructure/taskStatus.ts',
    'apps/server/modules/tools/infrastructure/chatTurn.ts',
    'apps/server/modules/tools/infrastructure/groupNameCache.ts',
    'plugins/channel-qq/modules/conversation/domain/messageSegments.ts',
    'apps/server/modules/conversation/domain/textPolicy.ts',
    'apps/server/modules/conversation/application/replyRendering.ts',
    'apps/server/modules/conversation/application/messageFormatting.ts',
    'apps/server/modules/conversation/infrastructure/conversationUtils.ts',
    'apps/server/modules/conversation/domain/privateChat.ts',
    'apps/server/modules/conversation/domain/smartDynamics.ts',
    'apps/server/modules/conversation/domain/splitState.ts',
    'apps/server/modules/conversation/infrastructure/strictConversation.ts',
    'apps/server/modules/conversation/application/smartConversation.ts',
    'apps/server/modules/conversation/infrastructure/timingGate.ts',
    'apps/server/modules/tools/infrastructure/semanticToolIntent.ts',
    'apps/server/modules/tools/infrastructure/toolExecution.ts',
  ].map(readSource).join('\n')
}
