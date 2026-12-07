import type { KernelMessageAttachment, KernelModelMessage, ModelStreamChunk, StreamingModelProvider } from '../../../contracts/agentKernel.js'
import { createSseStreamParser, decodeOpenAiModelChunks } from '../domain/sseStreamParser.js'

const maxErrorBodyBytes = 1024
const maxFileExcerptChars = 16_384
const textFileMime = /^(?:text\/|application\/(?:json|xml|javascript|x-yaml)(?:\s*;|$))/iu
const textFileExtension = /\.(?:txt|md|json|csv|yaml|yml|log|ts|js|py|sh|xml|html|css)$/iu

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

function toUserParts(content: string | null, attachments: readonly KernelMessageAttachment[]): unknown[] {
  const parts: unknown[] = [{ type: 'text', text: content?.trim() ? content : '请查看用户发送的附件。' }]
  for (const attachment of attachments.slice(0, 8)) {
    const { kind, name, mime = '', base64, url } = attachment
    if (kind === 'image') {
      if (base64) {
        const safeMime = /^image\/[a-z0-9.+-]+$/iu.test(mime) ? mime : 'image/png'
        parts.push({ type: 'image_url', image_url: { url: `data:${safeMime};base64,${base64}` } })
      } else if (url && /^(?:https?:\/\/|data:image\/)/u.test(url)) {
        parts.push({ type: 'image_url', image_url: { url } })
      }
    } else if (kind === 'file') {
      const filename = name || 'file'
      const excerpt = base64 && (textFileMime.test(mime) || textFileExtension.test(filename)) ? decodeFileExcerpt(base64) : undefined
      const text = excerpt === undefined ? `[附件文件: ${filename} (${mime || 'binary'})]` : `[附件文件: ${filename}]\n${excerpt}`
      parts.push({ type: 'text', text })
    } else {
      parts.push({ type: 'text', text: `[附件(${kind}): ${name || url || 'media'}]` })
    }
  }
  return parts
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

async function readErrorDetail(body: Response['body']): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let bytesLeft = maxErrorBodyBytes
  let detail = ''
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
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function* readSseChunks(
  body: NonNullable<Response['body']>,
  signal: AbortSignal | undefined,
  assertCurrent: () => void,
): AsyncGenerator<ModelStreamChunk> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const parser = createSseStreamParser()
  const cancel = () => { void reader.cancel().catch(() => {}) }

  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      assertCurrent()
      const { value, done } = await reader.read()
      assertCurrent()
      if (done) break
      yield* parser.push(decoder.decode(value, { stream: true }))
    }
    yield* parser.push(decoder.decode())
    yield* parser.flush()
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
    yield* decodeOpenAiModelChunks(await response.json())
  }
}

export function createOpenAiStreamingProvider(options: {
  endpointUrl: string
  apiKey?: string
  headers?: Readonly<Record<string, string>>
  fetch: typeof fetch
  timeoutMs?: number
}): StreamingModelProvider {
  return {
    async *streamCompletion(request, callOptions) {
      const deadline = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs)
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
      const modelControls = {
        ...(request.disableThinking === true ? { thinking: { type: 'disabled' } } : {}),
        ...(request.responseFormat === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
      }

      async function post(body: string): Promise<Response> {
        assertCurrent()
        await callOptions?.ensureCurrent?.()
        assertCurrent()
        return options.fetch(options.endpointUrl, { method: 'POST', headers, body, signal: signal ?? null })
      }

      let response: Response | undefined
      try {
        response = await post(JSON.stringify({ ...payload, ...modelControls }))
        assertCurrent()
        if (Object.keys(modelControls).length && (response.status === 400 || response.status === 422)) {
          void response.body?.cancel().catch(() => {})
          response = await post(JSON.stringify(payload))
          assertCurrent()
        }
        if (!response.ok) {
          const detail = await readErrorDetail(response.body)
          assertCurrent()
          const status = `${response.status} ${response.statusText}`.trim()
          throw Object.assign(new Error(`OpenAI request failed (HTTP ${status})${detail ? `: ${detail}` : ''}`),
            { httpStatus: response.status })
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
    },
  }
}
