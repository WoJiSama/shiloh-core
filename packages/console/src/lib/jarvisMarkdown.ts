export type MarkdownInlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; text: string }
  | { type: 'em'; text: string }
  | { type: 'link'; label: string; href: string }

export type MarkdownBlock =
  | { type: 'code'; language: string; code: string }
  | { type: 'heading'; level: 1 | 2 | 3; tokens: MarkdownInlineToken[] }
  | { type: 'list'; ordered: boolean; items: MarkdownInlineToken[][] }
  | { type: 'paragraph'; tokens: MarkdownInlineToken[] }

function safeHttpHref(href: string): boolean {
  if (!/^https?:\/\/[^\s\\]+$/i.test(href)) return false
  try {
    return Boolean(new URL(href).hostname)
  } catch {
    return false
  }
}

export function parseInlineTokens(text: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = []
  const pattern =
    /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\[\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g
  let plainStart = 0

  for (const match of text.matchAll(pattern)) {
    const [source, code, strong, emphasis, label, href] = match
    let token: MarkdownInlineToken
    if (code !== undefined) token = { type: 'code', text: code }
    else if (strong !== undefined) token = { type: 'strong', text: strong }
    else if (emphasis !== undefined) token = { type: 'em', text: emphasis }
    else if (safeHttpHref(href)) token = { type: 'link', label, href }
    else continue

    if (match.index > plainStart) {
      tokens.push({ type: 'text', text: text.slice(plainStart, match.index) })
    }
    tokens.push(token)
    plainStart = match.index + source.length
  }

  if (plainStart < text.length) tokens.push({ type: 'text', text: text.slice(plainStart) })
  return tokens
}

const fenceStart = /^ {0,3}(`{3,})[ \t]*([^`\s]*)[^`]*$/
const fenceEnd = /^ {0,3}(`{3,})[ \t]*$/
const headingStart = /^ {0,3}(#{1,3})[ \t]+(.+?)\s*$/
const listStart = /^\s*(?:(\d+)[.)]|[-+*])[ \t]+(.+)$/

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let paragraph: string[] = []

  function flushParagraph() {
    if (!paragraph.length) return
    blocks.push({ type: 'paragraph', tokens: parseInlineTokens(paragraph.join('\n')) })
    paragraph = []
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const fence = fenceStart.exec(line)
    const heading = headingStart.exec(line)
    const item = listStart.exec(line)

    if (fence) {
      flushParagraph()
      const code: string[] = []
      const markerLength = fence[1].length
      while (++index < lines.length) {
        const closing = fenceEnd.exec(lines[index])
        if (closing && closing[1].length >= markerLength) break
        code.push(lines[index])
      }
      blocks.push({ type: 'code', language: fence[2], code: code.join('\n') })
    } else if (heading) {
      flushParagraph()
      const text = heading[2].replace(/[ \t]+#+$/, '')
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3,
        tokens: parseInlineTokens(text)
      })
    } else if (item) {
      flushParagraph()
      const ordered = Boolean(item[1])
      const items = [parseInlineTokens(item[2])]
      while (index + 1 < lines.length) {
        const next = listStart.exec(lines[index + 1])
        if (!next || Boolean(next[1]) !== ordered) break
        items.push(parseInlineTokens(next[2]))
        index += 1
      }
      blocks.push({ type: 'list', ordered, items })
    } else if (line.trim()) {
      paragraph.push(line)
    } else {
      flushParagraph()
    }

    index += 1
  }

  flushParagraph()
  return blocks
}
