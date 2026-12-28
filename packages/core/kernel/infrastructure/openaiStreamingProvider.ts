import type { KernelMessageAttachment, KernelModelMessage, ModelStreamChunk, StreamingModelProvider, StreamingModelRequestBudget } from '../../../plugin-sdk/contracts/agentKernel.js'
import { inspectWebChatAttachment, WEB_CHAT_MAX_ATTACHMENTS } from '../../../plugin-sdk/contracts/jarvisWebAttachments.js'
import { isEphemeralQqImageUrl } from '../../../plugin-sdk/modules/kernel/domain/attachmentMetadata.js'
import { createSseStreamParser, decodeOpenAiModelChunks, validateOpenAiCompletion } from '../domain/sseStreamParser.js'

const maxErrorBodyBytes = 1024
// One initial call plus one retry each for the supported compatibility adjustments.
const maxAttempts = 4
const defaultTimeoutMs = 120_000
const maxFileExcerptChars = 16_384
const textFileMime = /^(?:text\/|application\/(?:json|xml|javascript|x-yaml)(?:\s*;|$))/iu
const textFileExtension = /\.(?:txt|md|json|csv|yaml|yml|log|ts|js|py|sh|xml|html|css)$/iu
const imageRejection = /Cannot fetch content from the provided URL|图片.*(?:格式|解析|下载|读取|不支持)|"code"\s*:\s*"?1210\b|invalid_image|(?:image|multimodal).*(?:invalid|unsupported|not supported|fetch|download|decod|pars|format|url)|(?:invalid|unsupported|does not support).*(?:image|multimodal)/iu

type UserPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

function rejectsParameter(detail: string, parameter: RegExp): boolean {
  const rejected = (text: string) => parameter.test(text) &&
    /unsupported|not (?:supported|permitted|allowed)|does not support|unrecognized|unexpected|unknown (?:field|argument|parameter)|\binvalid\b|invalid_(?:value|parameter)|extra_forbidden|must be one of|不支持|无效|不允许/iu.test(text)
  try {
    // Inspect the error itself, excluding any echoed request body or other validation failures.
    const body = JSON.parse(detail)
    const errors = body?.error ?? body?.detail ?? body
    return (Array.isArray(errors) ? errors : [errors]).some(error => typeof error === 'string' ? rejected(error)
      : rejected([error?.param, error?.loc, error?.code, error?.type, error?.message, error?.msg].join(' ')))
  } catch {
    return rejected(detail)
  }
}

function decodeFileExcerpt(base64: string): string | undefined {
  try {
    // Four Base64 characters carry up to three bytes per UTF-16 code unit.
    const encoded = base64.replace(/[\t\n\f\r ]/gu, '').slice(0, maxFileExcerptChars * 4)
    const bytes = Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0))
    return new TextDecoder().decode(bytes).slice(0, maxFileExcerptChars).replace(/[\uD800-\uDBFF]$/u, '')
  } catch {
    return undefined
  }
}

function toUserParts(content: string | null, attachments: readonly KernelMessageAttachment[]): string | UserPart[] {
  const parts: UserPart[] = [{ type: 'text', text: content?.trim() ? content : '请查看用户发送的附件。' }]
  for (const attachment of attachments.slice(0, WEB_CHAT_MAX_ATTACHMENTS)) {
    const { kind, name, mime = '', base64, url } = attachment
    if (attachment.webMetadata) {
      const { status } = attachment.webMetadata
      const filename = name || '附件'
      if (status === 'image' && base64) {
        parts.push({ type: 'text', text: `[图片附件：${filename}]` })
        parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } })
      } else {
        const excerpt = status === 'full_text' || status === 'excerpt' ? inspectWebChatAttachment(attachment)?.excerpt : undefined
        const label = status === 'excerpt' ? '（节选）' : excerpt === undefined
          ? status === 'unreadable' ? '（无法读取内容）' : '（仅文件名和类型）' : ''
        parts.push({ type: 'text', text: `[附件：${filename}${label}]${excerpt === undefined ? (mime ? ` (${mime})` : '') : `\n${excerpt}`}` })
      }
      continue
    }
    const safeUrl = url && !isEphemeralQqImageUrl(url) ? url : undefined
    if (kind === 'image') {
      if (base64) {
        const safeMime = /^image\/[a-z0-9.+-]+$/iu.test(mime) ? mime : 'image/png'
        parts.push({ type: 'image_url', image_url: { url: `data:${safeMime};base64,${base64}` } })
      } else if (safeUrl && /^(?:https?:\/\/|data:image\/)/iu.test(safeUrl)) {
        parts.push({ type: 'image_url', image_url: { url: safeUrl } })
      } else {
        const text = name ? `[图片: ${name}]` : '[图片]'
        if (!content?.includes('[图片]') && !content?.includes(text) && !parts.some(part => part.type === 'text' && part.text === text)) {
          parts.push({ type: 'text', text })
        }
      }
    } else if (kind === 'file') {
      const filename = name || 'file'
      const excerpt = base64 && (textFileMime.test(mime) || textFileExtension.test(filename)) ? decodeFileExcerpt(base64) : undefined
      const text = excerpt === undefined ? `[附件文件: ${filename} (${mime || 'binary'})]` : `[附件文件: ${filename}]\n${excerpt}`
      parts.push({ type: 'text', text })
    } else {
      parts.push({ type: 'text', text: `[附件(${kind}): ${name || safeUrl || 'media'}]` })
    }
  }
  return parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts
}

function toWireMessage(message: KernelModelMessage) {
  return {
    role: message.role,
    content: message.role === 'user' && message.attachments?.length ? toUserParts(message.content, message.attachments) : message.content,
    name: message.name,
    tool_call_id: message.toolCallId,
    tool_calls: message.toolCalls?.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.argumentsJson },
    })),
  }
}

async function readErrorDetail(body: Response['body'], signal?: AbortSignal): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  let bytesLeft = maxErrorBodyBytes
  let detail = ''
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (bytesLeft > 0) {
      const { value, done } = await reader.read()
      if (done) break
      detail += decoder.decode(value.subarray(0, bytesLeft), { stream: true })
      bytesLeft -= value.byteLength
    }
    return `${(detail + decoder.decode()).trim()}${bytesLeft <= 0 ? '…' : ''}`
  } catch {
    return ''
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

async function* readSseChunks(
  body: NonNullable<Response['body']>,
  signal: AbortSignal | undefined,
  assertCurrent: () => void,
): AsyncGenerator<ModelStreamChunk> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parser = createSseStreamParser()
  const cancel = () => { void reader.cancel().catch(() => {}) }

  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (!parser.ended) {
      assertCurrent()
      const { value, done } = await reader.read()
      assertCurrent()
      if (done) break
      yield* parser.iterate(decoder.decode(value, { stream: true }))
    }
    yield* parser.iterate(decoder.decode())
    yield* parser.finish()
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

async function* readCompletion(
  response: Response,
  signal: AbortSignal | undefined,
  assertCurrent: () => void,
): AsyncGenerator<ModelStreamChunk> {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType === 'text/event-stream' && response.body) {
    yield* readSseChunks(response.body, signal, assertCurrent)
  } else {
    const chunks = decodeOpenAiModelChunks(await response.json())
    const done = chunks.find(chunk => chunk.type === 'done')
    if (!done) throw new Error('Model response ended before a completion marker')
    validateOpenAiCompletion(chunks.filter(chunk => chunk.type === 'tool_call_delta'), done.finishReason)
    yield* chunks
  }
}

export function createStreamingModelRequestBudget(allowRetry: boolean): StreamingModelRequestBudget {
  const started = performance.now()
  let attempts = 0
  let shortestTimeout = Infinity
  let signal: AbortSignal | undefined
  return {
    get attempts() { return attempts },
    get remaining() {
      return signal?.aborted || performance.now() - started >= shortestTimeout ? 0 : (allowRetry ? maxAttempts : 1) - attempts
    },
    get signal() { return signal },
    limitTime(timeoutMs) {
      if (timeoutMs !== undefined && timeoutMs < shortestTimeout) {
        shortestTimeout = timeoutMs
        const remainingMs = Math.floor(timeoutMs - (performance.now() - started))
        signal = remainingMs > 0 ? AbortSignal.timeout(remainingMs)
          : AbortSignal.abort(new DOMException('Model request timed out', 'TimeoutError'))
      }
      return signal
    },
    startAttempt() {
      signal?.throwIfAborted()
      if (performance.now() - started >= shortestTimeout) throw new DOMException('Model request timed out', 'TimeoutError')
      if (!this.remaining) throw new Error('Model request attempt budget exhausted')
      attempts++
    },
  }
}

export function createOpenAiStreamingProvider(options: {
  endpointUrl: string
  apiKey?: string
  headers?: Readonly<Record<string, string>>
  fetch: typeof fetch
  timeoutMs?: number
}): StreamingModelProvider {
  function forTurn(): StreamingModelProvider {
    let started = false
    return { streamCompletion(request, callOptions) {
      const allowRetry = !started && callOptions?.allowRetry !== false
      started = true
      return streamCompletion(request, { ...callOptions, allowRetry })
    } }
  }

  return { forTurn, streamCompletion }

  async function* streamCompletion(request: Parameters<StreamingModelProvider['streamCompletion']>[0],
    callOptions: Parameters<StreamingModelProvider['streamCompletion']>[1]): AsyncGenerator<ModelStreamChunk> {
    const retriesAllowed = callOptions?.allowRetry !== false && !request.messages.some(message => message.role === 'tool')
    const budget = callOptions?.requestBudget ?? createStreamingModelRequestBudget(retriesAllowed)
    const deadline = budget.limitTime(options.timeoutMs ?? defaultTimeoutMs)
    const signal = callOptions?.signal && deadline
      ? AbortSignal.any([callOptions.signal, deadline])
      : callOptions?.signal ?? deadline
    function assertCurrent(): void {
      if (signal?.aborted) {
        const { reason } = signal
        if (deadline?.aborted && reason === deadline.reason || reason instanceof Error && reason.name === 'AbortError') throw reason
        throw new DOMException(reason instanceof Error ? reason.message : 'Model request cancelled', 'AbortError')
      }
      if (callOptions?.isCurrent?.() === false) throw new DOMException('Model request authority revoked', 'AbortError')
    }

    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (options.apiKey) headers.set('Authorization', `Bearer ${options.apiKey}`)
    for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value)
    const payload = {
      model: request.model,
      messages: request.messages.map(toWireMessage),
      tools: request.tools,
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: request.stream,
      ...(request.stream ? { stream_options: { include_usage: true } } : {}),
    }
    let reasoningEffort = request.disableThinking ? undefined : request.reasoningEffort?.trim()
    let modelControls = {
      ...(request.disableThinking === true ? { thinking: { type: 'disabled' } } : {}),
      ...(request.responseFormat === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
    }
    const hasImages = payload.messages.some(({ content }) => Array.isArray(content) && content.some(part => part.type === 'image_url'))
    let usedImageFallback = false

    async function post(body: string): Promise<Response> {
      assertCurrent()
      await callOptions?.ensureCurrent?.()
      assertCurrent()
      budget.startAttempt()
      return options.fetch(options.endpointUrl, { method: 'POST', headers, body, signal: signal ?? null })
    }

    let response: Response | undefined
    try {
      for (;;) {
        response = await post(JSON.stringify({ ...payload, ...modelControls,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) }))
        assertCurrent()
        if (response.ok) break

        const canRetry = retriesAllowed && budget.remaining > 0
        const rejected = canRetry && !usedImageFallback && (response.status === 400 || response.status === 422)
        const checkEffort = rejected && !!reasoningEffort
        const mayRetryImages = canRetry && !usedImageFallback && hasImages && (response.status === 400 ||
          callOptions?.onAttachmentsUnavailable && (response.status === 415 || response.status === 422))
        const detail = await readErrorDetail(response.body, signal)
        assertCurrent()
        if (checkEffort && rejectsParameter(detail, /reasoning_effort/iu)) {
          reasoningEffort = undefined
          continue
        }
        if (mayRetryImages && imageRejection.test(detail)) {
          usedImageFallback = true
          await callOptions?.onAttachmentsUnavailable?.('images')
          assertCurrent()
          payload.messages = payload.messages.map(message => Array.isArray(message.content) ? {
            ...message,
            content: message.content.map(part => part.type === 'text' ? part.text : '[图片：模型接口无法读取原图]').join('\n'),
          } : message)
          continue
        }
        if (rejected && (
          modelControls.thinking && rejectsParameter(detail, /\bthinking\b/iu) ||
          modelControls.response_format && rejectsParameter(detail, /\bresponse_format\b/iu)
        )) {
          modelControls = {}
          continue
        }
        const status = `${response.status} ${response.statusText}`.trim()
        const retryAfter = response.headers.get('retry-after')
        throw Object.assign(new Error(`OpenAI request failed (HTTP ${status})${detail ? `: ${detail}` : ''}`),
          { httpStatus: response.status, ...(retryAfter !== null || response.status === 429 ? { retryAfter } : {}) })
      }

      for await (const chunk of readCompletion(response, signal, assertCurrent)) {
        assertCurrent()
        await callOptions?.ensureCurrent?.()
        assertCurrent()
        yield chunk
        assertCurrent()
      }
    } catch (error) {
      // Fetch and body readers can reject with their own abort errors.
      assertCurrent()
      throw error
    } finally {
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {})
    }
  }
}
