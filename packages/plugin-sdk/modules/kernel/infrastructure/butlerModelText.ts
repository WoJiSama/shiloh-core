import type { StreamingModelProvider } from '../../../contracts/agentKernel.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'

function stripThinking(output: string): string {
  return output.replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/giu, '').trim()
}

export function parseButlerJson(output: string): unknown {
  const text = stripThinking(output)
  const fenced = /^(`{3,}|~{3,})(?:json)?\s*([\s\S]*?)\s*\1$/iu.exec(text)
  return JSON.parse(fenced?.[2] ?? text)
}

export async function generateButlerText(input: {
  readonly provider?: StreamingModelProvider | undefined
  readonly resolveModel?: (() => string) | undefined
  readonly prompt: string
  readonly data: unknown
  readonly signal: AbortSignal
  readonly ensureCurrent?: () => void
  readonly maxTokens?: number
  readonly disableThinking?: boolean
  readonly jsonMode?: boolean
}): Promise<string | null> {
  const { provider, resolveModel, signal: parentSignal, ensureCurrent, maxTokens = 900, disableThinking = true, jsonMode = false } = input
  const model = resolveModel ? resolveModel().trim() : 'gpt-4o-mini'
  if (!provider || !model) return null
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(30_000)])
  signal.throwIfAborted()
  let text = ''
  for await (const chunk of provider.streamCompletion({
    model, messages: [{ role: 'system', content: input.prompt }, { role: 'user', content: JSON.stringify(input.data) }],
    stream: false, temperature: 0.1, maxTokens, disableThinking,
    ...(jsonMode ? { responseFormat: 'json_object' } : {}),
  }, { signal, ...(ensureCurrent ? { async ensureCurrent() { ensureCurrent() } } : {}) })) {
    signal.throwIfAborted()
    if (chunk.type !== 'text_delta') continue
    text += chunk.delta
    if (text.length > 32_000) throw new TypeError('Butler model output is too long')
  }
  signal.throwIfAborted()
  const answer = stripThinking(text)
  if (answer.length > 4000) throw new TypeError('Butler model output is too long')
  return answer
}

export function cleanButlerText(text: string, limit: number, allowsText?: (text: string) => boolean): string {
  if (allowsText?.(text) === false) return ''
  const cleaned = sanitizeFinalReplyText(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
    .slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trim()
  return allowsText?.(cleaned) === false ? '' : cleaned
}
