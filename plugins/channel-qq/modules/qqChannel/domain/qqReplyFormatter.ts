export interface QqReplyBeat {
  readonly text: string
  readonly delayBeforeMs: number
}

export interface QqReplyDeliveryPlan {
  readonly mode: 'empty' | 'single' | 'multi_beat'
  readonly beats: readonly QqReplyBeat[]
}

export interface PlanQqReplyDeliveryInput {
  readonly text: string
  readonly userText?: string | undefined
  readonly isGroup?: boolean | undefined
  readonly isFormalOrTask?: boolean | undefined
  readonly hasPendingApproval?: boolean | undefined
  readonly maxBeats?: number | undefined
  readonly enabled?: boolean | undefined
}

export interface SoftenQqMarkdownOptions {
  readonly preserveFormalLayout?: boolean | undefined
}

const DEFAULT_MAX_BEATS = 3
const MAX_ALLOWED_BEATS = 3
const MAX_MULTI_BEAT_TOTAL_CODE_POINTS = 220
const MAX_PARAGRAPH_BEAT_CODE_POINTS = 110
const MIN_SINGLE_PARAGRAPH_SPLIT_CODE_POINTS = 36
const MAX_SINGLE_PARAGRAPH_SPLIT_CODE_POINTS = 180
const MIN_SENTENCE_BEAT_CODE_POINTS = 8
const MAX_LEAD_SENTENCE_BEAT_CODE_POINTS = 55
const MAX_FOLLOW_SENTENCE_BEAT_CODE_POINTS = 125
const MIN_BEAT_DELAY_MS = 520
const MAX_BEAT_DELAY_MS = 1350
const BASE_BEAT_DELAY_MS = 380
const PER_CODE_POINT_DELAY_MS = 28
const MAX_CASUAL_BULLET_LINE_CODE_POINTS = 36

export function naturalQqReplyDelayMs(text: string, at: number, timezoneOffsetHours = 0, energy = 100, incoming = ''): number {
  const hour = new Date(at + timezoneOffsetHours * 3_600_000).getUTCHours()
  const lateNight = hour >= 23 || hour < 6
  const limitedEnergy = Math.max(0, Math.min(100, energy))
  const lengthDelay = Math.min(2_000, codePointLength(text.trim()) * 20 + codePointLength(incoming.trim()) * 8)
  const energyDelay = Number.isFinite(limitedEnergy) ? (100 - limitedEnergy) * 8 : 0
  return Math.round(1_200 + lengthDelay + (lateNight ? 800 : 0) + energyDelay)
}

const FENCE_MARKER_RE = /`{3,}|~{3,}/
const CODE_BLOCK_RE = /^(?<opening>[ \t]{0,3}(?<fence>(?<marker>`|~)\k<marker>{2,})[^\n]*\n)(?<body>[\s\S]*?)(?<closing>^[ \t]{0,3}\k<fence>\k<marker>*[ \t]*(?=\n|$)|(?![\s\S]))/gm
const INLINE_CODE_RE = /``(?:(?!``)[^\n])+``|`[^`\n]+`/g
const LATEX_SEGMENT_RE = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)/g
const LATEX_DISPLAY_RE = /\$\$|\\\[[\s\S]+?\\\]/
const URL_RE = /https?:\/\/[^\s<>"'`]*[^\s<>"'`*.,;:!?)\]]/g
const MARKDOWN_TABLE_RE = /(?:^|\n)[ \t]*(?:\|[^\n]+\|[ \t]*\n[ \t]*\|[ \t]*:?-{2,}:?(?:[ \t]*\|[ \t]*:?-{2,}:?)*[ \t]*\|[ \t]*|[^\n|]+\|[^\n]+\n[ \t]*:?-{2,}:?[ \t]*\|[ \t]*:?-{2,}:?(?:[ \t]*\|[ \t]*:?-{2,}:?)*[ \t]*)(?=\n|$)/
const APPROVAL_LINE_RE = /\[待确认操作|回复「批准/
const NUMBERED_ITEM_LINE_RE = /^[ \t]*\d+[.)、][ \t]+\S/gm
const STRUCTURED_LIST_LINE_RE = /^[ \t]*(?:[-*+][ \t]+|\d+[.)、][ \t]+)\S/m
const FORMAL_CUE_RE = /报错|堆栈|接口|数据库|部署|配置|合同|法律|财务|总结报告/
const HORIZONTAL_RULE_LINE_RE = /^[ \t]*[-*_]{3,}[ \t]*$/gm
const ATX_HEADING_RE = /^#{1,6}[ \t]+/gm
const CASUAL_BULLET_LINE_RE = /^([ \t]*[-*][ \t]+)(.+)$/
const INCOMPLETE_BEAT_ENDING_RE = /[，,、：:；;（(]$/
const SENTENCE_TERMINATOR_RE = /^[。！？!?~～…]+/
const COMPARISON_STRIP_RE = /[\s，,。.!！?？~～…“”「」『』"'（）()]/g
const BOLD_TRIPLE_STAR_RE = /\*\*\*(?=\S)((?:(?!\*\*\*)[^\n])*?\S)\*\*\*/g
const BOLD_DOUBLE_STAR_RE = /\*\*(?=\S)((?:(?!\*\*)[^\n])*?\S)\*\*/g
const ITALIC_SINGLE_STAR_RE = /(?<![A-Za-z0-9*])\*(?=\S)([^*\n]*?\S)\*(?![A-Za-z0-9*])/g
const BOLD_TRIPLE_UNDERSCORE_RE = /(?<![A-Za-z0-9_])___(?=\S)((?:(?!___)[^\n])*?\S)___(?![A-Za-z0-9_])/g
const BOLD_DOUBLE_UNDERSCORE_RE = /(?<![A-Za-z0-9_])__(?=\S)((?:(?!__)[^\n])*?\S)__(?![A-Za-z0-9_])/g

const DUNDER_IDENTIFIER_NAMES = new Set([
  'init', 'new', 'del', 'repr', 'str', 'bytes', 'format',
  'lt', 'le', 'eq', 'ne', 'gt', 'ge', 'hash', 'bool',
  'getattr', 'getattribute', 'setattr', 'delattr', 'dir', 'get', 'set', 'delete',
  'call', 'len', 'iter', 'next', 'reversed', 'contains',
  'add', 'sub', 'mul', 'truediv', 'floordiv', 'mod', 'pow',
  'enter', 'exit', 'aenter', 'aexit', 'await', 'aiter', 'anext',
  'name', 'main', 'file', 'doc', 'package', 'spec', 'loader', 'cached',
  'class', 'dict', 'slots', 'module', 'bases', 'mro', 'all', 'path', 'version',
  'future', 'annotations', 'debug', 'builtins',
])

const OPEN_CLOSE_QUOTES = new Map<string, string>([
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
])

const CLOSING_QUOTES = new Set(['”', '」', '』'])

/**
 * Curated OneBot / QQ system face IDs allowed for automated reactions.
 * Only keys in this set may be emitted directly as numeric IDs.
 */
const QQ_EMOJI_REACTION_CUE_MAP: Readonly<Record<string, string>> = Object.freeze({
  // 182 - 笑哭
  laugh: '182',
  lol: '182',
  haha: '182',
  cry_laugh: '182',
  laugh_cry: '182',
  '笑哭': '182',
  '哈哈': '182',
  '哈哈哈': '182',
  '笑死': '182',
  // 76 - 赞
  like: '76',
  thumbsup: '76',
  thumbs_up: '76',
  thumb_up: '76',
  good: '76',
  nice: '76',
  great: '76',
  '赞': '76',
  '点赞': '76',
  '厉害': '76',
  '牛': '76',
  '棒': '76',
  // 66 - 爱心
  heart: '66',
  love: '66',
  '爱心': '66',
  '喜欢': '66',
  '爱你': '66',
  '心动': '66',
  // 277 - 狗头 / 汪汪
  doge: '277',
  dog: '277',
  troll: '277',
  '狗头': '277',
  '汪汪': '277',
  '保命': '277',
  // 180 - 惊喜 / 震惊
  surprise: '180',
  surprised: '180',
  shock: '180',
  shocked: '180',
  wow: '180',
  amazing: '180',
  '惊喜': '180',
  '震惊': '180',
  '哇': '180',
  // 5 - 泪目 / 流泪
  cry: '5',
  sad: '5',
  tear: '5',
  tears: '5',
  '泪目': '5',
  '流泪': '5',
  '哭': '5',
  '呜呜': '5',
  // 99 - 鼓掌
  clap: '99',
  applause: '99',
  congrats: '99',
  bravo: '99',
  '鼓掌': '99',
  '恭喜': '99',
  // 124 - OK
  ok: '124',
  okay: '124',
  got_it: '124',
  roger: '124',
  '好的': '124',
  '收到': '124',
  '没问题': '124',
  // 49 - 抱抱 / 拥抱
  hug: '49',
  embrace: '49',
  comfort: '49',
  '抱抱': '49',
  '拥抱': '49',
  '摸摸': '49',
  '安慰': '49',
  // 97 - 擦汗
  sweat: '97',
  awkward: '97',
  phew: '97',
  whew: '97',
  '擦汗': '97',
  '汗': '97',
  '尴尬': '97',
  '无语': '97',
  // 319 - 比心
  finger_heart: '319',
  heart_hands: '319',
  thanks: '319',
  thank_you: '319',
  '比心': '319',
  '谢谢': '319',
  '感谢': '319',
  '贴贴': '319',
  // 320 - 庆祝 / 火
  celebrate: '320',
  party: '320',
  fire: '320',
  lit: '320',
  cheer: '320',
  '庆祝': '320',
  '火': '320',
  '干杯': '320',
  '开心': '320',
  // 314 - 好奇 / 思考 / 仔细分析
  curious: '314',
  think: '314',
  thinking: '314',
  hmm: '314',
  analyze: '314',
  question: '314',
  '好奇': '314',
  '思考': '314',
  '想想': '314',
  '仔细分析': '314',
  '疑问': '314',
  // 178 - 斜眼笑 / 滑稽
  smirk: '178',
  sly: '178',
  funny: '178',
  '斜眼笑': '178',
  '滑稽': '178',
  // 14 - 微笑
  smile: '14',
  '微笑': '14',
})

const WHITELISTED_QQ_EMOJI_IDS = new Set<string>([
  '182', '76', '66', '277', '180', '5', '99', '124',
  '49', '97', '319', '320', '314', '178', '14',
])

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

function normalizeForComparison(value: string): string {
  return value.toLowerCase().replace(COMPARISON_STRIP_RE, '')
}

function isCompleteBeat(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return !INCOMPLETE_BEAT_ENDING_RE.test(trimmed)
}

function computeBeatDelayMs(beatText: string, index: number): number {
  if (index <= 0) return 0
  return Math.min(
    MAX_BEAT_DELAY_MS,
    Math.max(MIN_BEAT_DELAY_MS, BASE_BEAT_DELAY_MS + codePointLength(beatText) * PER_CODE_POINT_DELAY_MS),
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function createPlaceholderToken(source: string): string {
  let token = '\ue006'
  while (source.includes(token)) token += '\ue006'
  return token
}

function stripCasualShortBulletRuns(text: string, restoreSpans: (value: string) => string): string {
  const lines = text.split('\n')
  const output: string[] = []
  let index = 0

  while (index < lines.length) {
    const startLine = lines[index] ?? ''
    if (!CASUAL_BULLET_LINE_RE.test(startLine)) {
      output.push(startLine)
      index += 1
      continue
    }

    let end = index
    while (end < lines.length && CASUAL_BULLET_LINE_RE.test(lines[end] ?? '')) {
      end += 1
    }

    const run = lines.slice(index, end)
    const strippedRun = run.map(line => {
      const match = CASUAL_BULLET_LINE_RE.exec(line)
      return match ? (match[2] ?? '').trim() : line
    })
    const isCasualShortRun =
      run.length >= 2 &&
      run.length <= 3 &&
      strippedRun.every(item => codePointLength(restoreSpans(item)) <= MAX_CASUAL_BULLET_LINE_CODE_POINTS)

    if (isCasualShortRun) output.push(...strippedRun)
    else output.push(...run)

    index = end
  }

  return output.join('\n')
}

function collectUrlRanges(text: string): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = []
  URL_RE.lastIndex = 0
  for (const match of text.matchAll(URL_RE)) {
    const start = match.index ?? 0
    ranges.push([start, start + match[0].length])
  }
  return ranges
}

function isInsideRanges(index: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (index >= start && index < end) return true
    if (index < start) break
  }
  return false
}

function splitSingleParagraphIntoTwoBeats(text: string): readonly string[] | undefined {
  const trimmed = text.trim()
  if (!trimmed || trimmed.includes('\n')) return undefined

  const totalLength = codePointLength(trimmed)
  if (totalLength < MIN_SINGLE_PARAGRAPH_SPLIT_CODE_POINTS || totalLength > MAX_SINGLE_PARAGRAPH_SPLIT_CODE_POINTS) {
    return undefined
  }

  const urlRanges = collectUrlRanges(trimmed)
  const quoteStack: string[] = []
  let inAsciiDoubleQuote = false
  let index = 0

  while (index < trimmed.length) {
    if (isInsideRanges(index, urlRanges)) {
      index += 1
      continue
    }

    const ch = trimmed[index] ?? ''
    const expectedClose = OPEN_CLOSE_QUOTES.get(ch)
    if (expectedClose) {
      quoteStack.push(expectedClose)
      index += 1
      continue
    }

    if (CLOSING_QUOTES.has(ch)) {
      if (quoteStack[quoteStack.length - 1] === ch) quoteStack.pop()
      index += 1
      continue
    }

    if (ch === '"') {
      inAsciiDoubleQuote = !inAsciiDoubleQuote
      index += 1
      continue
    }

    if (quoteStack.length === 0 && !inAsciiDoubleQuote) {
      const terminatorMatch = SENTENCE_TERMINATOR_RE.exec(trimmed.slice(index))
      if (terminatorMatch) {
        const splitAt = index + terminatorMatch[0].length
        const lead = trimmed.slice(0, splitAt).trim()
        const follow = trimmed.slice(splitAt).trim()
        const leadLength = codePointLength(lead)
        const followLength = codePointLength(follow)

        if (
          leadLength >= MIN_SENTENCE_BEAT_CODE_POINTS &&
          leadLength <= MAX_LEAD_SENTENCE_BEAT_CODE_POINTS &&
          followLength >= MIN_SENTENCE_BEAT_CODE_POINTS &&
          followLength <= MAX_FOLLOW_SENTENCE_BEAT_CODE_POINTS &&
          isCompleteBeat(lead) &&
          isCompleteBeat(follow) &&
          normalizeForComparison(lead) !== normalizeForComparison(follow)
        ) {
          return [lead, follow]
        }

        index = splitAt
        continue
      }
    }

    index += 1
  }

  return undefined
}

function buildMultiBeatPlan(beats: readonly string[]): QqReplyDeliveryPlan {
  return {
    mode: 'multi_beat',
    beats: beats.map((text, index) => ({
      text,
      delayBeforeMs: computeBeatDelayMs(text, index),
    })),
  }
}

export function looksFormalOrStructuredReply(text: string, userText?: string): boolean {
  const normalizedText = normalizeNewlines(String(text || ''))
  if (!normalizedText.trim()) return false

  if (FENCE_MARKER_RE.test(normalizedText)) return true
  if (MARKDOWN_TABLE_RE.test(normalizedText)) return true
  if (LATEX_DISPLAY_RE.test(normalizedText)) return true
  if (APPROVAL_LINE_RE.test(normalizedText)) return true

  const numberedItems = normalizedText.match(NUMBERED_ITEM_LINE_RE)
  if (numberedItems && numberedItems.length >= 3) return true

  const combined = userText ? `${normalizeNewlines(userText)}\n${normalizedText}` : normalizedText
  if (FORMAL_CUE_RE.test(combined)) {
    if (codePointLength(normalizedText.trim()) >= 140) return true
    if (STRUCTURED_LIST_LINE_RE.test(normalizedText)) return true
  }

  return false
}

export function softenQqMarkdown(text: string, options: SoftenQqMarkdownOptions = {}): string {
  const normalized = normalizeNewlines(String(text || ''))
  if (!normalized.trim()) return ''
  if (options.preserveFormalLayout === true) return normalized.trim()

  const tokenPrefix = createPlaceholderToken(normalized)
  const tokenEnd = '\ue007'
  const stash: string[] = []
  const store = (segment: string): string => {
    const id = stash.length
    stash.push(segment)
    return `${tokenPrefix}${id}${tokenEnd}`
  }
  const restorePattern = new RegExp(`${escapeRegExp(tokenPrefix)}(\\d+)${tokenEnd}`, 'g')
  const restore = (value: string): string => value.replace(restorePattern, (_match, rawId: string) => stash[Number(rawId)] ?? '')

  let masked = normalized
  masked = masked.replace(CODE_BLOCK_RE, store)
  masked = masked.replace(INLINE_CODE_RE, store)
  masked = masked.replace(LATEX_SEGMENT_RE, store)
  masked = masked.replace(URL_RE, store)

  // Convert horizontal rules before unwrapping asterisks/underscores so `***` becomes a blank line.
  masked = masked.replace(HORIZONTAL_RULE_LINE_RE, '')
  masked = masked.replace(ATX_HEADING_RE, '')
  masked = masked.replace(BOLD_TRIPLE_STAR_RE, '$1')
  masked = masked.replace(BOLD_DOUBLE_STAR_RE, '$1')
  masked = masked.replace(ITALIC_SINGLE_STAR_RE, '$1')
  masked = masked.replace(BOLD_TRIPLE_UNDERSCORE_RE, (whole, inner: string) =>
    DUNDER_IDENTIFIER_NAMES.has(inner.toLowerCase()) ? whole : inner)
  masked = masked.replace(BOLD_DOUBLE_UNDERSCORE_RE, (whole, inner: string) =>
    DUNDER_IDENTIFIER_NAMES.has(inner.toLowerCase()) ? whole : inner)

  masked = stripCasualShortBulletRuns(masked, restore)
  masked = masked.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

  return restore(masked)
}

export function planQqReplyDelivery(input: PlanQqReplyDeliveryInput): QqReplyDeliveryPlan {
  const preserveFormalLayout =
    input.isFormalOrTask === true ||
    input.hasPendingApproval === true ||
    looksFormalOrStructuredReply(input.text, input.userText)

  const cleaned = softenQqMarkdown(input.text, { preserveFormalLayout })
  if (!cleaned) return { mode: 'empty', beats: [] }

  const enabled = input.enabled !== false
  const rawMaxBeats = input.maxBeats
  const maxBeats =
    rawMaxBeats === undefined || !Number.isFinite(rawMaxBeats)
      ? DEFAULT_MAX_BEATS
      : Math.max(1, Math.min(MAX_ALLOWED_BEATS, Math.floor(rawMaxBeats)))

  const isFormalAfterSoften = preserveFormalLayout || looksFormalOrStructuredReply(cleaned, input.userText)
  if (!enabled || maxBeats < 2 || isFormalAfterSoften) {
    return {
      mode: 'single',
      beats: [{ text: cleaned, delayBeforeMs: 0 }],
    }
  }

  const paragraphs = cleaned.split(/\n{2,}/).map(part => part.trim()).filter(Boolean)
  if (paragraphs.length >= 2 && paragraphs.length <= maxBeats) {
    const totalCodePoints = paragraphs.reduce((sum, part) => sum + codePointLength(part), 0)
    const canSplitParagraphs =
      totalCodePoints <= MAX_MULTI_BEAT_TOTAL_CODE_POINTS &&
      paragraphs.every(part => codePointLength(part) <= MAX_PARAGRAPH_BEAT_CODE_POINTS && isCompleteBeat(part))

    if (canSplitParagraphs) return buildMultiBeatPlan(paragraphs)
  }

  if (paragraphs.length === 1) {
    const sentenceBeats = splitSingleParagraphIntoTwoBeats(paragraphs[0] ?? '')
    if (sentenceBeats) return buildMultiBeatPlan(sentenceBeats)
  }

  return {
    mode: 'single',
    beats: [{ text: cleaned, delayBeforeMs: 0 }],
  }
}

export function resolveQqEmojiReactionId(cue: string | undefined): string | undefined {
  if (!cue) return undefined
  const trimmed = cue.trim()
  if (!trimmed) return undefined

  if (WHITELISTED_QQ_EMOJI_IDS.has(trimmed)) return trimmed

  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_')
  return Object.hasOwn(QQ_EMOJI_REACTION_CUE_MAP, normalized) ? QQ_EMOJI_REACTION_CUE_MAP[normalized] : undefined
}
