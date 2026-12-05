import type { StreamingModelProvider } from '../../../contracts/agentKernel.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'

export async function generateButlerText(input: {
  readonly provider?: StreamingModelProvider | undefined
  readonly resolveModel?: (() => string) | undefined
  readonly prompt: string
  readonly data: unknown
  readonly signal: AbortSignal
}): Promise<string | null> {
  const { provider, resolveModel, signal: parentSignal } = input
  const model = resolveModel ? resolveModel().trim() : 'gpt-4o-mini'
  if (!provider || !model) return null
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(30_000)])
  signal.throwIfAborted()
  let text = ''
  for await (const chunk of provider.streamCompletion({
    model, messages: [{ role: 'system', content: input.prompt }, { role: 'user', content: JSON.stringify(input.data) }],
    stream: false, temperature: 0.1, maxTokens: 500,
  }, { signal })) {
    signal.throwIfAborted()
    if (chunk.type !== 'text_delta') continue
    text += chunk.delta
    if (text.length > 4000) throw new TypeError('Butler model output is too long')
  }
  signal.throwIfAborted()
  return text.trim()
}

export function cleanButlerText(text: string, limit: number, allowsText?: (text: string) => boolean): string {
  if (allowsText?.(text) === false) return ''
  const cleaned = sanitizeFinalReplyText(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
    .slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trim()
  return allowsText?.(cleaned) === false ? '' : cleaned
}
