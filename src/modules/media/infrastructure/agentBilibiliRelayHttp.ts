import { lookup as dnsLookup } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import https from 'node:https'
import { isIP } from 'node:net'
import { isProxy } from 'node:util/types'
import type { AgentDiagnosticDetails } from '../../../contracts/agentDiagnostics.js'
import type { AgentMediaResourceContext } from '../../../contracts/agentMediaRelay.js'
import { agentErrorDetails, annotateAgentError } from '../../runtime/infrastructure/agentDiagnostics.js'
import { isPublicAddress } from '../../shared/infrastructure/publicAddress.js'

const failureMessage = 'B站媒体获取失败：来源、权限、网络或内容不符合要求'
export const bilibiliFailure = (cause?: unknown) => annotateAgentError(new Error(failureMessage), agentErrorDetails(cause) ?? {})
class BilibiliHttpFailure extends Error {
  constructor(readonly details: AgentDiagnosticDetails, readonly httpStatus?: number) { super(failureMessage) }
}
export function describeBilibiliHttpFailure(error: unknown): BilibiliHttpFailure | undefined {
  return !isProxy(error) && error instanceof BilibiliHttpFailure ? error : undefined
}
export type BilibiliRequestKind = 'share' | 'metadata' | 'video' | 'image'
export interface AgentBilibiliRequestPolicy { readonly maxBytes: number; readonly headers: Readonly<Record<string, string>> }
export interface AgentBilibiliResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly body: AsyncIterable<Uint8Array> | Uint8Array | string
  close?(): Promise<void> | void
}
export type AgentBilibiliRequest = (url: URL, address: LookupAddress, signal: AbortSignal, policy: AgentBilibiliRequestPolicy) => Promise<AgentBilibiliResponse>
export type AgentBilibiliLookup = (hostname: string, signal?: AbortSignal) => Promise<readonly LookupAddress[]>
export type BilibiliCleanupFailureCode = 'response_close_failed' | 'iterator_return_failed' | 'late_cleanup_failed' |
  'thumbnail_reader_close_failed' | 'thumbnail_file_close_failed' | 'thumbnail_directory_remove_failed' | 'thumbnail_artifact_release_failed'
export type BilibiliCleanupObserver = (code: BilibiliCleanupFailureCode) => unknown
/** Cleanup observers receive fixed metadata only and cannot interrupt remaining cleanup. */
export function reportBilibiliCleanupFailure(code: BilibiliCleanupFailureCode, observer?: BilibiliCleanupObserver): void {
  const terminal = () => { try { console.error(`[Agent] runtime/bilibili_provider_release failed ${code}`) } catch { /* No remaining writable observer. */ } }
  try { if (observer) { void Promise.resolve(observer(code)).catch(terminal); return } } catch { /* Fall back without exposing the observer's error. */ }
  terminal()
}
const monitoredContexts = new WeakSet<AgentMediaResourceContext>()
export function bilibiliGuard(context: AgentMediaResourceContext, timeoutMs: number, onCleanupFailure?: BilibiliCleanupObserver) {
  const cancel = new AbortController()
  let signal: AbortSignal
  try { if (!(context.signal instanceof AbortSignal) || typeof context.isCurrent !== 'function' || context.ensureCurrent !== undefined && typeof context.ensureCurrent !== 'function') throw bilibiliFailure(); signal = AbortSignal.any([context.signal, cancel.signal]) }
  catch { throw bilibiliFailure() }
  const check = () => { try { if (signal.aborted || context.isCurrent() !== true) throw bilibiliFailure() } catch { throw bilibiliFailure() } }
  const timer = setTimeout(() => cancel.abort(new DOMException('B 站请求超时', 'TimeoutError')), timeoutMs); timer.unref()
  // Nested requests inherit the turn's live monitor and keep their own deadlines.
  // An explicit checkpoint always runs a fresh authorization check.
  const inheritsMonitor = monitoredContexts.has(context)
  let sourceChecks = 0
  const ensureCurrent = context.ensureCurrent && (inheritsMonitor ? () => context.ensureCurrent!() : async () => {
    sourceChecks++
    try { await context.ensureCurrent!() } finally { sourceChecks-- }
  })
  const watcher = inheritsMonitor ? undefined : setInterval(() => {
    try {
      check()
      if (ensureCurrent && sourceChecks === 0) void ensureCurrent().catch(() => cancel.abort())
    } catch { cancel.abort() }
  }, 20).unref()
  const guardedContext = Object.freeze({ signal, isCurrent: () => { try { check(); return true } catch { return false } },
    ...(ensureCurrent ? { ensureCurrent } : {}) })
  monitoredContexts.add(guardedContext)
  const wait = <T>(operation: Promise<T>, late?: (value: T) => unknown): Promise<T> => new Promise((resolve, reject) => {
    let settled = false
    const abort = () => { settled = true; signal.removeEventListener('abort', abort); reject(bilibiliFailure()) }
    operation.then(value => {
      signal.removeEventListener('abort', abort)
      try { if (settled) throw bilibiliFailure(); check(); settled = true; resolve(value) }
      catch { if (late) void Promise.resolve().then(() => late(value)).catch(() => reportBilibiliCleanupFailure('late_cleanup_failed', onCleanupFailure)); reject(bilibiliFailure()) }
    }, error => { settled = true; signal.removeEventListener('abort', abort); reject(bilibiliFailure(error)) })
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
  })
  return { signal, check, wait, async ensure() { check(); if (ensureCurrent) await wait(Promise.resolve().then(ensureCurrent)); check() }, context: guardedContext,
    close() { clearTimeout(timer); if (watcher) clearInterval(watcher); cancel.abort() } }
}
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u
const sharePages = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'])
const imageHost = (host: string) => host.endsWith('.hdslb.com')
const mediaHost = (host: string) => imageHost(host) || host.endsWith('.bilivideo.com') || host.endsWith('.bilivideo.cn') || host === 'upos-hz-mirrorakam.akamaized.net'
export function bilibiliOfficialUrl(input: string, kind: BilibiliRequestKind): URL {
  if (typeof input !== 'string' || !input || input.length > 8192 || /[\s\\\u0000-\u001f\u007f]/u.test(input) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(input)) throw bilibiliFailure()
  const raw = input.startsWith('//') ? `https:${input}` : input
  const authority = /^https?:\/\/([^/?#]+)/iu.exec(raw)?.[1]
  if (!authority || authority.includes(':') || authority.includes('@') || /(?:^|\/)\.{1,2}(?:\/|[?#]|$)/u.test(raw) || /%(?:2e|2f|5c)/iu.test(raw.split('?')[0]!)) throw bilibiliFailure()
  const url = new URL(raw), host = url.hostname.toLowerCase()
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || url.hash || isIP(host) || !host.split('.').every(part => label.test(part))) throw bilibiliFailure()
  const allowed = kind === 'metadata' ? host === 'api.bilibili.com' && /^\/(?:x\/frontend\/finger\/spi|x\/web-interface\/view|x\/web-interface\/search\/type|x\/player\/playurl|pgc\/view\/web\/season|pgc\/player\/web\/playurl)$/u.test(url.pathname)
    : kind === 'share' ? host === 'b23.tv' && /^\/[A-Za-z0-9_-]{1,128}\/?$/u.test(url.pathname) || sharePages.has(host) && /^\/(?:video\/BV[0-9A-Za-z]{8,16}|bangumi\/play\/ep[1-9]\d{0,19})\/?$/iu.test(url.pathname)
      : kind === 'video' ? mediaHost(host) : imageHost(host)
  if (!allowed) throw bilibiliFailure()
  if (kind === 'metadata' && url.pathname === '/x/web-interface/search/type') {
    const keys = [...url.searchParams.keys()], keyword = url.searchParams.get('keyword')
    if (keys.length !== 4 || new Set(keys).size !== 4 || keys.some(key => !['keyword', 'search_type', 'order', 'page'].includes(key)) ||
      keyword === null || !keyword.trim() || Array.from(keyword).length > 200 || /[\u0000-\u001f\u007f]/u.test(keyword) ||
      url.searchParams.get('search_type') !== 'video' || url.searchParams.get('order') !== 'totalrank' || url.searchParams.get('page') !== '1') throw bilibiliFailure()
  }
  url.protocol = 'https:'
  return url
}
export const nativeAgentBilibiliRequest: AgentBilibiliRequest = (url, address, signal, policy) => new Promise((resolve, reject) => {
  const request = https.request(url, { method: 'GET', agent: false, rejectUnauthorized: true, signal, family: address.family, maxHeaderSize: 16_384,
    headers: { ...policy.headers, 'Accept-Encoding': 'identity' },
    lookup: (_host, _options, callback) => callback(null, address.address, address.family) }, response => {
    response.on('error', () => {})
    resolve({ status: response.statusCode ?? 0, headers: { 'content-type': response.headers['content-type'], 'content-length': response.headers['content-length'],
      'content-encoding': response.headers['content-encoding'], location: response.headers.location }, body: response,
      close() { response.destroy(); request.destroy() } })
  })
  request.once('error', error => reject(bilibiliFailure(error))); request.end()
})

/** Host opt-in for networks whose system resolver returns synthetic proxy addresses. */
export const lookupBilibiliViaAliDns: AgentBilibiliLookup = async (host, signal) => {
  if (!(host === 'b23.tv' || host === 'api.bilibili.com' || sharePages.has(host) || mediaHost(host)) ||
      host.length > 253 || !host.split('.').every(part => label.test(part))) throw bilibiliFailure()
  const address = '223.5.5.5', url = new URL(`https://${address}/resolve`)
  url.searchParams.set('name', host)
  url.searchParams.set('type', '1')
  const timeout = AbortSignal.timeout(5_000), maxBytes = 32 * 1024
  const response = await nativeAgentBilibiliRequest(url, { address, family: 4 }, signal ? AbortSignal.any([signal, timeout]) : timeout,
    { maxBytes, headers: { Accept: 'application/dns-json' } })
  try {
    if (response.status !== 200 || response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') throw bilibiliFailure()
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body) {
      if (!(chunk instanceof Uint8Array) || (size += chunk.byteLength) > maxBytes) throw bilibiliFailure()
      chunks.push(chunk)
    }
    const reply = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as { Status?: number; TC?: boolean; Answer?: { type?: number; data?: unknown }[] } | null
    if (reply?.Status !== 0 || reply.TC === true || !Array.isArray(reply.Answer) || reply.Answer.length > 64) throw bilibiliFailure()
    // createBilibiliHttp validates every answer before pinning the actual connection.
    return reply.Answer.flatMap(answer => answer?.type === 1 ? [{ address: typeof answer.data === 'string' ? answer.data : '', family: 4 }] : [])
  } finally { await response.close?.() }
}

export function createBilibiliHttp(options: { lookup?: AgentBilibiliLookup; request?: AgentBilibiliRequest; allows(value: string): boolean; onCleanupFailure?: BilibiliCleanupObserver }) {
  const closeResponse = async (response: AgentBilibiliResponse) => { try { await response.close?.() } catch { reportBilibiliCleanupFailure('response_close_failed', options.onCleanupFailure) } }
  return async (input: string, kind: BilibiliRequestKind, guard: ReturnType<typeof bilibiliGuard>, maxBytes: number, cookie = '') => {
    let step = 'bilibili_url', stepStarted = performance.now(), dispatched = false, status: number | undefined
    const advance = (next: string) => { step = next; stepStarted = performance.now() }
    const invalid = (error?: unknown, cause = agentErrorDetails(error)?.cause, limit?: number) =>
      new BilibiliHttpFailure({ step, stepMs: Math.round(performance.now() - stepStarted), dispatched, ...(cause ? { cause } : {}),
        ...(limit === undefined ? {} : { limit }),
      }, status)
    const preserve = (error: unknown) => {
      const cause = guard.signal.reason instanceof DOMException && guard.signal.reason.name === 'TimeoutError' ? 'bilibili_http_timeout'
        : agentErrorDetails(error)?.cause ?? (step === 'bilibili_dns' ? 'dns_lookup_failed'
          : step === 'response_headers' && status === undefined ? 'provider_transport_error' : undefined)
      return describeBilibiliHttpFailure(error) ?? invalid(error, cause)
    }
    let url: URL
    try { url = bilibiliOfficialUrl(input, kind) } catch { throw invalid(undefined, 'bilibili_url_invalid') }
    for (let hop = 0; hop <= 4; hop++) {
      const headers = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.bilibili.com/', Accept: kind === 'metadata' ? 'application/json' : kind === 'image' ? 'image/*' : '*/*',
        ...(cookie && (kind === 'metadata' || kind === 'video') ? { Cookie: cookie } : {}) }
      let response: AgentBilibiliResponse
      status = undefined; dispatched = false
      try {
        advance('bilibili_authorization')
        if (!options.allows(url.href)) throw invalid(undefined, 'bilibili_url_invalid')
        await guard.ensure()
        advance('bilibili_dns')
        const addresses = await guard.wait(options.lookup ? options.lookup(url.hostname, guard.signal) : dnsLookup(url.hostname, { all: true, verbatim: true }))
        if (!Array.isArray(addresses) || !addresses.length || addresses.length > 32 ||
            addresses.some(address => !address || isIP(address.address) !== address.family || !isPublicAddress(address.address))) {
          throw invalid(undefined, 'bilibili_dns_invalid')
        }
        advance('bilibili_authorization')
        await guard.ensure()
        advance('response_headers')
        dispatched = true
        response = await guard.wait((options.request ?? nativeAgentBilibiliRequest)(url, addresses[0]!, guard.signal, { maxBytes, headers }), closeResponse)
      } catch (error) { throw preserve(error) }
      let closed = false
      const close = async () => { if (closed) return; closed = true; await closeResponse(response) }
      try {
        if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599) status = response.status
        advance('bilibili_authorization')
        await guard.ensure()
        advance('response_headers')
        if (status === undefined) throw invalid(undefined, 'bilibili_status_invalid')
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.location
          if (hop === 4 || typeof location !== 'string' || !options.allows(location)) throw invalid(undefined, 'bilibili_redirect_invalid')
          const rawAuthority = /^(?:https?:)?\/\/([^/?#]+)/iu.exec(location)?.[1]
          if (rawAuthority && (rawAuthority.includes(':') || rawAuthority.includes('@'))) throw invalid(undefined, 'bilibili_redirect_invalid')
          const next = new URL(location, url)
          // Validate raw spelling as well as the resolved URL, before DNS or forwarding credentials.
          if (/[\\\s]/u.test(location) || /(?:^|\/)\.{1,2}(?:\/|[?#]|$)/u.test(location) || /%(?:2e|2f|5c)/iu.test(location.split('?')[0]!)) throw invalid(undefined, 'bilibili_redirect_invalid')
          try { url = bilibiliOfficialUrl(next.href, kind) } catch { throw invalid(undefined, 'bilibili_redirect_invalid') }
          await close(); continue
        }
        if (kind === 'share' && url.hostname !== 'b23.tv' && (response.status >= 200 && response.status < 300 || response.status === 412)) {
          return { url, mime: '', status, close, failure: () => undefined, chunks: (async function* () {})() }
        }
        if (response.status < 200 || response.status >= 300) throw invalid(undefined, 'http_error')
        if (response.headers['content-encoding'] && response.headers['content-encoding']!.toLowerCase() !== 'identity') {
          throw invalid(undefined, 'bilibili_encoding_invalid')
        }
        const length = response.headers['content-length']
        if (length !== undefined && (!/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length)))) throw invalid(undefined, 'bilibili_length_invalid')
        if (Number(length) > maxBytes) throw invalid(undefined, 'bilibili_size_limit', maxBytes)
        const body = response.body
        const iterable: AsyncIterable<Uint8Array> = typeof body === 'string' || body instanceof Uint8Array
          ? (async function* () { yield typeof body === 'string' ? Buffer.from(body) : body })() : body
        if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') throw invalid(undefined, 'bilibili_body_invalid')
        let consumed = false, bodyFailure: BilibiliHttpFailure | undefined
        return { url, mime: (response.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase(), status, close, failure: () => bodyFailure,
          chunks: (async function* () {
            if (consumed) throw bilibiliFailure(); consumed = true
            let size = 0
            const iterator = iterable[Symbol.asyncIterator]()
            try {
              advance('bilibili_authorization')
              await guard.ensure()
              advance('response_body')
              // The enclosing monitor checks asynchronous authorization.
              // Keep the per-chunk check local while draining native I/O.
              while (true) {
                guard.check(); const next = await guard.wait(Promise.resolve().then(() => iterator.next()))
                if (next.done) break
                if (!(next.value instanceof Uint8Array)) throw invalid(undefined, 'bilibili_body_invalid')
                size += next.value.byteLength
                if (size > maxBytes) throw invalid(undefined, 'bilibili_size_limit', maxBytes)
                for (let at = 0; at < next.value.byteLength; at += 1024 * 1024) {
                  guard.check(); yield Buffer.from(next.value.subarray(at, at + 1024 * 1024))
                }
              }
              if (!size || length !== undefined && Number(length) !== size) throw invalid(undefined, 'bilibili_length_mismatch')
              advance('bilibili_authorization')
              await guard.ensure()
            } catch (error) { bodyFailure = preserve(error); throw bodyFailure }
            finally {
              try { const returned = iterator.return?.(); if (returned) void Promise.resolve(returned).catch(() => reportBilibiliCleanupFailure('iterator_return_failed', options.onCleanupFailure)) }
              catch { reportBilibiliCleanupFailure('iterator_return_failed', options.onCleanupFailure) }
              await close()
            }
          })() }
      } catch (error) { await close(); throw preserve(error) }
    }
    throw bilibiliFailure()
  }
}
