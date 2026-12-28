/**
 * Hidden mood tag parser, streaming incremental filter, and gentle 4-axis mood nudger.
 *
 * Pure domain module: zero host/platform/node dependencies.
 * Matches `[[mood:<tag>]]` outside Markdown fenced code blocks and inline code spans,
 * leaving normal bracket text (e.g. `[引用]`, `[[wiki]]`, `[[not-a-mood]]`) untouched.
 */

export const EXTENDED_MOOD_TAGS = [
  'idle',
  'happy',
  'amused',
  'curious',
  'cozy',
  'sleepy',
  'focused',
  'thinking',
  'alert',
] as const

export type ExtendedMoodTag = (typeof EXTENDED_MOOD_TAGS)[number]

const EXTENDED_MOOD_TAG_SET: ReadonlySet<string> = new Set<string>(EXTENDED_MOOD_TAGS)

export function isExtendedMoodTag(value: string): value is ExtendedMoodTag {
  return EXTENDED_MOOD_TAG_SET.has(value.trim().toLowerCase())
}

/** Strict hidden mood marker pattern (also captures unknown mood words so pseudo-tags never leak). */
const MOOD_TAG_SOURCE = '\\[\\[\\s*mood\\s*:\\s*([a-zA-Z_-]{1,24})\\s*\\]\\]'
const MOOD_TAG_AT_START = new RegExp(`^${MOOD_TAG_SOURCE}`, 'i')
const MOOD_TAG_FULL = new RegExp(`^${MOOD_TAG_SOURCE}$`, 'i')

/** Prefix matcher for incremental streaming holdback (aligned strictly to MOOD_TAG_SOURCE). */
const MOOD_TAG_PREFIX_REGEXES: readonly RegExp[] = [
  /^\[$/,
  /^\[\[$/,
  /^\[\[\s*$/,
  /^\[\[\s*m$/i,
  /^\[\[\s*mo$/i,
  /^\[\[\s*moo$/i,
  /^\[\[\s*mood$/i,
  /^\[\[\s*mood\s*$/i,
  /^\[\[\s*mood\s*:\s*$/i,
  /^\[\[\s*mood\s*:\s*[a-zA-Z_-]{1,24}$/i,
  /^\[\[\s*mood\s*:\s*[a-zA-Z_-]{1,24}\s*$/i,
  /^\[\[\s*mood\s*:\s*[a-zA-Z_-]{1,24}\s*\]$/i,
]

const MAX_TAG_HOLDBACK = 40
const PUNCTUATION_AFTER_TAG = /^[,.!?;:，。！？；：、]/

export interface MoodAxesDelta {
  readonly joy?: number
  readonly anger?: number
  readonly sorrow?: number
  readonly fear?: number
}

const MOOD_TAG_AXES_DELTAS: Readonly<Record<ExtendedMoodTag, MoodAxesDelta>> = {
  idle: {},
  happy: { joy: 0.25 },
  amused: { joy: 0.22 },
  curious: { joy: 0.1 },
  cozy: { joy: 0.12 },
  sleepy: {},
  focused: {},
  thinking: {},
  alert: { fear: 0.15 },
}

export function mapMoodTagToAxesDelta(tag: ExtendedMoodTag): Partial<{ joy: number; anger: number; sorrow: number; fear: number }> {
  return { ...MOOD_TAG_AXES_DELTAS[tag] }
}

/** 1-line prompt instruction for casual replies. */
export const MOOD_TAG_PROMPT_HINT =
  '闲聊回复末尾可按需附一个隐藏情绪标记 [[mood:amused|happy|curious|cozy|sleepy|focused|idle]]（不要写在代码块或正式报告里），系统会自动隐藏并用于驱动桌宠表情。'

export interface MoodTagExtractionResult {
  readonly cleanText: string
  readonly mood?: ExtendedMoodTag
  readonly strippedCount: number
}

export interface StreamingMoodTagFilter {
  push(delta: string): string
  flush(): { readonly text: string; readonly mood?: ExtendedMoodTag }
}

interface RemovedSpan {
  readonly start: number
  readonly end: number
}

function isClosingFencePrefix(
  line: string,
  fenceChar: '`' | '~',
  fenceLength: number,
): boolean {
  let i = 0
  let spaces = 0
  while (i < line.length && line[i] === ' ' && spaces < 3) {
    spaces += 1
    i += 1
  }
  if (i === line.length) return true
  let count = 0
  while (i + count < line.length && line[i + count] === fenceChar) {
    count += 1
  }
  if (count === 0) return false
  i += count
  if (i === line.length) return true
  if (count < fenceLength) return false
  while (i < line.length && (line[i] === ' ' || line[i] === '\t' || line[i] === '\r')) {
    i += 1
  }
  return i === line.length
}

function isCompleteClosingFenceLine(
  line: string,
  fenceChar: '`' | '~',
  fenceLength: number,
): boolean {
  let i = 0
  let spaces = 0
  while (i < line.length && line[i] === ' ' && spaces < 3) {
    spaces += 1
    i += 1
  }
  let count = 0
  while (i + count < line.length && line[i + count] === fenceChar) {
    count += 1
  }
  if (count < fenceLength) return false
  i += count
  while (i < line.length && (line[i] === ' ' || line[i] === '\t' || line[i] === '\r')) {
    i += 1
  }
  return i === line.length
}

interface FenceInfo {
  readonly char: '`' | '~'
  readonly length: number
  readonly lineEnd: number
}

function isPotentialMoodTagPrefix(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > MAX_TAG_HOLDBACK) return false
  for (const regex of MOOD_TAG_PREFIX_REGEXES) {
    if (regex.test(candidate)) return true
  }
  return false
}

function matchOpeningFence(text: string, lineStart: number): FenceInfo | null {
  let i = lineStart
  let spaces = 0
  while (i < text.length && text[i] === ' ' && spaces < 3) {
    spaces += 1
    i += 1
  }
  const ch = text[i]
  if (ch !== '`' && ch !== '~') return null

  let length = 0
  while (i + length < text.length && text[i + length] === ch) {
    length += 1
  }
  if (length < 3) return null

  let lineEnd = text.indexOf('\n', i + length)
  if (lineEnd === -1) lineEnd = text.length

  // Per CommonMark, a backtick code fence info string cannot contain backticks.
  if (ch === '`') {
    const info = text.slice(i + length, lineEnd)
    if (info.includes('`')) return null
  }

  return { char: ch, length, lineEnd }
}

function matchClosingFenceLineEnd(text: string, lineStart: number, fenceChar: '`' | '~', fenceLength: number): number | null {
  let i = lineStart
  let spaces = 0
  while (i < text.length && text[i] === ' ' && spaces < 3) {
    spaces += 1
    i += 1
  }
  let count = 0
  while (i + count < text.length && text[i + count] === fenceChar) {
    count += 1
  }
  if (count < fenceLength) return null

  let j = i + count
  while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) {
    j += 1
  }
  if (j < text.length && text[j] !== '\n') return null
  return j < text.length ? j + 1 : j
}

function findClosingBacktickRun(text: string, from: number, tickCount: number): number {
  let i = from
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1
      continue
    }
    let run = 0
    while (i + run < text.length && text[i + run] === '`') {
      run += 1
    }
    if (run === tickCount) return i + run
    i += run
  }
  return -1
}

function mergeAdjacentTagSpans(text: string, spans: readonly RemovedSpan[]): RemovedSpan[] {
  if (spans.length <= 1) return [...spans]
  const merged: RemovedSpan[] = []
  for (const span of spans) {
    const prev = merged[merged.length - 1]
    if (prev && /^[ \t]*$/.test(text.slice(prev.end, span.start))) {
      merged[merged.length - 1] = { start: prev.start, end: span.end }
    } else {
      merged.push(span)
    }
  }
  return merged
}

function stripSpansCleanly(text: string, rawSpans: readonly RemovedSpan[]): string {
  const spans = mergeAdjacentTagSpans(text, rawSpans)
  if (spans.length === 0) return text

  let output = ''
  let cursor = 0
  const lastSpan = spans[spans.length - 1]

  for (const span of spans) {
    output += text.slice(cursor, span.start)

    const prevLineBreak = Math.max(output.lastIndexOf('\n'), output.lastIndexOf('\r'))
    const beforeOnLine = output.slice(prevLineBreak + 1)
    const beforeIsOnlySpaces = /^[ \t]*$/.test(beforeOnLine)
    const hasTrailingSpacesBefore = /[ \t]+$/.test(output)

    let nextCursor = span.end
    const afterChar = text[nextCursor]
    const afterIsNewline = afterChar === '\n' || afterChar === '\r'
    const afterIsEof = nextCursor >= text.length

    if (beforeIsOnlySpaces && (afterIsNewline || afterIsEof)) {
      // Tag occupied its own line: remove leading horizontal spaces and one trailing newline.
      output = output.slice(0, prevLineBreak + 1)
      if (text[nextCursor] === '\r' && text[nextCursor + 1] === '\n') {
        nextCursor += 2
      } else if (text[nextCursor] === '\n' || text[nextCursor] === '\r') {
        nextCursor += 1
      }
    } else if (afterIsNewline || afterIsEof) {
      // Tag at the end of a line: drop horizontal spaces directly before it.
      output = output.replace(/[ \t]+$/, '')
    } else {
      // Mid-line tag: preserve natural single spacing without doubling spaces or stranding before punctuation.
      const rest = text.slice(nextCursor)
      const afterSpacesMatch = /^[ \t]+/.exec(rest)
      const afterSpacesLen = afterSpacesMatch ? afterSpacesMatch[0].length : 0
      const afterNonSpace = rest.slice(afterSpacesLen)

      if (beforeIsOnlySpaces && afterSpacesLen > 0) {
        nextCursor += afterSpacesLen
      } else if (hasTrailingSpacesBefore && afterSpacesLen > 0) {
        output = output.replace(/[ \t]+$/, '')
      } else if (hasTrailingSpacesBefore && PUNCTUATION_AFTER_TAG.test(afterNonSpace)) {
        output = output.replace(/[ \t]+$/, '')
      }
    }

    cursor = nextCursor
  }

  output += text.slice(cursor)

  // If the final stripped tag was effectively trailing (nothing non-whitespace remained after it),
  // trim dangling trailing spaces/newlines left behind by that trailing tag.
  if (lastSpan && /^[ \t\r\n]*$/.test(text.slice(lastSpan.end))) {
    output = output.replace(/[ \t\r\n]+$/, '')
  }

  return output
}

export function extractMoodTags(text: string): MoodTagExtractionResult {
  if (!text || !text.includes('[')) {
    return { cleanText: text, strippedCount: 0 }
  }

  const removedSpans: RemovedSpan[] = []
  let lastMood: ExtendedMoodTag | undefined
  let strippedCount = 0

  let i = 0
  let atLineStart = true
  let activeFence: { char: '`' | '~'; length: number } | null = null

  while (i < text.length) {
    if (activeFence) {
      if (atLineStart) {
        const closedAt = matchClosingFenceLineEnd(text, i, activeFence.char, activeFence.length)
        if (closedAt !== null) {
          activeFence = null
          i = closedAt
          atLineStart = true
          continue
        }
      }
      const nextNewline = text.indexOf('\n', i)
      if (nextNewline === -1) break
      i = nextNewline + 1
      atLineStart = true
      continue
    }

    if (atLineStart) {
      const fence = matchOpeningFence(text, i)
      if (fence) {
        activeFence = { char: fence.char, length: fence.length }
        i = fence.lineEnd < text.length ? fence.lineEnd + 1 : fence.lineEnd
        atLineStart = true
        continue
      }
    }

    const ch = text[i]
    if (ch === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') {
        run += 1
      }
      const closeEnd = findClosingBacktickRun(text, i + run, run)
      if (closeEnd !== -1) {
        const segment = text.slice(i, closeEnd)
        atLineStart = segment.endsWith('\n')
        i = closeEnd
        continue
      }
      // Unmatched backtick run: treat as literal text.
      i += run
      atLineStart = false
      continue
    }

    if (ch === '[') {
      const match = MOOD_TAG_AT_START.exec(text.slice(i))
      if (match) {
        const fullMatch = match[0]
        const rawTag = match[1] ?? ''
        removedSpans.push({ start: i, end: i + fullMatch.length })
        strippedCount += 1
        const normalized = rawTag.toLowerCase()
        if (isExtendedMoodTag(normalized)) {
          lastMood = normalized
        }
        i += fullMatch.length
        atLineStart = false
        continue
      }
    }

    atLineStart = ch === '\n'
    i += 1
  }

  const cleanText = strippedCount > 0 ? stripSpansCleanly(text, removedSpans) : text
  if (lastMood !== undefined) {
    return { cleanText, mood: lastMood, strippedCount }
  }
  return { cleanText, strippedCount }
}

/**
 * Streaming-safe incremental filter for `text_delta` chunks.
 * Holds back only a potential incomplete `[[mood:...` prefix (<= 40 chars) or minimal
 * code-fence/backtick ambiguity at chunk boundaries, while tracking fenced code blocks
 * and inline code spans across chunks.
 */
export function createStreamingMoodTagFilter(): StreamingMoodTagFilter {
  let pending = ''
  let lastMood: ExtendedMoodTag | undefined

  // Code state tracked across chunks.
  let atLineStart = true
  let linePrefix = '' // leading 0-3 spaces + opening/closing fence candidate at start of line
  let activeFence: { char: '`' | '~'; length: number } | null = null
  let insideFenceOpeningInfo = false
  let pendingTicks = '' // trailing backtick run being counted for exact inline-code match
  let inlineTicks = 0
  let sawNewlineInInline = false

  function consumeMoodTag(raw: string): void {
    const match = MOOD_TAG_FULL.exec(raw)
    if (!match) return
    const normalized = (match[1] ?? '').toLowerCase()
    if (isExtendedMoodTag(normalized)) {
      lastMood = normalized
    }
  }

  function processNormalText(input: string, isFinal: boolean): string {
    pending += input
    let out = ''

    while (pending.length > 0) {
      // Handle deferred backtick run first (inline code open/close exact length matching).
      if (pendingTicks.length > 0) {
        const ch = pending[0]
        if (ch === '`') {
          pendingTicks += ch
          pending = pending.slice(1)
          continue
        }
        const ticks = pendingTicks
        pendingTicks = ''
        if (inlineTicks === 0) {
          inlineTicks = ticks.length
          sawNewlineInInline = false
        } else if (ticks.length === inlineTicks) {
          inlineTicks = 0
          sawNewlineInInline = false
        }
        out += ticks
        atLineStart = false
        continue
      }

      // Inside inline code: emit literally, closing only on exact matching backtick run or blank line.
      if (inlineTicks > 0) {
        const ch = pending[0] ?? ''
        if (ch === '`') {
          pendingTicks = '`'
          pending = pending.slice(1)
          continue
        }
        out += ch
        pending = pending.slice(1)
        if (ch === '\n') {
          if (sawNewlineInInline) {
            // Blank line closes unclosed inline code guard so later tags don't leak.
            inlineTicks = 0
            sawNewlineInInline = false
          } else {
            sawNewlineInInline = true
          }
          atLineStart = true
        } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
          sawNewlineInInline = false
          atLineStart = false
        }
        continue
      }

      // Inside fenced code block: emit literally until matching closing fence line.
      if (activeFence) {
        if (insideFenceOpeningInfo) {
          const ch = pending[0] ?? ''
          out += ch
          pending = pending.slice(1)
          if (ch === '\n') {
            insideFenceOpeningInfo = false
            atLineStart = true
          } else {
            atLineStart = false
          }
          continue
        }

        if (atLineStart) {
          const ch = pending[0] ?? ''
          if (ch === '\n' && isCompleteClosingFenceLine(linePrefix, activeFence.char, activeFence.length)) {
            out += linePrefix + ch
            linePrefix = ''
            pending = pending.slice(1)
            activeFence = null
            atLineStart = true
            continue
          }
          const nextLinePrefix = linePrefix + ch
          if (isClosingFencePrefix(nextLinePrefix, activeFence.char, activeFence.length)) {
            linePrefix = nextLinePrefix
            pending = pending.slice(1)
            continue
          }
          // Not a closing fence line.
          out += linePrefix
          linePrefix = ''
          atLineStart = false
          continue
        }

        const ch = pending[0] ?? ''
        out += ch
        pending = pending.slice(1)
        if (ch === '\n') atLineStart = true
        continue
      }

      // Line-start fence detection outside code blocks.
      if (atLineStart) {
        const ch = pending[0] ?? ''
        const candidate = linePrefix + ch
        if (/^ {0,3}$/.test(candidate)) {
          linePrefix = candidate
          pending = pending.slice(1)
          continue
        }
        if (/^ {0,3}(?:`{1,}|~{1,})$/.test(candidate)) {
          linePrefix = candidate
          pending = pending.slice(1)
          continue
        }
        const trimmedFence = /^ {0,3}(`{3,}|~{3,})/.exec(linePrefix)
        if (trimmedFence) {
          const fenceChars = trimmedFence[1] ?? ''
          const fenceChar = fenceChars[0] === '~' ? '~' : '`'
          const infoPart = candidate.slice(trimmedFence[0].length)
          if (fenceChar === '~' || !infoPart.includes('`')) {
            if (ch === '\n') {
              activeFence = { char: fenceChar, length: fenceChars.length }
              insideFenceOpeningInfo = false
              out += linePrefix + ch
              linePrefix = ''
              pending = pending.slice(1)
              atLineStart = true
              continue
            }
            // Wait for end of info line (up to a bounded length) to confirm backtick fence validity.
            if (fenceChar === '`' && !isFinal && candidate.length <= MAX_TAG_HOLDBACK) {
              linePrefix = candidate
              pending = pending.slice(1)
              continue
            }
            // Confirmed opening fence (either tilde or long info line with no backticks).
            activeFence = { char: fenceChar, length: fenceChars.length }
            insideFenceOpeningInfo = true
            out += linePrefix + ch
            linePrefix = ''
            pending = pending.slice(1)
            atLineStart = false
            continue
          }
          // Backtick appeared inside info string -> NOT a fenced code block; re-process as normal text.
          const replay = linePrefix
          linePrefix = ''
          atLineStart = false
          pending = replay + pending
          continue
        }

        // Not a fence line: flush any held spaces/1-2 backticks or tildes.
        if (linePrefix.length > 0) {
          const replay = linePrefix
          linePrefix = ''
          atLineStart = false
          pending = replay + pending
          continue
        }
        atLineStart = false
      }

      const first = pending[0] ?? ''

      // Potential mood tag start: check complete match, valid prefix, or flush immediately.
      if (first === '[') {
        const fullMatch = MOOD_TAG_AT_START.exec(pending)
        if (fullMatch) {
          consumeMoodTag(fullMatch[0])
          pending = pending.slice(fullMatch[0].length)
          atLineStart = false
          continue
        }
        if (!isFinal && isPotentialMoodTagPrefix(pending)) {
          break
        }
        out += first
        pending = pending.slice(1)
        atLineStart = false
        continue
      }

      if (first === '`') {
        pendingTicks = '`'
        pending = pending.slice(1)
        continue
      }

      out += first
      pending = pending.slice(1)
      if (first === '\n') {
        atLineStart = true
      }
    }

    if (isFinal) {
      if (linePrefix.length > 0) {
        out += linePrefix
        linePrefix = ''
      }
      if (pendingTicks.length > 0) {
        out += pendingTicks
        pendingTicks = ''
      }
      if (pending.length > 0) {
        out += pending
        pending = ''
      }
    }

    return out
  }

  return {
    push(delta: string): string {
      if (!delta) return ''
      return processNormalText(delta, false)
    },
    flush(): { readonly text: string; readonly mood?: ExtendedMoodTag } {
      const text = processNormalText('', true)
      if (lastMood !== undefined) {
        return { text, mood: lastMood }
      }
      return { text }
    },
  }
}
