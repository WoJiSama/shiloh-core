import type { HTTPRequest } from 'puppeteer'
import pLimit from 'p-limit'
import type { AgentMediaResourceContext } from '../../../../../packages/plugin-sdk/contracts/agentMediaRelay.js'
import {
  douyinBrowserCsp, douyinPageCookie, isolateDouyinPage, openAgentDouyinBrowserSession, setDouyinPageCookies,
} from './agentDouyinRelayBrowser.js'
import type { AgentDouyinBrowserInput, AgentDouyinBrowserRead } from './agentDouyinRelayBrowser.js'
import {
  douyinGuard, douyinOfficialUrl, douyinPlayerAuthorizationBody, douyinPlayerOrigin, douyinPlayerPageUrl, douyinPlayerRoute,
} from './agentDouyinRelayHttp.js'
import { douyinMetadata, hasDouyinMedia } from './agentDouyinRelayMetadata.js'
import type { AgentDouyinResolvedMedia } from './agentDouyinRelayMetadata.js'

export const DOUYIN_PUBLIC_PLAYER_MS = 8_000
const maxRequests = 20
const maxAssetRequests = maxRequests - 3
const maxBytes = 8 * 1024 * 1024
type PlayerResult = AgentDouyinResolvedMedia | 'denied' | undefined

/** Use the official player only after its own authorization response permits this work. */
export async function readDouyinPublicPlayer(input: AgentDouyinBrowserInput, context: AgentMediaResourceContext,
  read: AgentDouyinBrowserRead): Promise<PlayerResult> {
  const guard = douyinGuard(context, DOUYIN_PUBLIC_PLAYER_MS)
  let session: Awaited<ReturnType<typeof openAgentDouyinBrowserSession>> | undefined
  const requests = new Set<Promise<void>>()
  const runRequest = pLimit(4)
  try {
    const pageUrl = douyinPlayerPageUrl(input.id)
    session = await openAgentDouyinBrowserSession(guard, input.directory)
    const page = await guard.wait(session.browser.newPage(), late => late.close())
    await isolateDouyinPage(page, guard, false)
    let assetCount = 0, requestCount = 0, bytes = 0
    let requestedAuthorization = false, authorized = false
    let metadata: AgentDouyinResolvedMedia | undefined
    let finish!: (value: PlayerResult) => void
    const result = new Promise<PlayerResult>(resolve => { finish = resolve })
    const finishWithMedia = () => {
      if (authorized && hasDouyinMedia(metadata) && page.url() === pageUrl) finish(metadata)
    }
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) finishWithMedia() })

    async function fulfill(request: HTTPRequest) {
      const url = douyinOfficialUrl(request.url(), 'player')
      const route = douyinPlayerRoute(url, input.id)
      const type = request.resourceType()
      const api = type === 'xhr' || type === 'fetch'
      if (!route || request.frame() !== page.mainFrame() ||
          (route === 'document' ? type !== 'document' || !request.isNavigationRequest() : request.isNavigationRequest()) ||
          (route === 'asset' && type !== 'script' && type !== 'stylesheet') ||
          ((route === 'authorization' || route === 'detail') && (!api || page.url() !== pageUrl)) ||
          request.method() !== (route === 'authorization' ? 'POST' : 'GET') ||
          requestCount >= maxRequests || route === 'asset' && assetCount >= maxAssetRequests) {
        await request.abort('blockedbyclient')
        return
      }
      if (route === 'authorization' && (requestedAuthorization || !/^application\/json(?:\s*;|$)/iu.test(request.headers()['content-type'] ?? ''))) {
        await request.abort('blockedbyclient')
        return
      }
      const authorizationBody = route === 'authorization' ? douyinPlayerAuthorizationBody(request.postData(), input.id) : undefined
      requestCount++
      if (route === 'asset') assetCount++
      if (route === 'authorization') requestedAuthorization = true
      await runRequest(async () => {
        await guard.ensure()
        if (bytes >= maxBytes) throw new Error('Douyin player response limit')
        const cookie = await douyinPageCookie(page, url, guard)
        const player = { id: input.id, headers: request.headers() }
        const response = await read(url.href, 'player', guard, 2 * 1024 * 1024, {
          cookie, player: { ...player, ...(authorizationBody === undefined ? {} : { authorizationBody }) },
        })
        const chunks: Buffer[] = []
        try {
          for await (const chunk of response.chunks) {
            bytes += chunk.byteLength
            if (bytes > maxBytes) { guard.close(); throw new Error('Douyin player response limit') }
            chunks.push(Buffer.from(chunk))
          }
        } finally { await response.close() }
        const body = Buffer.concat(chunks)
        await setDouyinPageCookies(page, url, response.setCookies, guard)
        if ((route === 'authorization' || route === 'detail') && response.mime === 'application/json') {
          const data = JSON.parse(body.toString('utf8'))
          if (route === 'authorization') {
            authorized = data?.auth_result === true
            if (data?.auth_result === false) finish('denied')
          } else if (data?.status_code === 0 && data.aweme_detail?.aweme_id === input.id) {
            const candidate = douyinMetadata(data.aweme_detail, input.id, 'video')
            if (candidate?.kind === 'video' && hasDouyinMedia(candidate)) metadata = candidate
          }
          finishWithMedia()
        }
        await guard.ensure()
        await request.respond({ status: 200, body, contentType: response.contentType || response.mime || 'application/octet-stream',
          headers: { 'Access-Control-Allow-Origin': douyinPlayerOrigin, 'Content-Security-Policy': douyinBrowserCsp } })
      })
    }
    page.on('request', request => {
      const task = fulfill(request).catch(async () => {
        await request.abort('blockedbyclient').catch(() => {})
        if (request.isNavigationRequest()) finish(undefined)
      })
      requests.add(task)
      void task.finally(() => requests.delete(task)).catch(() => {})
    })
    void page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: DOUYIN_PUBLIC_PLAYER_MS }).catch(() => finish(undefined))
    return await guard.wait(result)
  } catch { return undefined }
  finally {
    guard.close()
    await session?.close().catch(() => {})
    await Promise.allSettled([...requests])
  }
}
