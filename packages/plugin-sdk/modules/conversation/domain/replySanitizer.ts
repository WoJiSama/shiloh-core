// 伪工具文本清理族:从 apps/test.js 原样迁出。模型偶尔把工具调用写成
// [tool_code]/print(...)/JSON 片段,这组函数负责识别并剥出其中真正要发给用户的文本。
import { PSEUDO_TOOL_MARKER_SET, PSEUDO_TOOL_TEXT_KEYS, isPseudoToolMarker } from "./messageIntent.js"
import { ThinkingProcessor } from "../../models/domain/thinkingProcessor.js"
import { detectInternalStatusLeaks, redactInternalStatusLeaks } from "./internalStatusLeak.js"

const CHAT_LOG_TIME_PREFIX_RE = /^[\[【]\s*(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*[\]】]\s*/
const CHAT_LOG_SPEAKER_PREFIX_RE = /^.{1,80}?\((?:QQ号|qq号|QQ|qq)[:：]\s*\d{4,12}\)\s*(?:\[[^\]\n]{1,40}\]\s*)*[:：]\s*(?:在群里说[:：]\s*)?/i
const CHAT_LOG_SPEAKER_WITH_TIME_RE = /^(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?::\d{2})?\s+.{1,80}?\((?:QQ号|qq号|QQ|qq)[:：]\s*\d{4,12}\)\s*(?:\[[^\]\n]{1,40}\]\s*)*[:：]\s*(?:在群里说[:：]\s*)?/i
const CQ_MARKUP_RE = /\[CQ:[^\]]+\]/gi
const CODE_BLOCK_RE = /^(?<opening>[ \t]{0,3}(?<fence>(?<marker>`|~)\k<marker>{2,})[^\n]*\n)(?<body>[\s\S]*?)(?<closing>^[ \t]{0,3}\k<fence>\k<marker>*[ \t]*(?=\r?$)|(?![\s\S]))/gm

function mapReplySections(text: string, prose: (text: string) => string,
  code: (opening: string, body: string, closing: string) => string = (opening, body, closing) => opening + body + closing): string {
  function mapProseSection(section: string): string {
    const trimmed = section.trim()
    if (!trimmed) return section
    const start = section.indexOf(trimmed)
    return section.slice(0, start) + prose(trimmed) + section.slice(start + trimmed.length)
  }

  let start = 0
  let output = ""
  for (const block of text.matchAll(CODE_BLOCK_RE)) {
    const { opening, body, closing } = block.groups!
    output += mapProseSection(text.slice(start, block.index)) + code(opening!, body!, closing!)
    start = block.index + block[0].length
  }
  return output + mapProseSection(text.slice(start))
}

/**
 * 工具参数形状识别（唯一权威实现；仿真侧 paramTolerance 由此再导出）：
 * 模型想要一个当前回合不存在的工具时，会把该工具的参数 JSON 当正文/聊天内容发出
 * （实测案例：sendLocalEmojiTool 的 tags/useCases/leadText/followUpText 整包外发）。
 * 用工具专用字段和已知参数组合识别；通用 JSON 字段不计入命中。
 */
const TOOL_ARG_VOCAB = new Set([
  'useCases', 'leadText', 'followUpText', 'quietMs', 'minNewMessages', 'minQuietAfterNewMs', 'batchWindowMs',
  'throughSeq', 'afterSeq', 'replyToSeq', 'replyToMessageId', 'atUserIds', 'dueInMinutes', 'aboutUser',
  'sourceSeq', 'sourceQuote', 'sleepMinutes', 'speakerIds', 'atMention', 'nameMention', 'anyMessage',
])

/**
 * AI 味短语黑名单（借鉴 qq-bridge 人格卡"出现即失败"词表，落到出站确定性过滤）：
 * 仅清理独立的套话和身份套话前缀；自定义黑名单由调用方传入。
 */
const AI_FLAVOR_SENTENCE_RES: RegExp[] = [
  /(?<=^|[。！？!?\n])[ \t]*希望(?:这个|这些|以上)?(?:回答|内容|信息|整理)(?:能(?:够)?)?(?:对(?:你|您)有帮助|对你有用|帮到(?:你|您)|有所帮助)(?:[。！？!?~～]+|(?=$|\n))/g,
  /(?<=^|[。！？!?\n])[ \t]*(?:还)?有(?:什么|任何)(?:可以|需要)(?:我)?(?:帮(?:您|你)|帮忙)[吗呀呢]?(?:[。！？!?~～]+|(?=$|\n))/g,
  /(?<=^|[。！？!?\n])[ \t]*作为(?:一个)?(?:AI|人工智能|语言模型|助手)[，,、][ \t]*/gi,
  /(?<=^|[。！？!?\n])[ \t]*这(?:真是|是)?(?:一?个)?(?:好|不错的)问题(?:[。！？!?~～]+|(?=$|\n))/g,
  /(?<=^|[。！？!?\n])[ \t]*我很理解您的感受(?:[。！？!?~～]+|(?=$|\n))/g,
]

export function stripAIFlavorPhrases(text = "", extraPhrases: string[] = []): string {
  let output = mapReplySections(String(text || ""), prose => {
    let output = prose
    for (const re of AI_FLAVOR_SENTENCE_RES) output = output.replace(re, "")
    return output
  })
  for (const phrase of extraPhrases) {
    const trimmed = String(phrase || "").trim()
    if (trimmed.length < 2) continue
    output = output.replace(new RegExp(escapeRegExpForFlavor(trimmed), 'g'), "")
  }
  return output.trim()
}

function escapeRegExpForFlavor(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function looksLikeToolArguments(text: string): boolean {
  const trimmed = String(text || '').trim()
  if (trimmed.length < 8 || !trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { return false }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const args = parsed as Record<string, unknown>
  const keys = Object.keys(args)
  const hits = keys.filter(key => TOOL_ARG_VOCAB.has(key)).length
  return hits >= 2 ||
    (keys.length === 1 && typeof args.throughSeq === 'number') ||
    (keys.length === 2 && typeof args.afterSeq === 'number' && typeof args.limit === 'number') ||
    (typeof args.quietMs === 'number' && typeof args.timeoutMs === 'number') ||
    (Array.isArray(args.tags) && (hits >= 1 || keys.length === 2 && typeof args.query === 'string')) ||
    (Array.isArray(args.messages) && (hits >= 1 || args.purpose === 'reply' || args.purpose === 'messages'))
}

export function stripChatLogSpeakerPrefix(text = "") {
  let output = String(text || "").trim()
  if (!output) return ""

  for (let i = 0; i < 3; i++) {
    const before = output
    output = output.replace(CHAT_LOG_TIME_PREFIX_RE, "")
    output = output.replace(CHAT_LOG_SPEAKER_PREFIX_RE, "")
    output = output.replace(CHAT_LOG_SPEAKER_WITH_TIME_RE, "")
    output = output.trim()
    if (output === before) break
  }

  return output
}

export function stripChatLogSpeakerPrefixes(text = "") {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(line => stripChatLogSpeakerPrefix(line))
    .join("\n")
}

// 去舞台指示、去自我审稿收尾。
export function polishHumanReplyText(text = "") {
  return mapReplySections(String(text || ""), prose => prose
    .replace(/（[ \t]*(小声|思考|认真|挠头|歪头|偷笑|眨眼|叹气|扶额|托腮|点头|摇头|沉思|笑)[ \t]*）/g, "")
    .replace(/\([ \t]*(小声|思考|认真|挠头|歪头|偷笑|眨眼|叹气|扶额|托腮|点头|摇头|沉思|笑)[ \t]*\)/g, "")
    .replace(/(?:^|[\n。！？!?；;])\s*(?:唔|呜|嗯|诶|欸|啊|呃|哎呀?|嘛|那个)?[，,、\s]*(?:我)?(?:是不是|好像|感觉)?(?:说(?:得|的)?有点多了|说多了|讲多了|说太多了|有点啰嗦|太啰嗦了?|有点话多|太话多了?|扯远了|跑题了)[。！？!?~～…\s]*$/g, "")
    .replace(/(?:唔|呜|嗯|诶|欸|啊|呃|哎呀?|嘛|那个)[，,、\s]*(?:我)?(?:是不是|好像|感觉)?(?:说(?:得|的)?有点多了|说多了|讲多了|说太多了|有点啰嗦|太啰嗦了?|有点话多|太话多了?|扯远了|跑题了)[。！？!?~～…\s]*$/g, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
  ).trim()
}


export function stripCqMarkup(text = "") {
  return String(text || "")
    .replace(CQ_MARKUP_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim()
}

export function extractReadableTextFromObject(input: unknown): string {
  const value = input && typeof input === "object" ? input as Record<string,unknown> : null
  if (!value || typeof value !== "object") return ""
  for (const key of PSEUDO_TOOL_TEXT_KEYS) {
    if (typeof value[key] === "string" && String(value[key]).trim()) return String(value[key]).trim()
  }
  for (const key of ["arguments", "args", "params", "input"]) {
    const nested = extractReadableTextFromObject(value[key])
    if (nested) return nested
  }
  return ""
}

export function extractReadableTextFromPseudoCall(args = "") {
  const rawArgs = String(args || "").trim()
  if (!rawArgs) return ""

  const quotedOnly = rawArgs.match(/^["'`]([\s\S]*?)["'`]$/)
  if (quotedOnly) return quotedOnly[1]!.trim()

  const textArg = rawArgs.match(/(?:^|[,{\s])(?:text|content|message|reply|spoken_text|speech|voice)\s*[:=]\s*["'`]([\s\S]*?)["'`](?:[,}\s]|$)/i)
  if (textArg) return textArg[1]!.trim()

  const jsonLike = rawArgs.match(/^\s*(\{[\s\S]*\}|\[[\s\S]*\])\s*$/)
  if (jsonLike) {
    try {
      const parsed = JSON.parse(jsonLike[1]!)
      return extractReadableTextFromObject(parsed)
    } catch {}
  }

  return ""
}

function isNamedTool(name: string): boolean {
  return /^(?:mcp_|sendMessage$|analyzeImageByUrl$|getBilibiliVideoSummary$)|tool$/i.test(name)
}

export function sanitizePseudoToolLine(line: unknown, inCodeBlock = false): string | null {
  const rawLine = String(line || "")
  let current = rawLine.trim()
  if (!current) return ""

  current = current
    .replace(/^\|?\*+\s*/, "")
    .replace(/\s*\*+\|?$/, "")
    .trim()

  const wrappedTag = current.match(/^<\s*([a-zA-Z_][\w-]*|工具|函数|调用)[^>]*>([\s\S]*?)<\/\s*\1\s*>$/i)
  if (wrappedTag && isPseudoToolMarker(wrappedTag[1])) {
    return sanitizePseudoToolLine(wrappedTag[2])
  }

  const bracketWithColon = current.match(/^[\[【]\s*([^:：\]】\s]{1,32})\s*[:：]\s*([\s\S]*?)[\]】]$/)
  if (bracketWithColon && isPseudoToolMarker(bracketWithColon[1])) {
    return sanitizePseudoToolLine(bracketWithColon[2])
  }

  const bracketPrefix = current.match(/^[\[【]\s*([^\]】\s]{1,32})\s*[\]】]\s*([\s\S]*)$/)
  if (bracketPrefix && isPseudoToolMarker(bracketPrefix[1])) {
    return sanitizePseudoToolLine(bracketPrefix[2])
  }

  const labelPrefix = current.match(/^([A-Za-z_][\w-]*|工具|函数|调用|工具调用|函数调用)\s*[:：]\s*([\s\S]*)$/i)
  if (labelPrefix && isPseudoToolMarker(labelPrefix[1])) {
    return sanitizePseudoToolLine(labelPrefix[2])
  }

  try {
    const input: unknown = JSON.parse(current)
    const parsed = input && typeof input === "object" ? input as Record<string,unknown> : null
    const hasToolShape = parsed && (parsed.tool || parsed.tool_name || parsed.function || parsed.arguments || parsed.args)
    if (hasToolShape) {
      const readable = extractReadableTextFromObject(parsed)
      return readable ? sanitizePseudoToolLine(readable) : null
    }
  } catch {}

  const functionCall = current.match(/^([A-Za-z_][\w.-]{0,80})\s*\(([\s\S]*)\)$/)
  if (functionCall) {
    const functionName = functionCall[1]!
    const lowerName = functionName.toLowerCase()
    const args = functionCall[2]!
    const looksLikeToolCall = isNamedTool(functionName) || (inCodeBlock
      ? (lowerName === "print" || lowerName === "console.log") && isNamedTool(args.match(/^\s*([\w.-]+)\s*\(/)?.[1] || "")
      : (
        lowerName === "print" ||
        lowerName === "console.log" ||
        lowerName.includes("tool") ||
        PSEUDO_TOOL_MARKER_SET.has(lowerName) ||
        isPseudoToolMarker(functionName) ||
        // 裸露的伪工具调用还可通过关键字参数或 URL 识别。
        /=\s*["'[]/.test(args) || /https?:\/\//.test(args)
      ))

    if (looksLikeToolCall) {
      const readable = extractReadableTextFromPseudoCall(args)
      return readable ? sanitizePseudoToolLine(readable) : null
    }
  }

  return rawLine
}

// 字面 \n 展开是为模型把换行写成 "\n" 文本兜底的;
// 但 \nabla、\neq、\nu 这类以 n 开头的 LaTeX 命令会被劈成换行+残词。
// 数学片段先整体摘出,展开时再跳过后跟 ASCII 字母的 \n(命令形态)。
function expandLiteralNewlines(text: string) {
  const masked: string[] = []
  const stashSegment = (whole: string) => {
    masked.push(whole)
    return `\ue004${masked.length - 1}\ue005`
  }
  let out = text
    .replace(/\\\[([\s\S]+?)\\\]/g, stashSegment)
    .replace(/\$\$([\s\S]+?)\$\$/g, stashSegment)
    .replace(/\\\(([\s\S]+?)\\\)/g, stashSegment)
  out = out.replace(/\\n(?![a-zA-Z])/g, "\n")
  if (masked.length) out = out.replace(/\ue004(\d+)\ue005/g, (_:string, index:string) => masked[Number(index)] ?? "")
  return out
}

function sanitizeReplyProse(text: string): string {
  const prose = text.replace(CQ_MARKUP_RE, "")
  if (looksLikeToolArguments(prose)) return ""
  const sanitizedLines = []
  let previousWasBlank = true
  for (const line of prose.split("\n")) {
    const cleaned = sanitizePseudoToolLine(stripChatLogSpeakerPrefix(line))
    if (cleaned === null) continue
    // 整行是工具参数形状 JSON（模型把不存在工具的调用参数当正文）→ 丢弃该行；
    // 整条回复只有这一行时结果为空，调用方按"无可发送内容"自然跳过。
    if (looksLikeToolArguments(cleaned)) continue
    const stripped = stripChatLogSpeakerPrefix(cleaned)
    if (!stripped) {
      if (!previousWasBlank) sanitizedLines.push("")
      previousWasBlank = true
      continue
    }
    sanitizedLines.push(stripped)
    previousWasBlank = false
  }
  return redactInternalStatusLeaks(sanitizedLines.join("\n").trim()).text
}

function redactCodeLeaks(code: string): string {
  let offset = 0
  let clean = ""
  for (const { start, end } of detectInternalStatusLeaks(code)) {
    clean += code.slice(offset, start)
    offset = end
  }
  return clean + code.slice(offset)
}

function sanitizeFencedCode(opening: string, body: string, closing: string): string {
  const code = body.replace(CQ_MARKUP_RE, "")
  if (!code.trim() || looksLikeToolArguments(code) || sanitizePseudoToolLine(code, true) !== code) return ""
  const lines = code.split("\n").filter(line =>
    !line.trim() || (!looksLikeToolArguments(line) && sanitizePseudoToolLine(line, true) === line))
  // 脱敏只删命中片段，保留代码缩进和标点。
  const cleaned = redactCodeLeaks(lines.join("\n"))
  return cleaned.trim() ? redactCodeLeaks(opening.replace(CQ_MARKUP_RE, "")) + cleaned + closing : ""
}

export function sanitizeFinalReplyText(content: unknown, options: { aiFlavorPhrases?: string[] } = {}) {
  const source = String(content || "").replace(/\r\n/g, "\n").trim()
  if (!source) return ""

  const expanded = mapReplySections(source, expandLiteralNewlines)
  const output = ThinkingProcessor.removeThinking(expanded)
    // 模型把工具调用写成正文的泄漏（grok/glm 系的 <tool_call> 块与特殊 token）：整块剥离
    .replace(/<tool[_\s]?call>[\s\S]*?<\/tool[_\s]?call>/gi, "\n")
    .replace(/<\/?tool[_\s]?call>/gi, "\n")
    .replace(/<\|[a-z_]+\|>/gi, "\n")
    .replace(/^\s*`([^`]+)`\s*$/g, "$1")
  const sanitized = mapReplySections(output, sanitizeReplyProse, sanitizeFencedCode)
  // AI 味黑名单（默认词表 + persona.blacklist）：确定性出站过滤
  return polishHumanReplyText(stripAIFlavorPhrases(sanitized, options.aiFlavorPhrases))
}
