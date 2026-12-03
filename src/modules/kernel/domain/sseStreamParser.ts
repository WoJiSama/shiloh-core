import type { KernelToolCall, ModelStreamChunk } from '../../../contracts/agentKernel.js'

type ToolCallDelta = Extract<ModelStreamChunk, { type: 'tool_call_delta' }>

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function decodeOpenAiModelChunks(payload: unknown): ModelStreamChunk[] {
  const response = asRecord(payload)
  const choice = Array.isArray(response?.choices) ? asRecord(response.choices[0]) : undefined
  const message = asRecord(choice?.message)
  const delta = asRecord(choice?.delta) ?? message
  const chunks: ModelStreamChunk[] = []

  if (typeof delta?.content === 'string') chunks.push({ type: 'text_delta', delta: delta.content })
  const reasoning = delta?.reasoning_content ?? delta?.reasoning
  if (typeof reasoning === 'string') chunks.push({ type: 'reasoning_delta', delta: reasoning })

  if (Array.isArray(delta?.tool_calls)) {
    for (const [position, rawCall] of delta.tool_calls.entries()) {
      const call = asRecord(rawCall)
      if (!call) continue
      const index = call.index ?? position
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) continue
      const definition = asRecord(call.function)
      chunks.push({
        type: 'tool_call_delta',
        index,
        ...(typeof call.id === 'string' ? { id: call.id } : {}),
        ...(typeof definition?.name === 'string' ? { name: definition.name } : {}),
        ...(typeof definition?.arguments === 'string' ? { argumentsDelta: definition.arguments } : {}),
      })
    }
  }

  const usage = asRecord(response?.usage)
  if (usage) {
    const inputTokens = tokenCount(usage.prompt_tokens) ?? tokenCount(usage.input_tokens)
    const outputTokens = tokenCount(usage.completion_tokens) ?? tokenCount(usage.output_tokens)
    const details = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.input_tokens_details)
    const cachedTokens = tokenCount(details?.cached_tokens)
    const totalTokens = tokenCount(usage.total_tokens)
    chunks.push({
      type: 'usage',
      usage: {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(cachedTokens === undefined ? {} : { cachedTokens }),
        ...(totalTokens === undefined ? {} : { totalTokens }),
      },
    })
  }

  if (typeof choice?.finish_reason === 'string') {
    chunks.push({ type: 'done', finishReason: choice.finish_reason })
  } else if (message) {
    chunks.push({ type: 'done', finishReason: null })
  }
  return chunks
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown
  } catch {
    return undefined
  }
}

export function createSseStreamParser(): { push(textChunk: string): ModelStreamChunk[]; flush(): ModelStreamChunk[] } {
  let partialLine = ''
  let dataLines: string[] = []
  let emittedDone = false
  let ended = false

  function emit(chunk: ModelStreamChunk, chunks: ModelStreamChunk[]): void {
    if (chunk.type === 'done') {
      if (emittedDone) return
      emittedDone = true
    }
    chunks.push(chunk)
  }

  function consumeEvent(chunks: ModelStreamChunk[]): void {
    const lines = dataLines
    dataLines = []
    if (ended || !lines.length) return

    const data = lines.join('\n').trim()
    const payload = parseJson(data)
    if (payload !== undefined) {
      for (const chunk of decodeOpenAiModelChunks(payload)) emit(chunk, chunks)
      return
    }

    // Some providers send standalone data records without blank separators.
    for (const line of lines) {
      if (line.trim() === '[DONE]') {
        emit({ type: 'done', finishReason: null }, chunks)
        ended = true
        break
      }
      for (const chunk of decodeOpenAiModelChunks(parseJson(line))) emit(chunk, chunks)
    }
  }

  function consumeLine(line: string, chunks: ModelStreamChunk[]): void {
    const text = line.replace(/\r$/u, '')
    if (!text) consumeEvent(chunks)
    else if (text === 'data' || text.startsWith('data:')) dataLines.push(text.slice(5).replace(/^ /u, ''))
  }

  return {
    push(textChunk) {
      const chunks: ModelStreamChunk[] = []
      const lines = textChunk.split('\n')
      lines[0] = partialLine + lines[0]
      partialLine = lines.pop() ?? ''
      for (const line of lines) {
        consumeLine(line, chunks)
        if (ended) break
      }
      return chunks
    },
    flush() {
      const chunks: ModelStreamChunk[] = []
      if (!ended && partialLine) consumeLine(partialLine, chunks)
      partialLine = ''
      consumeEvent(chunks)
      return chunks
    },
  }
}

export function createToolCallAccumulator(): {
  push(delta: ToolCallDelta): void
  finalize(): KernelToolCall[]
} {
  const calls = new Map<number, KernelToolCall>()
  return {
    push(delta) {
      const existing = calls.get(delta.index)
      calls.set(delta.index, {
        id: (existing?.id ?? '') + (delta.id ?? ''),
        name: (existing?.name ?? '') + (delta.name ?? ''),
        argumentsJson: (existing?.argumentsJson ?? '') + (delta.argumentsDelta ?? ''),
      })
    },
    finalize() {
      return [...calls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, call]) => ({
          id: call.id.trim(),
          name: call.name.trim(),
          argumentsJson: call.argumentsJson.trim() || '{}',
        }))
        .filter(call => call.id && call.name)
    },
  }
}
