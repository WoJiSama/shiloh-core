import type { VoiceAudioFrame } from '../../../../../packages/plugin-sdk/contracts/voiceSession.js'

export const DEFAULT_WAKE_WORDS = Object.freeze(['Hespera', '贾维斯', 'jarvis', 'hey jarvis'])

const leadingSeparators = /^[\s\p{P}]+/u
const wakeWordSeparators = /^[\s,，、.。!！?？:：;；"'“”‘’」』】）)]+/u
const sentenceTerminator = /[。！？.!?\r\n；;]/u
const speechBoundaries = /[。！？.!?\r\n；;]+|[，,、 \t]+/gu
const markdownLink = /!?\[([^[\]\r\n]*)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/gu
const unfinishedLink = /!?\[[^[\]\r\n]*(?:\](?:\([^\r\n]*)?)?$/u
const maxFrameBytes = 1024 * 1024

export function detectWakeWord(
  transcript: string,
  wakeWords: readonly string[] = DEFAULT_WAKE_WORDS,
): { matched: true; wakeWord: string; strippedTranscript: string } | { matched: false } {
  const utterance = transcript.replace(leadingSeparators, '')
  let match: { wakeWord: string; length: number } | undefined
  for (const wakeWord of wakeWords) {
    const word = wakeWord.trim()
    if (!word || (match && word.length <= match.length)) continue
    if (utterance.slice(0, word.length).toLowerCase() !== word.toLowerCase()) continue
    const rest = utterance.slice(word.length)
    // Chinese wake words can be followed directly by the command in an ASR transcript.
    if (rest && !leadingSeparators.test(rest) && !/\p{Script=Han}$/u.test(word) && !/^\p{Script=Han}/u.test(rest)) continue
    match = { wakeWord, length: word.length }
  }
  return match
    ? { matched: true, wakeWord: match.wakeWord, strippedTranscript: utterance.slice(match.length).replace(wakeWordSeparators, '').trimEnd() }
    : { matched: false }
}

export function sanitizeTextForSpeech(text: string): string {
  return text
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\r\n]*/gm, '')
    .replace(/^[ \t]*#{1,6}(?:[ \t]+|$)/gm, '')
    .replace(markdownLink, '$1')
    .replace(/\*{2,}|_{2,}|`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function chunkLength(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : fallback
}

export function createSentenceSpeechChunker(options: { minChunkChars?: number; maxChunkChars?: number } = {}): {
  push(delta: string): string[]
  flush(): string[]
} {
  const maxLength = chunkLength(options.maxChunkChars, 140)
  const minLength = Math.min(maxLength, chunkLength(options.minChunkChars, 8))
  let buffer = ''

  return {
    push(delta) {
      buffer = (buffer + delta).replace(markdownLink, '$1')
      const segments: string[] = []
      while (buffer) {
        let limit = Math.min(buffer.length, maxLength)
        if (limit < buffer.length && /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(buffer.slice(limit - 1, limit + 1))) {
          limit += limit === 1 ? 1 : -1
        }
        const prefix = buffer.slice(0, limit)
        const linkStart = prefix.search(unfinishedLink)
        const scanEnd = linkStart < 0 ? limit : Math.min(limit, linkStart)
        let sentenceEnd = 0
        let secondaryEnd = 0
        for (const boundary of buffer.slice(0, scanEnd).matchAll(speechBoundaries)) {
          const end = boundary.index + boundary[0].length
          if (sentenceTerminator.test(boundary[0])) {
            if (sanitizeTextForSpeech(buffer.slice(0, end)).length >= minLength) {
              sentenceEnd = end
              break
            }
          } else if (boundary.index > 0) {
            secondaryEnd = end
          }
        }
        const split = /^\s/u.test(buffer.slice(limit, limit + 1)) ? limit : secondaryEnd || limit
        const end = sentenceEnd || (buffer.length >= maxLength ? split : 0)
        if (!end) break
        const segment = sanitizeTextForSpeech(buffer.slice(0, end))
        if (segment) segments.push(segment)
        buffer = buffer.slice(end).trimStart()
      }
      return segments
    },
    flush() {
      const segment = sanitizeTextForSpeech(buffer)
      buffer = ''
      return segment ? [segment] : []
    },
  }
}

export function validateVoiceAudioFrame(frame: VoiceAudioFrame): VoiceAudioFrame {
  if (frame.format !== 'pcm16_16k' && frame.format !== 'opus' && frame.format !== 'mp3' && frame.format !== 'wav') {
    throw new Error('Unsupported voice audio format')
  }
  if (!Number.isInteger(frame.sampleRateHz) || frame.sampleRateHz < 8_000 || frame.sampleRateHz > 48_000) {
    throw new Error('Voice audio sample rate must be an integer between 8000 and 48000 Hz')
  }
  if (!(frame.bytes instanceof Uint8Array) || frame.bytes.byteLength === 0 || frame.bytes.byteLength > maxFrameBytes) {
    throw new Error('Voice audio frame must contain between 1 byte and 1 MiB')
  }
  if (!Number.isInteger(frame.sequence) || frame.sequence < 0) throw new Error('Invalid voice audio frame sequence')
  if (!Number.isInteger(frame.capturedAt) || frame.capturedAt < 0) throw new Error('Invalid voice audio frame capture time')
  return frame
}

export function estimatePcm16RmsEnergy(bytes: Uint8Array): number {
  const samples = Math.floor(bytes.byteLength / 2)
  if (!samples) return 0
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let squares = 0
  for (let sample = 0; sample < samples; sample++) {
    const amplitude = view.getInt16(sample * 2, true) / 32_768
    squares += amplitude * amplitude
  }
  return Math.sqrt(squares / samples)
}
