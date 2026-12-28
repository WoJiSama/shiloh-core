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
    await page.goto(origin)
    await page.waitForSelector('.tabs button')
    for (const tab of [1,2,3]) {
      await page.click('.tabs button:nth-child(' + tab + ')')
      if (tab === 2) {
        await page.click('.panel input[type=checkbox]')
        await page.type('textarea:not([readonly])','{"local":42}')
        await page.click('button[type=submit]')
        assert.deepEqual(JSON.parse(await page.$eval('textarea[readonly]', el => el.value)), { local: 42 })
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
