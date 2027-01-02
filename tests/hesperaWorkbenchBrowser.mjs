import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer'
import { jargonPattern, scanVisibleDom } from '../scripts/check-jargon.mjs'

const backend = resolve(process.env.SHILOH_BROWSER_BACKEND || 'dist/backend/bootstrap')
const frontendDir = resolve(process.env.SHILOH_BROWSER_FRONTEND || 'console/frontend/dist')
const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync)
assert.ok(executablePath, 'Set PUPPETEER_EXECUTABLE_PATH to a local Chrome binary')
const { initializeStandardHost, openStandardHost, readStandardConfig } =
  await import(pathToFileURL(join(backend, 'standaloneStandardHost.js')).href)
const temp = mkdtempSync(resolve('.build-hespera-browser-'))
const controller = new AbortController()
const test = name => '[data-testid="' + name + '"]'
const errors = new Set()
let checks = 0
let browser
let host
let stage = 'setup'
try {
  const file = join(temp, 'standard.sqlite')
  initializeStandardHost(file)
  const devices = join(temp, 'devices.json')
  writeFileSync(devices, JSON.stringify({ devices: [{ deviceId: 'review-node', name: 'Review station', kind: 'HostAgent',
    tokenSha256: createHash('sha256').update(randomUUID()).digest('hex'),
    workspaces: [{ workspaceId: 'workspace', adapter: 'codex', profileId: 'review', sessionId: randomUUID() }],
  }] }), { mode: 0o600 })
  const config = readStandardConfig(file, { SHILOH_WORKFLOW_DEVICES_CONFIG: devices })
  config.console = { ...config.console, port: 0, frontendDir }
  host = await openStandardHost(config, { signal: controller.signal, onLost: () => controller.abort() })
  const origin = 'http://127.0.0.1:' + host.address.port
  const isolated = process.platform === 'win32' && !process.env.CI && process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1'
  browser = await puppeteer.launch({ headless: true, executablePath, userDataDir: join(temp, 'chrome'),
    args: [...(isolated ? ['--no-sandbox'] : []), '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-background-networking', '--disable-dev-shm-usage'] })
  const page = await browser.newPage()
  page.setDefaultTimeout(20000)
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) void request.continue().catch(() => {})
    else { errors.add('Unexpected non-local browser request'); void request.abort().catch(() => {}) }
  })
  page.on('pageerror', error => errors.add(stage + ' ' + error.message))
  page.on('response', response => {
    if (response.status() >= 500 || response.status() === 429) {
      errors.add(stage + ' ' + response.status() + ' ' + new URL(response.url()).pathname)
    }
  })
  await page.goto(origin + '/#/workspace', { waitUntil: 'domcontentloaded' })
  const session = await page.evaluate(async password => {
    const send = async (route, input) => {
      const response = await fetch('/api/' + route, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input) })
      if (!response.ok) throw Error(route + ' ' + response.status)
      return response.json()
    }
    await send('auth/setup', { username: 'BrowserOwner', password })
    const data = await send('workspace-sessions', { action: 'session', personaId: 'default', title: 'Review' })
    return data.sessions.find(row => row.title === 'Review').sessionId
  }, 'Owner-' + randomUUID())

  async function check(name, selector, locale, theme, width) {
    stage = [locale, theme, width, name].join(' ')
    await page.waitForSelector(selector, { visible: true })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const view = await page.evaluate(() => {
      const html = document.documentElement
      const overflow = [...document.querySelectorAll('html, body, .workspace-content, .workspace-topbar, .wb-drawer, .wb-drawer-body')]
        .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
        .map(node => [node.className || node.tagName, node.clientWidth, node.scrollWidth])
      const recent = document.querySelector('.recent-visits')
      const translations = [...document.querySelectorAll('main, .wb-drawer')].filter(node => node.clientWidth)
        .flatMap(node => node.innerText.match(/[一-鿿]+/gu) ?? [])
      return { overflow, translations, lang: html.lang, theme: html.dataset.theme,
        recent: !!recent?.clientWidth, count: recent?.querySelectorAll('li').length ?? 0 }
    })
    assert.equal(view.lang, locale)
    assert.equal(view.theme, theme)
    assert.ok(view.count <= 6)
    if (width <= 768) assert.equal(view.recent, false)
    if (view.overflow.length) errors.add(stage + ' overflow ' + JSON.stringify(view.overflow))
    if (locale === 'en-US' && view.translations.length) errors.add(stage + ' untranslated ' + [...new Set(view.translations)].slice(0, 12).join(','))
    for (const item of await page.evaluate(scanVisibleDom, jargonPattern)) errors.add(stage + ' visible ' + item.term)
    checks++
  }

  for (const locale of ['en-US', 'zh-CN']) for (const theme of ['light', 'dark']) {
    await page.evaluate((lang, mode) => {
      localStorage.setItem('shiloh-ui-locale', lang)
      localStorage.setItem('shiloh-ui-theme', mode)
      window.location.hash = '/workspace'
    }, locale, theme)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector(test('workbench-workflow-draft'))
    for (const width of [320, 768, 1440]) {
      await page.setViewport({ width, height: 940 })
      const verify = (name, selector) => check(name, selector, locale, theme, width)
      for (const [route, selector] of [
        ['/workspace?session=' + encodeURIComponent(session), test('workspace-readiness')],
        ['/projects', '#project-tab-repositories[aria-selected=true]'],
        ['/tasks?view=commitments', '.commitment-toolbar'],
        ['/tasks?view=business', test('business-tasks-view')],
        ['/channels', '#platform-connections-heading'],
        ['/channels?tab=qq-kernel', '#qq-kernel-title'],
        ['/channels?tab=governance', '.governance-status'],
        ['/personas', '.persona-summary'],
        ['/personas?tab=catalog', '.persona-page .persona-summary'],
        ['/personas?tab=vibe', '.vibe-panel'],
        ['/memory', '.memory-panel'],
        ['/devices/access', '#device-nodes-title'],
        ['/devices', test('device-open-details')],
        ['/models', test('model-slot-textTriggerModel')],
      ]) {
        stage = [locale, theme, width, route].join(' ')
        if (route.includes('?tab=')) {
          const index = ['qq-kernel', 'catalog'].includes(route.split('=')[1]) ? 1 : 2
          await page.$$eval('.workbench-tab-label', (buttons, index) => buttons[index].click(), index)
          await page.waitForFunction(route => location.hash === '#' + route, {}, route)
        } else await page.evaluate(hash => { location.hash = hash }, route)
        await page.waitForFunction(path => document.querySelector('main')?.dataset.domain?.split('?')[0] === path,
          {}, route.split('?')[0])
        await verify(route, selector)
        if (route.startsWith('/workspace?')) {
          const href = await page.$eval(test('workspace-attachments'), link => link.getAttribute('href'))
          assert.equal(href, '#/workspace/chat?session=' + session)
        }
        if (route === '/devices') {
          await page.click(test('device-open-details'))
          await verify('device details', test('device-detail-drawer'))
          await page.keyboard.press('Escape')
          await page.waitForSelector(test('device-detail-drawer'), { hidden: true })
        }
      }
      if (width === 1440) {
        await page.waitForSelector('.recent-visits li:nth-child(6)', { visible: true })
        await page.click('.recent-visit-close')
        await page.waitForFunction(() => document.querySelectorAll('.recent-visits li').length === 5)
      }
      const trigger = test('model-slot-textTriggerModel')
      await page.click(trigger + ' .slot-empty-foot [data-tone="brand"]')
      const drawer = test('pool-slot-guide-drawer')
      await verify('new slot', drawer)
      if (locale === 'en-US' && theme === 'light' && width === 320) {
        await page.type(drawer + ' [name="baseUrl"]', 'https://provider.invalid/v1')
        await page.type(drawer + ' [name="model"]', 'fixture')
        const secret = randomUUID()
        await page.type(drawer + ' [name="apiKey"]', secret)
        await page.click(drawer + ' [type="submit"]')
        await verify('saved slot', trigger + ' ' + test('pool-channel-card'))
        assert.equal(await page.evaluate(key => document.body.innerText.includes(key), secret), false)
        await page.click(trigger + ' .slot-channel-model')
        await verify('channel details', test('managed-channel'))
        await page.click(test('managed-channel') + ' .wb-ghost-btn')
        await page.click(test('managed-channel') + ' .domain-button[data-tone="err"]')
        await page.waitForSelector(trigger + ' .slot-empty-foot', { visible: true })
      } else {
        await page.keyboard.press('Escape')
        await page.waitForSelector(drawer, { hidden: true })
      }
      await page.$$eval('.wb-tabs button', tabs => tabs.find(tab => tab.innerText.includes('CLI')).click())
      await verify('CLI', test('pool-cli-inventory'))
      await page.click(test('pool-cli-registrations') + ' .wb-section-head button')
      const cliForm = test('pool-cli-register-form')
      await verify('CLI form', cliForm)
      if (locale === 'en-US' && theme === 'light' && width === 320) {
        const binding = await page.$eval(cliForm + ' optgroup option', option => option.value)
        await page.select(cliForm + ' select', binding)
        assert.equal(await page.$eval(cliForm + ' [name="enabled"]', input => input.disabled && !input.checked), true)
        await page.click(cliForm + ' [type="submit"]')
        await verify('CLI registration', test('pool-cli-channel'))
        await page.click(test('pool-cli-channel') + ' button[data-tone="err"]')
        await page.click(test('pool-cli-remove-confirmation') + ' [data-tone="err"]')
        await page.waitForSelector(test('pool-cli-channel'), { hidden: true })
      }
      await page.click(test('pool-cli-inventory') + ' .wb-ghost-btn')
      await verify('CLI guide', test('pool-cli-guide-drawer') + '[open]')
      await page.keyboard.press('Escape')
      console.log(locale, theme, width, 'checked', checks, 'issues', errors.size)
    }
  }
  assert.deepEqual([...errors], [])
  console.log('Hespera browser checks passed:', checks)
} catch (error) {
  console.error('Stage', stage, [...errors].slice(0, 15))
  throw error
} finally {
  await browser?.close()
  await host?.close()
  controller.abort()
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
}
