import type { PersonProfileExtractor } from '../../../contracts/personProfileExtraction.js'
import { createMemoryModelTransport, hasSecret, modelSecrets, modelTimeout, object, recordModelUsage } from './agentMemoryModelTransport.js'
import { resolveChatCompletionUrl } from '../../models/domain/chatCompletionUrl.js'
import { glmFlashJsonOptions } from '../../models/domain/modelGateway.js'
import { buildPersonProfileExtractPrompt } from '../../simulation/domain/personProfile.js'

export interface AgentPersonExtractorOptions {
  readonly baseUrl: string
  readonly name: string
  readonly apiKey: string
  readonly fetchImpl?: typeof fetch
  readonly secrets?: readonly string[]
  /** May shorten the fixed 40 second deadline, never increase it. */
  readonly timeoutMs?: number
}

const MAX_RESPONSE_BYTES = 512 * 1024
const MAX_RESULT_CHARS = 64_000
const FAILURE = '人物事实抽取失败：请求已取消、授权失效或模型服务不可用。'

export class PersonProfileExtractionError extends Error {
  constructor(readonly code: 'request_invalid' | 'provider_timeout' | 'provider_transport_error' | 'http_error' | 'model_response_invalid',
    readonly httpStatus?: number) {
    super(FAILURE)
  }
}

const { abortable, assertCurrent, ensureCurrent, readResponse } = createMemoryModelTransport(FAILURE, MAX_RESPONSE_BYTES)

export function createAgentPersonExtractor(options: AgentPersonExtractorOptions): PersonProfileExtractor {
  const secrets = modelSecrets(options.apiKey, ...(options.secrets ?? []))
  const timeoutMs = modelTimeout(options.timeoutMs, 40_000)
  return async (messages, isCurrent, context) => {
    let response: Response | undefined
    let signal: AbortSignal | undefined
    let requestStarted = false
    const lifecycle = new AbortController()
    try {
      if (!context) throw new Error(FAILURE)
      signal = AbortSignal.any([context.signal, lifecycle.signal, AbortSignal.timeout(timeoutMs)])
      assertCurrent(context, signal, isCurrent)
      const endpoint = new URL(options.baseUrl)
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
          !options.name.trim() || !options.apiKey.trim()) throw new Error(FAILURE)
      const url = resolveChatCompletionUrl(endpoint.href)
      if (!Array.isArray(messages) || messages.some(message => !message || typeof message.userId !== 'string' ||
          typeof message.name !== 'string' || typeof message.text !== 'string' ||
          [message.userId, message.name, message.text].some(value => hasSecret(value, secrets)))) throw new Error(FAILURE)
      if (!messages.length) return '[]'
      // Construct author/text records explicitly; no host scope or native event is serialized.
      const prompt = buildPersonProfileExtractPrompt(messages.map(({ userId, name, text }) => ({ userId, name, text })))
      if (context.target.kind === 'private') prompt.system += '\n本次资料来自一对一会话，所有候选只保留在本会话，portable 必须为 false。'
      await ensureCurrent(context, signal, isCurrent)
      requestStarted = true
      response = await abortable((options.fetchImpl ?? fetch)(url, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: options.name, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
          stream: false, max_tokens: 2000, ...glmFlashJsonOptions(endpoint, options.name) }),
      }), signal)
      assertCurrent(context, signal, isCurrent)
      if (response.redirected) throw new Error(FAILURE)
      const { data: result } = await readResponse(response, signal)
      recordModelUsage(context, options.name, result.usage)
      await ensureCurrent(context, signal, isCurrent)
      const message = object(object(Array.isArray(result.choices) ? result.choices[0] : undefined).message)
      const content = message.content
      if (!response.ok || result.error || 'tool_calls' in message || 'function_call' in message ||
          typeof content !== 'string' || !content.trim() || hasSecret(content, secrets) || content.length > MAX_RESULT_CHARS ||
          !Array.isArray(JSON.parse(content))) throw new Error(FAILURE)
      await ensureCurrent(context, signal, isCurrent)
      return content
    } catch {
      if (signal?.reason instanceof DOMException && signal.reason.name === 'TimeoutError') throw new PersonProfileExtractionError('provider_timeout')
      if (response && !response.ok) throw new PersonProfileExtractionError('http_error', response.status)
      throw new PersonProfileExtractionError(response ? 'model_response_invalid' : requestStarted ? 'provider_transport_error' : 'request_invalid')
    }
    finally {
      lifecycle.abort()
      void response?.body?.cancel().catch(() => {})
    }
  }
}
