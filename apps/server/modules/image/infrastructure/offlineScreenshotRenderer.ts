import puppeteer from 'puppeteer'
import type { Browser, LaunchOptions, Page } from 'puppeteer'
import type { AgentToolContext } from '../../../../../packages/plugin-sdk/contracts/agentTool.js'
import { validateAgentToolImageBytes } from '../../../../../packages/plugin-sdk/modules/image/infrastructure/agentToolImage.js'

type RenderContext = Pick<AgentToolContext, 'signal' | 'isCurrent' | 'ensureCurrent'>

export interface OfflineScreenshotRendererOptions {
  readonly launch?: (options: LaunchOptions) => Promise<Browser>
  /** Includes launch, rendering and cleanup. Limited to five seconds. */
  readonly timeoutMs?: number
}

export function offlineScreenshotCsp(allowInlineImages = false): string {
  const images = allowInlineImages ? 'data:' : "'none'"
  return `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${images}; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`
}

export function createOfflineScreenshotRenderer<View>(options: OfflineScreenshotRendererOptions, {
  width, buildHtml, errors,
}: {
  readonly width: number
  readonly buildHtml: (view: View, ensureCurrent: () => Promise<void>) => string | Promise<string>
  readonly errors: {
    readonly timeoutLimit: string
    readonly canvasLimit: string
    readonly cancelled: () => Error
    readonly timedOut: () => Error
    readonly expired: () => Error
    readonly launch?: (cause: unknown) => Error
    readonly render?: (cause: unknown) => Error
  }
}) {
  const timeoutMs = options.timeoutMs ?? 5000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error(errors.timeoutLimit)
  const launch = options.launch ?? (config => puppeteer.launch(config))

  async function render(view: View, context: RenderContext): Promise<{ mime: string; base64: string }> {
    let browser: Browser | undefined
    let page: Page | undefined
    let closeBrowserPromise: Promise<void> | undefined
    let closePagePromise: Promise<void> | undefined
    let stoppedError: Error | undefined
    const started = Date.now()
    const remaining = () => Math.max(1, timeoutMs - (Date.now() - started))

    function closePage() {
      if (page && !closePagePromise) {
        const ownedPage = page
        closePagePromise = Promise.resolve().then(() => ownedPage.close()).catch(() => {})
      }
      return closePagePromise
    }

    function closeBrowser() {
      if (browser && !closeBrowserPromise) {
        const ownedBrowser = browser
        // A stalled DevTools close must not leave a Chromium process behind.
        const kill = () => {
          try { ownedBrowser.process()?.kill('SIGKILL') } catch { /* Already closed or injected launcher has no process. */ }
        }
        const forceClose = setTimeout(kill, 250)
        forceClose.unref()
        closeBrowserPromise = Promise.resolve().then(() => ownedBrowser.close()).catch(kill).finally(() => clearTimeout(forceClose))
      }
      return closeBrowserPromise
    }

    const cleanup = () => Promise.all([closePage(), closeBrowser()]).then(() => {})
    let rejectStopped!: (reason: Error) => void
    const stopped = new Promise<never>((_, reject) => { rejectStopped = reject })
    function stop(error: Error) {
      if (stoppedError) return
      stoppedError = error
      rejectStopped(error)
      void cleanup()
    }

    const onAbort = () => stop(errors.cancelled())
    const timer = setTimeout(() => stop(errors.timedOut()), timeoutMs)
    context.signal.addEventListener('abort', onAbort, { once: true })

    function checkCurrent() {
      if (stoppedError) throw stoppedError
      if (context.signal.aborted || !context.isCurrent()) throw errors.expired()
    }

    async function ensureCurrent() {
      checkCurrent()
      await context.ensureCurrent?.()
      checkCurrent()
    }

    // The browser and page may arrive after cancellation has already started cleanup.
    function checkAcquiredResource() {
      if (stoppedError) {
        void cleanup()
        throw stoppedError
      }
    }

    async function work() {
      const content = buildHtml(view, ensureCurrent)
      const html = typeof content === 'string' ? content : await content
      await ensureCurrent()
      try {
        browser = await launch({ headless: true, timeout: remaining(), protocolTimeout: timeoutMs, args: [
          '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync',
          '--metrics-recording-only', '--no-first-run', '--no-default-browser-check', '--disable-breakpad', '--disable-extensions',
        ] })
      } catch (cause) {
        throw errors.launch ? errors.launch(cause) : cause
      }
      checkAcquiredResource()
      await ensureCurrent()
      page = await browser.newPage()
      checkAcquiredResource()
      checkCurrent()
      page.setDefaultTimeout(remaining())
      page.setDefaultNavigationTimeout(remaining())
      await page.setJavaScriptEnabled(false)
      checkCurrent()
      await page.setBypassServiceWorker(true)
      checkCurrent()
      await page.setRequestInterception(true)
      page.on('request', request => { void request.abort('blockedbyclient').catch(() => {}) })
      checkCurrent()
      await page.setOfflineMode(true)
      checkCurrent()
      await page.setViewport({ width, height: 900, deviceScaleFactor: 1 })
      await ensureCurrent()
      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: remaining() })
      checkCurrent()
      const height = await page.evaluate(() => Math.ceil(Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)))
      checkCurrent()
      if (!Number.isInteger(height) || height < 1 || height > 8192) throw new Error(errors.canvasLimit)
      const bytes = await page.screenshot({ type: 'png', encoding: 'binary', captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height }, omitBackground: false })
      await ensureCurrent()
      return validateAgentToolImageBytes(bytes, 'image/png')
    }

    try {
      const image = await Promise.race([work(), stopped])
      await Promise.race([cleanup(), stopped])
      checkCurrent()
      return image
    } catch (cause) {
      throw errors.render ? errors.render(cause) : cause
    } finally {
      clearTimeout(timer)
      context.signal.removeEventListener('abort', onAbort)
      void cleanup()
    }
  }

  return { render }
}
