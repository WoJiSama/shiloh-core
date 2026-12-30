import { createChannelApprovalActions } from './channelApprovalActions.js'

type Options = Parameters<typeof createChannelApprovalActions>[0] & {
  readonly env?: Readonly<Record<string,string|undefined>>
}

export function createStandaloneChannelActions(options: Options) {
  return createChannelApprovalActions(options)
}
