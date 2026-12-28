import type { ChannelAdapterV1 } from '../../../packages/plugin-sdk/contracts/channelAdapterV1.js'
import type { MessageActionPort } from '../../../packages/plugin-sdk/contracts/platformMessage.js'
import { qqId } from '../adapters/qqIdentity.js'
import { decodeOneBotMessage, qqChannelInbound } from './inbound.js'
import { oneBotCardText } from './cards.js'
import { oneBotSupportsChannelActions } from './actions.js'

export function createQqChannelAdapter(accountId: string, delivery: MessageActionPort): ChannelAdapterV1 {
  return {
    version:1,id:'channel-qq',supportsActions:oneBotSupportsChannelActions,
    inbound(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
      const event = decodeOneBotMessage(payload as Record<string,unknown>,accountId)
      return event ? qqChannelInbound(event.message) : null
    },
    async outbound(address,message,signal) {
      const id = qqId(address.conversationId)
      if (!id || id !== address.conversationId || address.accountId !== accountId ||
          !['direct','group'].includes(address.kind) || signal.aborted) return {status:'failed'}
      const text = message.kind === 'card' ? oneBotCardText(message.card) : message.text
      if (!text?.trim() || text.length > 4096) return {status:'failed'}
      const receipt = await delivery.send({version:1,kind:'message.send',parts:[{kind:'text',text}],target:{
        account:{platform:'qq',namespace:'global',id:accountId},kind:address.kind==='direct'?'private':'group',id,
      }},{signal,isCurrent:()=>!signal.aborted})
      return receipt.state === 'sent' ? {status:'sent',messageId:receipt.messageId} : {status:'failed'}
    },
  }
}
