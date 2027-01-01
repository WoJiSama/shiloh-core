const maximumStreamBytes = 2 * 1024 * 1024
const maximumOutputChars = 131_072
const unavailable = () => new Error('Invalid model stream')

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export async function readModelChatStream(response: Response, options: {
  allowsText: (value: string) => boolean
  heldSuffix: (value: string) => number
  publish: (delta: string) => void
}): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw unavailable()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let event = ''
  let data: string[] = []
  let output = ''
  let sent = 0
  let size = 0
  let finished = false

  function flush(end: boolean) {
    const text = end ? output.trimEnd() : output
    const offset = sent || text.length - text.trimStart().length
    const trailing = end ? 0 : Math.max(options.heldSuffix(text), /[\uD800-\uDBFF]$/u.test(text) ? 1 : 0)
    const cutoff = text.length - trailing
    if (cutoff > offset) {
      options.publish(text.slice(offset, cutoff))
      sent = cutoff
    }
  }

  function append(delta: unknown) {
    if (typeof delta !== 'string' || !delta) return
    output += delta
    if (output.length > maximumOutputChars || !options.allowsText(output)) throw unavailable()
    flush(false)
  }

  function frame() {
    const value = data.join('\n')
    const name = event
    event = ''
    data = []
    if (name === 'error') throw unavailable()
    if (!value) return false
    if (value.trim() === '[DONE]') return true
    const payload = record(JSON.parse(value))
    if (payload.error || payload.type === 'error') throw unavailable()
    const type = payload.type ?? name
    if (type === 'message_stop') return true
    if (type === 'content_block_start') {
      const block = record(payload.content_block)
      if (block.type === 'text') append(block.text)
    } else if (type === 'content_block_delta') {
      const delta = record(payload.delta)
      if (delta.type === 'text_delta') append(delta.text)
    } else if (Array.isArray(payload.choices)) {
      const first = record(payload.choices.find(item => record(item).index === 0) ?? payload.choices[0])
      append(record(first.delta).content)
      if (typeof first.finish_reason === 'string' && first.finish_reason) finished = true
    }
    return false
  }

  function lines(final: boolean) {
    const breaks = /\r\n|\r|\n/gu
    let start = 0
    for (let line = breaks.exec(pending); line; line = breaks.exec(pending)) {
      if (!final && line[0] === '\r' && breaks.lastIndex === pending.length) break
      const value = pending.slice(start, line.index)
      start = breaks.lastIndex
      if (!value) {
        if (frame()) return true
      } else if (value.startsWith('event:')) event = value.slice(6).replace(/^ /u, '')
      else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /u, ''))
    }
    pending = pending.slice(start)
    return false
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        pending += decoder.decode()
        if (lines(true)) finished = true
        break
      }
      size += value.byteLength
      if (size > maximumStreamBytes) throw unavailable()
      pending += decoder.decode(value, { stream: true })
      if (lines(false)) {
        finished = true
        break
      }
    }
    if (!finished || !output.trim()) throw unavailable()
    flush(true)
    return output.trim()
  } finally { await reader.cancel().catch(() => {}) }
}

/** Keep a credential prefix private until a later delta proves it is ordinary text. */
export function modelSecretSuffix(text: string, secrets: Iterable<string>) {
  let held = 0
  for (const secret of secrets) {
    const minimum = Math.max(0, text.length - secret.length + 1)
    let at = text.indexOf(secret[0]!, minimum)
    while (at >= 0 && at < text.length - held) {
      if (secret.startsWith(text.slice(at))) {
        held = text.length - at
        break
      }
      at = text.indexOf(secret[0]!, at + 1)
    }
  }
  return held
}
