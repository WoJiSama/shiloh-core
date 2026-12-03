import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const pluginRoot = fileURLToPath(new URL('../../', import.meta.url))

export function readSource(file) {
  return readFileSync(new URL('../../' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

export function readPluginSources() {
  return [
    'src/modules/host/infrastructure/chatPlugin.ts',
    'src/modules/platform/infrastructure/admin/adminCommands.ts',
    'src/modules/conversation/application/finalReply.ts',
    'src/modules/conversation/application/memoryReplies.ts',
    'src/modules/conversation/domain/teachingFacts.ts',
    'src/modules/conversation/infrastructure/avatarReference.ts',
    'src/modules/conversation/infrastructure/promptContext.ts',
    'src/modules/conversation/infrastructure/taskStatus.ts',
    'src/modules/tools/infrastructure/chatTurn.ts',
    'src/modules/tools/infrastructure/groupNameCache.ts',
    'src/modules/conversation/domain/messageSegments.ts',
    'src/modules/conversation/domain/textPolicy.ts',
    'src/modules/conversation/application/replyRendering.ts',
    'src/modules/conversation/application/messageFormatting.ts',
    'src/modules/conversation/infrastructure/conversationUtils.ts',
    'src/modules/conversation/domain/privateChat.ts',
    'src/modules/conversation/domain/smartDynamics.ts',
    'src/modules/conversation/domain/splitState.ts',
    'src/modules/conversation/infrastructure/strictConversation.ts',
    'src/modules/conversation/application/smartConversation.ts',
    'src/modules/conversation/infrastructure/timingGate.ts',
    'src/modules/tools/infrastructure/semanticToolIntent.ts',
    'src/modules/tools/infrastructure/toolExecution.ts',
  ].map(readSource).join('\n')
}
