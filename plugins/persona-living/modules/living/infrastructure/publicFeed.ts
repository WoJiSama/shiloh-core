import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import https from 'node:https'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import type { LookupFunction } from 'node:net'
import { routableAddress } from '../../../../../packages/plugin-sdk/modules/shared/domain/routableAddress.js'
const isPublicFeedAddress = (address: string): boolean => routableAddress(address, isIP(address))

const MAX_BODY_BYTES = 512 * 1024
const MAX_FETCH_MS = 10_000
class FeedTimeoutError extends Error {}
type Kind = 'github' | 'rss'
export interface PublicFeedItem { id: string; title: string; url: string; summary: string; receivedAt: number; publishedAt?: number }
type PublicResponse = { status: number; body: string; location?: string }
interface FeedXmlTag { name: string; attributes: Record<string, string> }
interface FeedXmlParser {
  on(event: 'doctype' | 'text' | 'cdata', handler: (value: string) => void): void
  on(event: 'opentag', handler: (tag: FeedXmlTag) => void): void
  on(event: 'closetag', handler: () => void): void
  on(event: 'error', handler: (error: Error) => void): void
  write(value: string): FeedXmlParser
  close(): void
}
// Saxes 5's published declarations predate exactOptionalPropertyTypes. Keep
// the dependency boundary narrow instead of weakening the project's compiler.
const { SaxesParser } = createRequire(import.meta.url)('saxes') as { SaxesParser: new (options: { xmlns: false }) => FeedXmlParser }
export interface PublicFeedDependencies {
  lookup?(hostname: string): Promise<LookupAddress[]>
  request?(url: URL, address: LookupAddress, timeoutMs: number, signal?: AbortSignal): Promise<PublicResponse>
  guard?(): Promise<void>
  allowRequest?(url: URL): boolean
  signal?: AbortSignal
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象`)
  return value as Record<string, unknown>
}
function integer(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${label} 格式错误`)
  return value as number
}
function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} 格式错误`)
  return value
}
function plain(value: unknown, max: number): string {
  return String(value ?? '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/gu, '').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max)
}

export { isPublicFeedAddress }

export function normalizePublicFeedUrl(input: unknown, kind: Kind = 'rss'): string {
  const source = text(input, '订阅URL', 2048)
  const url = new URL(source)
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
    !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
    (!host.includes('.') && !isIP(host)) || (isIP(host) && !isPublicFeedAddress(host))) throw new Error('仅允许无凭据的公共 HTTPS 订阅地址')
  for (const key of url.searchParams.keys()) if (/token|secret|password|auth|api.?key/iu.test(key)) throw new Error('订阅不接受凭据参数')
  url.hash = ''
  if (kind === 'github') {
    const match = url.pathname.match(host === 'github.com' ? /^\/([\w.-]+)\/([\w.-]+)\/?$/u : /^\/repos\/([\w.-]+)\/([\w.-]+)\/releases\/?$/u)
    if (!['github.com', 'api.github.com'].includes(host) || !match || match[1] === '..' || match[2] === '..') throw new Error('GitHub订阅仅支持公开仓库或 releases API 地址')
    return `https://api.github.com/repos/${match[1]}/${match[2]}/releases?per_page=16`
  }
  return url.href
}

function nativeRequest(url: URL, address: LookupAddress, timeoutMs: number, signal?: AbortSignal): Promise<PublicResponse> {
  return new Promise((resolve, reject) => {
    const pinnedLookup = ((_host: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void) => callback(null, address.address, address.family)) as LookupFunction
    const request = https.request(url, {
      method: 'GET', agent: false, family: address.family, lookup: pinnedLookup, ...(signal ? { signal } : {}),
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/json, application/xml, text/xml', 'Accept-Encoding': 'identity', 'User-Agent': 'Shiloh-Character-Subscriptions/1.0' },
    }, response => {
      const status = response.statusCode || 0
      if (status >= 300 && status < 400) {
        response.resume()
        resolve({ status, body: '', ...(response.headers.location ? { location: response.headers.location } : {}) })
        return
      }
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') { response.destroy(); reject(new Error('订阅不接受压缩响应')); return }
      if (Number(response.headers['content-length']) > MAX_BODY_BYTES) { response.destroy(); reject(new Error('订阅响应过大')); return }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) { response.destroy(new Error('订阅响应过大')); return }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }))
    })
    const timer = setTimeout(() => request.destroy(new FeedTimeoutError('订阅请求超时')), Math.max(1, timeoutMs))
    request.on('error', reject)
    request.on('close', () => clearTimeout(timer))
    request.end()
  })
}

/** DNS results are validated in full; HTTPS connects to a validated pinned IP. */
export async function fetchPublicFeed(input: string, kind: Kind, dependencies: PublicFeedDependencies = {}): Promise<PublicFeedItem[]> {
  const lookup = dependencies.lookup || (hostname => dnsLookup(hostname, { all: true, verbatim: true }))
  const request = dependencies.request || nativeRequest
  let url = new URL(normalizePublicFeedUrl(input, kind))
  const deadline = Date.now() + MAX_FETCH_MS
  const guarded = async <T>(operation: Promise<T>): Promise<T> => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new FeedTimeoutError('订阅请求超时')
    let timer: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([operation, new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new FeedTimeoutError('订阅请求超时')), remaining) })]) }
    finally { if (timer) clearTimeout(timer) }
  }
  for (let redirects = 0; redirects <= 3; redirects++) {
    dependencies.signal?.throwIfAborted()
    await dependencies.guard?.()
    if (dependencies.allowRequest?.(url) === false) throw new Error('订阅地址与公开来源不符')
    const host = url.hostname.replace(/^\[|\]$/gu, '')
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await guarded(lookup(host))
    if (!addresses.length || addresses.some(address => !isPublicFeedAddress(address.address) || isIP(address.address) !== address.family)) throw new Error('订阅DNS包含非公共地址')
    dependencies.signal?.throwIfAborted()
    await dependencies.guard?.()
    const response = await guarded(request(url, addresses[0]!, Math.max(1, deadline - Date.now()), dependencies.signal))
    if (response.status >= 300 && response.status < 400) {
      if (redirects === 3 || !response.location) throw new Error('订阅重定向过多或无目标')
      url = new URL(normalizePublicFeedUrl(new URL(response.location, url).href, kind))
      continue
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`订阅HTTP失败：${response.status}`)
    if (Buffer.byteLength(response.body) > MAX_BODY_BYTES) throw new Error('订阅响应过大')
    return parseFeed(response.body, kind, url.href, Date.now())
  }
  throw new Error('订阅重定向过多')
}

export function parseFeed(body: string, kind: Kind, baseUrl: string, now: number): PublicFeedItem[] {
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('订阅响应过大')
  integer(now, '接收时间')
  const items: PublicFeedItem[] = []
  const append = (entry: { identity?: unknown; title?: unknown; url?: unknown; summary?: unknown; published?: unknown }) => {
    if (items.length >= 64) return
    if (typeof entry.url !== 'string' || !entry.url.trim()) return
    let url: string
    try { url = normalizePublicFeedUrl(new URL(String(entry.url || ''), baseUrl).href) } catch { return }
    const title = plain(entry.title, 150)
    if (!title) return
    const rawId = String(entry.identity || url)
    const id = createHash('sha256').update(rawId).digest('hex')
    if (items.some(item => item.id === id)) return
    const publishedAt = Date.parse(String(entry.published || ''))
    items.push({ id, title, url, summary: plain(entry.summary, 1000), receivedAt: now,
      ...(Number.isSafeInteger(publishedAt) && publishedAt >= 0 ? { publishedAt } : {}) })
  }
  if (kind === 'github') {
    const releases: unknown = JSON.parse(body)
    if (!Array.isArray(releases) || releases.length > 1000) throw new Error('GitHub releases格式错误')
    for (const value of releases) {
      const release = object(value, 'release')
      if (release.draft === true) continue
      let url: URL
      try { url = new URL(String(release.html_url || '')) } catch { continue }
      if (url.hostname !== 'github.com') continue
      append({ identity: `github:${String(release.id || release.html_url)}`, title: release.name || release.tag_name, url: release.html_url, summary: release.body, published: release.published_at })
    }
    return items
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(body)) throw new Error('订阅不允许DTD或实体声明')
  const parser = new SaxesParser({ xmlns: false })
  const stack: string[] = []
  let root = '', entry: Record<string, string> | null = null, entryDepth = 0, field = ''
  parser.on('doctype', () => { throw new Error('订阅不允许DTD') })
  parser.on('error', error => { throw error })
  parser.on('opentag', tag => {
    const name = tag.name.toLowerCase().split(':').at(-1)!
    stack.push(name)
    if (stack.length === 1) root = name
    if (['item', 'entry'].includes(name) && !entry) { entry = {}; entryDepth = stack.length; return }
    if (!entry) return
    if (stack.length === entryDepth + 1) {
      field = name
      if (name === 'link' && typeof tag.attributes.href === 'string' && (!tag.attributes.rel || tag.attributes.rel === 'alternate')) entry.link = tag.attributes.href
    }
  })
  const addText = (value: string) => { if (entry && field) entry[field] = ((entry[field] || '') + value).slice(0, 20_000) }
  parser.on('text', addText); parser.on('cdata', addText)
  parser.on('closetag', () => {
    if (entry && stack.length === entryDepth) {
      append({ identity: entry.guid || entry.id, title: entry.title, url: entry.link || entry.url, summary: entry.description || entry.summary || entry.content || entry.encoded, published: entry.pubdate || entry.published || entry.updated })
      entry = null; field = ''
    } else if (entry && stack.length === entryDepth + 1) field = ''
    stack.pop()
  })
  parser.write(body).close()
  if (!['rss', 'feed', 'rdf'].includes(root)) throw new Error('不是RSS或Atom订阅')
  return items
}
