import type { KernelToolCall, ModelStreamChunk } from '../../../plugin-sdk/contracts/agentKernel.js'

type ToolCallDelta = Extract<ModelStreamChunk, { type: 'tool_call_delta' }>

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function tokenCount(value: unknown): number | undefined {
  if (value == null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw malformedCompletion()
  return value
}

function malformedCompletion(): Error {
  return new Error('Malformed OpenAI completion frame')
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value == null) return undefined
  const record = asRecord(value)
  if (!record) throw malformedCompletion()
  return record
}

function optionalString(value: unknown): string | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string') throw malformedCompletion()
  return value
}

export function decodeOpenAiModelChunks(payload: unknown): ModelStreamChunk[] {
  const response = asRecord(payload)
  if (!response) throw malformedCompletion()
  if (response.error != null || response.type === 'error') throw new Error('OpenAI completion reported an upstream error')
  const usage = optionalRecord(response.usage)
  if (response.choices === undefined ? !usage : !Array.isArray(response.choices)) throw malformedCompletion()
  const rawChoices = Array.isArray(response.choices) ? response.choices : []
  const choice = asRecord(rawChoices[0])
  if (rawChoices.length && !choice) throw malformedCompletion()
  const message = optionalRecord(choice?.message)
  const delta = optionalRecord(choice?.delta) ?? message
  const finishReason = optionalString(choice?.finish_reason)
  if (finishReason !== undefined && !['stop', 'tool_calls', 'length', 'content_filter', 'error'].includes(finishReason) ||
      choice?.error != null || delta?.error != null) throw malformedCompletion()
  if (finishReason === 'error') throw new Error('OpenAI completion reported an upstream error')
  if (choice && !delta && !finishReason) throw malformedCompletion()
  const chunks: ModelStreamChunk[] = []

  const content = optionalString(delta?.content)
  if (content) chunks.push({ type: 'text_delta', delta: content })
  const reasoning = optionalString(delta?.reasoning_content) ?? optionalString(delta?.reasoning)
  if (reasoning) chunks.push({ type: 'reasoning_delta', delta: reasoning })

  if (delta?.tool_calls != null && !Array.isArray(delta.tool_calls)) throw malformedCompletion()
  if (Array.isArray(delta?.tool_calls)) {
    for (const [position, rawCall] of delta.tool_calls.entries()) {
      const call = asRecord(rawCall)
      if (!call || call.type != null && call.type !== 'function') throw malformedCompletion()
      const index = call.index ?? position
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw malformedCompletion()
      const definition = optionalRecord(call.function)
      const id = optionalString(call.id)
      const name = optionalString(definition?.name)
      const argumentsDelta = optionalString(definition?.arguments)
      if (!id && !name && !argumentsDelta) throw malformedCompletion()
      chunks.push({
        type: 'tool_call_delta', index,
        ...(id === undefined ? {} : { id }),
        ...(name === undefined ? {} : { name }),
        ...(argumentsDelta === undefined ? {} : { argumentsDelta }),
      })
    }
  }

  if (usage) {
    const inputTokens = tokenCount(usage.prompt_tokens) ?? tokenCount(usage.input_tokens)
    const outputTokens = tokenCount(usage.completion_tokens) ?? tokenCount(usage.output_tokens)
    const details = optionalRecord(usage.prompt_tokens_details) ?? optionalRecord(usage.input_tokens_details)
    const cachedTokens = tokenCount(details?.cached_tokens)
    const totalTokens = tokenCount(usage.total_tokens)
    if ([inputTokens, outputTokens, cachedTokens, totalTokens].some(count => count !== undefined)) chunks.push({
      type: 'usage',
      usage: {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(cachedTokens === undefined ? {} : { cachedTokens }),
        ...(totalTokens === undefined ? {} : { totalTokens }),
      },
    })
  }

  if (finishReason) {
    chunks.push({ type: 'done', finishReason })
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

export function validateOpenAiCompletion(toolDeltas: Iterable<ToolCallDelta>, finishReason: string | null): void {
  const tools = createToolCallAccumulator()
  const indexes = new Set<number>()
  for (const delta of toolDeltas) {
    indexes.add(delta.index)
    tools.push(delta)
  }
  assertCompleteTools(tools, indexes, finishReason)
}

function assertCompleteTools(tools: ReturnType<typeof createToolCallAccumulator>, indexes: Set<number>, finishReason: string | null): KernelToolCall[] {
  const calls = tools.finalize()
  if (calls.length !== indexes.size || finishReason === 'tool_calls' && !indexes.size ||
      new Set(calls.map(call => call.id)).size !== calls.length) {
    throw new Error('Model stream ended with incomplete tool calls')
  }
  return calls
}

export function createSseStreamParser() {
  let partialLine = ''
  let dataLines: string[] = []
  let eventType = ''
  let finished = false
  let ended = false
  let failure: Error | undefined
  const tools = createToolCallAccumulator()
  const toolIndexes = new Set<number>()

  function* consumeRecord(data: string): Generator<ModelStreamChunk> {
    if (data === '[DONE]') {
      if (!finished) throw new Error('Model stream ended before a completion marker')
      ended = true
      return
    }
    const payload = parseJson(data)
    if (payload === undefined) throw malformedCompletion()
    for (const chunk of decodeOpenAiModelChunks(payload)) {
      if (finished && chunk.type !== 'usage') throw malformedCompletion()
      if (chunk.type === 'tool_call_delta') {
        toolIndexes.add(chunk.index)
        tools.push(chunk)
      }
      if (chunk.type === 'done') {
        if (chunk.finishReason === null) throw new Error('Model stream ended before a completion marker')
        for (const call of assertCompleteTools(tools, toolIndexes, chunk.finishReason)) {
          // A provider can omit empty arguments, but an unfinished JSON fragment is a protocol failure.
          if (parseJson(call.argumentsJson) === undefined) throw new Error('Model stream ended with incomplete tool arguments')
        }
        finished = true
      }
      yield chunk
    }
  }

  function* consumeEvent(): Generator<ModelStreamChunk> {
    const lines = dataLines
    const event = eventType
    dataLines = []
    eventType = ''
    if (event === 'error') throw new Error('OpenAI completion reported an upstream error')
    if (ended || !lines.length) return

    const data = lines.join('\n').trim()
    if (!data) return
    if (lines.length === 1 || parseJson(data) !== undefined) return yield* consumeRecord(data)

    // Some providers send standalone data records without blank separators.
    for (const line of lines) {
      if (line.trim()) yield* consumeRecord(line.trim())
      if (ended) break
    }
  }

  function* consumeLine(line: string): Generator<ModelStreamChunk> {
    const text = line.replace(/\r$/u, '')
    if (!text) yield* consumeEvent()
    else if (text === 'data' || text.startsWith('data:')) dataLines.push(text.slice(5).replace(/^ /u, ''))
    else if (text.startsWith('event:')) eventType = text.slice(6).trim()
  }

  function* iterate(textChunk: string): Generator<ModelStreamChunk> {
    if (ended) return
    const lines = textChunk.split('\n')
    lines[0] = partialLine + lines[0]
    partialLine = lines.pop() ?? ''
    for (const line of lines) {
      yield* consumeLine(line)
      if (ended) return
    }
  }

  function* finish(): Generator<ModelStreamChunk> {
    if (!ended && partialLine) yield* consumeLine(partialLine)
    partialLine = ''
    yield* consumeEvent()
    if (!finished) throw new Error('Model stream ended before a completion marker')
    ended = true
  }

  function* guarded(iterator: Generator<ModelStreamChunk>): Generator<ModelStreamChunk> {
    if (failure) throw failure
    try { yield* iterator }
    catch (error) {
      failure = error instanceof Error ? error : malformedCompletion()
      throw failure
    }
  }

  return {
    get ended() { return ended },
    iterate: (textChunk: string) => guarded(iterate(textChunk)),
    finish: () => guarded(finish()),
    push: (textChunk: string) => [...guarded(iterate(textChunk))],
    flush: () => [...guarded(finish())],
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
