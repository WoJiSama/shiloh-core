import {createReplyRendering} from '../../../dist/backend/modules/conversation/application/replyRendering.js'
import {withDeliveryGuard} from '../../../dist/backend/modules/messaging/infrastructure/deliveryScope.js'
import {shouldCancelProactiveReply} from '../../../dist/backend/modules/conversation/domain/proactiveReplyFreshness.js'
import {lastIncomingMsgAt,smartConversationKey} from '../../../dist/backend/modules/conversation/domain/splitState.js'
import {applyOutputPersonaGuards} from './outputGuardPipeline.js'
import {TotalTokens} from '../../../dist/backend/modules/toolSupport/infrastructure/CalculateToken.js'
import * as guard from './forbiddenWordGuard.js'
import {confirmMemoryReply} from '../../../dist/backend/modules/memory/infrastructure/memorySelfCorrection.js'
const api=createReplyRendering({
 logger:{info:message=>globalThis.logger?.info?.(message),warn:message=>globalThis.logger?.warn?.(message),mark:message=>globalThis.logger?.mark?.(message),error:message=>globalThis.logger?.error?.(message)},
 bot:()=>globalThis.Bot||{},at:qq=>globalThis.segment.at(qq),lastIncoming:(groupId,e)=>lastIncomingMsgAt.get(smartConversationKey(groupId,e))||0,
 shouldCancelProactiveReply,applyOutputPersonaGuards,TotalTokens,guard,confirmMemoryReply,withDeliveryGuard,
 stats:()=>globalThis[Symbol.for('shiloh-plugin.message-pipeline.runtime')]?.stats||null
})
export const {sendObservedReply,sendSegmentedMessage,splitMessage,splitLongMessageByPunctuation,convertAtInString,findMember,processToolSpecificMessage}=api
