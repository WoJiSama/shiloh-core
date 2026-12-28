export type Palette = 'pine' | 'violet' | 'coral' | 'blue'
export type Figure = 'spark' | 'pet'
export interface Skin {
  version: 1
  name: string
  accent: Palette
  figure: Figure
}

export const builtInSkins: Skin[] = [
  { version: 1, name: '极简', accent: 'pine', figure: 'spark' },
  { version: 1, name: '豆包', accent: 'violet', figure: 'pet' },
]
export const maxSkinBytes = 1024
export const maxClipboardChars = 8192
export const maxShelfItems = 24
export const maxToolChars = 65536
export const maxScreenshotChars = 12_000_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseSkin(text: string): Skin {
  const error = '皮肤须为 1 KB 以内的 JSON，仅包含 version、name、accent、figure 四个字段。'
  if (new TextEncoder().encode(text).length > maxSkinBytes) throw new Error(error)
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error(error) }
  if (!isRecord(value) || Object.keys(value).length !== 4 || value.version !== 1 ||
    typeof value.name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]{0,23}$/u.test(value.name) ||
    !['pine', 'violet', 'coral', 'blue'].includes(value.accent as string) ||
    !['spark', 'pet'].includes(value.figure as string)) throw new Error(error)
  return { version: 1, name: value.name, accent: value.accent as Palette, figure: value.figure as Figure }
}

export interface ShelfEntry {
  text: string
  sourceApp: string
  originId: string
  time: number
}

export function isShelfEntry(value: unknown): value is ShelfEntry {
  return isRecord(value) &&
    typeof value.text === 'string' && value.text.length > 0 && value.text.length <= maxClipboardChars &&
    typeof value.sourceApp === 'string' && value.sourceApp.length <= 120 &&
    typeof value.originId === 'string' && value.originId.length > 0 && value.originId.length <= 128 &&
    typeof value.time === 'number' && Number.isFinite(value.time)
}

export function addToShelf(shelf: ShelfEntry[], entry: ShelfEntry): ShelfEntry[] {
  if (!isShelfEntry(entry) || shelf.some(item => item.originId === entry.originId)) return shelf
  return [entry, ...shelf.filter(item => item.text !== entry.text)].slice(0, maxShelfItems)
}

export const toolOptions = [
  ['json-format', '格式化 JSON'], ['json-validate', '验证 JSON'], ['base64-encode', 'Base64 编码'],
  ['base64-decode', 'Base64 解码'], ['url-encode', 'URL 编码'], ['url-decode', 'URL 解码'],
] as const
export type Tool = (typeof toolOptions)[number][0]

export function runTool(tool: Tool, input: string): string {
  if (input.length > maxToolChars) throw new Error('输入超过 65,536 字符。')
  let output: string
  switch (tool) {
    case 'json-format': output = JSON.stringify(JSON.parse(input), null, 2); break
    case 'json-validate': JSON.parse(input); output = 'JSON 格式有效。'; break
    case 'base64-encode': output = btoa(Array.from(new TextEncoder().encode(input), byte => String.fromCharCode(byte)).join('')); break
    case 'base64-decode': output = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(input), char => char.charCodeAt(0))); break
    case 'url-encode': output = encodeURIComponent(input); break
    case 'url-decode': output = decodeURIComponent(input); break
  }
  if (output.length > maxToolChars) throw new Error('结果超过 65,536 字符。')
  return output
}

export function screenshotUrl(value: string): string {
  if (value.length > maxScreenshotChars || !/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('截图大小或格式不符合要求。')
  }
  return 'data:image/png;base64,' + value
}
