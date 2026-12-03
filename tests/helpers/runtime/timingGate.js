import { createTimingGate } from '../../../dist/backend/modules/conversation/infrastructure/timingGate.js'
import { resolvePersonaName } from '../../../dist/backend/modules/conversation/domain/personaSource.js'
import { computeAddresseeSignal } from '../../../dist/backend/modules/conversation/domain/addresseeSignals.js'
import { buildPersonaTonePrompt } from '../../../dist/backend/modules/conversation/domain/personaTonePolicy.js'
import { getGroupTopicPrompt, getGroupSocialPrompt, detectAttentionHook } from '../../../dist/backend/modules/conversation/application/groupContextState.js'
const runtime = createTimingGate({logger:globalThis.logger,bot:()=>globalThis.Bot || {},resolvePersonaName,computeAddresseeSignal,buildPersonaTonePrompt,getGroupTopicPrompt,getGroupSocialPrompt,detectAttentionHook})
export {formatAttentionHint} from '../../../dist/backend/modules/conversation/infrastructure/timingGate.js'
export const runTimingGate = runtime.runTimingGate
