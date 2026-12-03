import type { KernelModelMessage, ModelStreamChunk, StreamingModelProvider } from '../../../contracts/agentKernel.js'
import { createSseStreamParser, decodeOpenAiModelChunks } from '../domain/sseStreamParser.js'

const maxErrorBodyBytes = 1024

function toWireMessage(message: KernelModelMessage) {
  return {
    role: message.role,
    content: message.content,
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
        signal?.throwIfAborted()
        if (callOptions?.isCurrent?.() === false) throw new DOMException('Model request authority revoked', 'AbortError')
      }

      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (options.apiKey) headers.set('Authorization', `Bearer ${options.apiKey}`)
      for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value)
      const body = JSON.stringify({
        model: request.model,
        messages: request.messages.map(toWireMessage),
        tools: request.tools,
        temperature: request.temperature,
        max_tokens: request.maxTokens,
        stream: request.stream,
        ...(request.stream ? { stream_options: { include_usage: true } } : {}),
      })

      assertCurrent()
      await callOptions?.ensureCurrent?.()
      assertCurrent()
      const response = await options.fetch(options.endpointUrl, { method: 'POST', headers, body, signal: signal ?? null })
      try {
        assertCurrent()
        if (!response.ok) {
          const detail = await readErrorDetail(response.body)
          assertCurrent()
          const status = `${response.status} ${response.statusText}`.trim()
          throw new Error(`OpenAI request failed (HTTP ${status})${detail ? `: ${detail}` : ''}`)
        }

        for await (const chunk of readCompletion(response, signal, assertCurrent)) {
          assertCurrent()
          await callOptions?.ensureCurrent?.()
          assertCurrent()
          yield chunk
          assertCurrent()
        }
      } finally {
        if (response.body && !response.body.locked) void response.body.cancel().catch(() => {})
      }
    },
  }
}
