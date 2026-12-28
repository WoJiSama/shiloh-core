import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import puppeteer from 'puppeteer'

const server = createServer((req, res) => {
  const pathname = req.url === '/' ? '/index.html' : req.url
  if (!/^\/(?:index\.html|assets\/[\w-]+\.(?:js|css))$/u.test(pathname)) {
    res.writeHead(404).end()
    return
  }
  res.setHeader('Content-Type', { html: 'text/html', css: 'text/css', js: 'text/javascript' }[pathname.split('.').at(-1)])
  res.end(readFileSync(new URL('./ui/dist' + pathname, import.meta.url)))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: true,
    args: process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1' ? ['--no-sandbox','--disable-gpu'] : [],
  })
  for (const [width, height, theme] of [[360,450,'dark'],[430,620,'light'],[780,800,'dark']]) {
    const context = await browser.createBrowserContext()
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (new URL(request.url()).origin === origin) return request.continue()
      errors.push('external request')
      return request.abort()
    })
    await page.setViewport({ width, height })
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    if (width !== 360) {
      await page.evaluateOnNewDocument(() => {
        const calls = []
        const state = {
          enabled: false, publicEnabled: false, publicEndpoint: '', phase: 'disabled',
          maxBytes: 2 * 1024 ** 3, received: 1,
          peers: [
            { deviceId: 'native-id-1', name: '工作电脑', online: true, route: 'lan', rttMs: 12 },
            { deviceId: 'native-id-2', name: '旅行笔记本', online: false, route: 'hub' },
          ],
        }
        window.nativeCalls = calls
        window.__TAURI__ = {
          core: { invoke: async (command, args) => {
            calls.push([command, args])
            switch (command) {
              case 'desktop_state': return { phase: 'approved', connected: true, deviceId: 'native-id-self' }
              case 'direct_state': return { ...state }
              case 'direct_configure':
                Object.assign(state, args, { phase: 'ready' })
                return { ...state }
              case 'direct_send':
              case 'direct_send_text':
                state.phase = 'sent'
                return { ...state }
              case 'direct_open_received': return
              default: throw new Error('Unexpected IPC')
            }
          } },
          event: { listen: async () => () => {} },
        }
      })
    }
    await page.goto(origin)
    await page.waitForSelector('.tabs button')
    for (const tab of [1,2,3,4]) {
      await page.click('.tabs button:nth-child(' + tab + ')')
      if (tab === 2) {
        await page.click('.panel input[type=checkbox]')
        await page.type('textarea:not([readonly])','{"local":42}')
        await page.click('button[type=submit]')
        assert.deepEqual(JSON.parse(await page.$eval('textarea[readonly]', el => el.value)), { local: 42 })
      }
      if (tab === 3 && width === 360) {
        assert.match(await page.$eval('.transfer', el => el.innerText), /请在桌面应用中/)
      }
      if (tab === 3 && width !== 360) {
        await page.waitForSelector('.transfer-peer')
        const content = await page.$eval('.transfer', el => el.innerText)
        assert.match(content, /局域网 · RTT 12 ms/)
        assert.match(content, /离线 · Hub 中转/)
        assert.doesNotMatch(content, /native-id-/)
        await page.click('.transfer-peer:last-child button:first-child')
        await page.waitForFunction(() => document.querySelector('.transfer-status').textContent === '已发送')
        await page.click('.transfer-peer:first-child button:last-child')
        await page.waitForFunction(() => document.querySelector('.transfer-status').textContent === '已发送')
        await page.click('.transfer-received button')
        await page.click('.transfer-config input[type=checkbox]')
        await page.click('.transfer-config label:nth-of-type(2) input')
        assert.equal(await page.$eval('.transfer-config button', el => el.disabled), true)
        await page.type('.transfer-endpoint input', '[2001:db8::2]:45200')
        await page.click('.transfer-config button')
        await page.waitForFunction(() => document.querySelector('.transfer-status').textContent === '已保存此设备的接收设置。')
        await page.click('.transfer-routes summary')
        const routeDetails = await page.$eval('.transfer-routes', el => el.innerText)
        assert.match(routeDetails, /TLS.+普通文件.+50 MiB.+7 天/)
        assert.match(routeDetails, /1 MiB.+256 KiB.+UTF-8.+\.bin/)
        const calls = await page.evaluate(() => window.nativeCalls)
        assert.deepEqual(calls.find(([command]) => command === 'direct_send'), ['direct_send', { toDeviceId: 'native-id-2' }])
        assert.deepEqual(calls.find(([command]) => command === 'direct_send_text'), ['direct_send_text', { toDeviceId: 'native-id-1' }])
        assert.deepEqual(calls.find(([command]) => command === 'direct_configure'), ['direct_configure', {
          enabled: true, publicEnabled: true, publicEndpoint: '[2001:db8::2]:45200',
        }])
        assert.ok(calls.some(([command]) => command === 'direct_open_received'))
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    assert.deepEqual(errors, [])
    console.log('passed', width, height, theme)
    await context.close()
  }
} finally {
  await browser?.close()
  server.close()
}
