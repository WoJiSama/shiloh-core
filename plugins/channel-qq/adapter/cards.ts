import type { ChannelCardV1 } from '../../../packages/plugin-sdk/contracts/channelAdapterV1.js'

export function oneBotCardText(card: ChannelCardV1) {
  if (card.actions.length || !card.title.trim() || card.title.length > 120 || card.body.length > 1000) return undefined
  return card.title + '\n' + card.body
}
