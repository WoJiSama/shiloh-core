import type { KernelModelMessage } from '../../../plugin-sdk/contracts/agentKernel.js'

export function truncateContextText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text

  const marker = (omitted: number) => `[truncated ${omitted} chars]`
  const headLength = maxChars - marker(text.length).length - 1
  if (headLength < 1) {
    const notice = marker(text.length)
    return notice.length <= maxChars ? notice : '…'.slice(0, maxChars)
  }
  const head = text.slice(0, headLength).replace(/[\uD800-\uDBFF]$/u, '')
  return `${head}\n${marker(text.length - head.length)}`
}

function messageChars(message: KernelModelMessage): number {
  // Function arguments are model text as well. Attachments have separate limits.
  return (message.content?.length ?? 0) +
    (message.toolCalls?.reduce((total, call) => total + call.name.length + call.argumentsJson.length, 0) ?? 0)
}

export function compactKernelModelContext(input: {
  readonly system: KernelModelMessage
  readonly history: readonly KernelModelMessage[]
  readonly turn: readonly KernelModelMessage[]
  readonly maxChars: number
}): KernelModelMessage[] {
  const { system, history, turn, maxChars } = input
  let chars = messageChars(system) + history.reduce((total, message) => total + messageChars(message), 0) +
    turn.reduce((total, message) => total + messageChars(message), 0)
  let historyStart = 0
  while (chars > maxChars && historyStart < history.length) {
    do {
      chars -= messageChars(history[historyStart++]!)
    } while (history[historyStart]?.role === 'assistant')
  }

  const messages = [system, ...history.slice(historyStart), ...turn]
  if (chars <= maxChars) return messages

  let latestToolExchange = messages.length - 1
  while (latestToolExchange >= 0 && !messages[latestToolExchange]?.toolCalls?.length) {
    latestToolExchange--
  }
  for (let index = 0; index < latestToolExchange && chars > maxChars; index++) {
    const message = messages[index]!
    if (message.role !== 'tool' || !message.content) continue
    const content = truncateContextText(message.content, Math.max(1, message.content.length - (chars - maxChars)))
    chars -= message.content.length - content.length
    messages[index] = { ...message, content }
  }
  return messages
}
