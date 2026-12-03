import { formatSimulationDelivery } from '../../dist/backend/modules/simulation/domain/messageDelivery.js'
import { createQqMessageActionPort } from '../../dist/backend/adapters/qqMessageDelivery.js'
import { encodeQqLegacyParts } from '../../dist/backend/adapters/qqMessage.js'

export function hostSimulationSender({ settings = () => ({}), bot }) {
  return async (groupId, segments, selfId, options) => {
    if (settings().simulation?.enabled === false) return { ok: false, error: 'Simulation is disabled' }
    const { parts, resolveExtension } = encodeQqLegacyParts(segments)
    const port = createQqMessageActionPort({
      getBotRoot: () => {
        const account = bot(selfId)
        return account && { uin: selfId, ...account }
      },
      resolveExtension,
    })
    const target = { account: { platform: 'qq', namespace: 'global', id: String(selfId) }, kind: 'group', id: String(groupId) }
    const request = { version: 1, kind: 'message.send', target, parts }
    if (options?.binding) request.binding = options.binding
    return formatSimulationDelivery(await port.send(request, options))
  }
}

export function hostSimulationActions(getBotRoot) {
  return createQqMessageActionPort({ getBotRoot })
}
