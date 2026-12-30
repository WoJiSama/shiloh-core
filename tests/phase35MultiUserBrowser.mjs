import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../dist/backend/bootstrap/standaloneStandardHost.js'

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync)
assert.ok(executablePath, 'Set PUPPETEER_EXECUTABLE_PATH to a local browser')
const dir = mkdtempSync(resolve('.build-user-browser-'))
const stop = new AbortController()
const errors = []
let browser
let host
async function pageFor(context, url) {
  const page = await context.newPage()
  await page.setViewport({ width: 1440, height: 1000 })
  await page.setRequestInterception(true)
  page.on('request', request => {
    const destination = new URL(request.url())
    if (destination.origin === new URL(url).origin || ['data:', 'blob:'].includes(destination.protocol)) void request.continue()
    else { errors.push('Unexpected non-local request'); void request.abort() }
  })
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  return page
}
async function submit(page, username, action) {
  const name = await page.waitForSelector('.auth-card input:not([type=password])', { visible: true })
  await name.type(username)
  const secret = randomUUID()
  const passwords = (await page.$$('.auth-card input[type=password]')).slice(-2)
  assert.equal(passwords.length, 2)
  for (const field of passwords) await field.type(secret)
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/' + action)
  await page.click('.auth-card button[type=submit]')
  assert.equal((await response).status(), 200)
  await page.waitForSelector('.sh-console', { visible: true })
}
async function call(page, path, body) {
  return page.evaluate(async (route, payload) => {
    const response = await fetch('/api/' + route, payload ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    } : {})
    return { status: response.status, value: await response.json() }
  }, path, body)
}

try {
  const file = join(dir, 'config', 'agent-config.sqlite')
  initializeStandardHost(file)
  const config = readStandardConfig(file, {})
  config.console = { ...config.console, port: 0, frontendDir: resolve('console/frontend/dist') }
  host = await openStandardHost(config, { signal: stop.signal, onLost: () => stop.abort() })
  const origin = 'http://127.0.0.1:' + host.address.port
  const isolated = process.platform === 'win32' && !process.env.CI && process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1'
  browser = await puppeteer.launch({ headless: true, executablePath, userDataDir: join(dir, 'chrome'),
    args: [...(isolated ? ['--no-sandbox'] : []), '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-background-networking', '--disable-dev-shm-usage'] })
  const owner = await pageFor(await browser.createBrowserContext(), origin + '/#/members')
  await submit(owner, 'Owner', 'setup')
  const invite = '.domain-header .domain-actions button[data-tone=brand]:enabled'
  await owner.waitForSelector(invite, { visible: true })
  await owner.click(invite)
  await owner.waitForFunction(() => document.querySelectorAll('.invite-field input').length === 2)
  const link = await owner.$$eval('.invite-field input', inputs => inputs[1].value)
  assert.equal(new URL(link).origin, origin)
  const memberContext = await browser.createBrowserContext()
  const member = await pageFor(memberContext, link)
  await member.waitForFunction(() => document.querySelector('.auth-card input[type=password]')?.value.length === 43)
  assert.ok(!member.url().includes('invite='))
  await submit(member, 'Member', 'register')
  const identity = (await call(member, 'auth/state')).value.identity
  assert.equal(identity.role, 'member')
  assert.equal(await member.$('a[href="#/members"]'), null)
  assert.equal((await call(member, 'platform/users')).status, 403)
  assert.equal((await call(member, 'experience', { action: 'save', proposal: { bucket: 'global_pref', summary: 'Member only preference', criteria: {} } })).status, 200)
  assert.equal((await call(owner, 'experience')).value.drafts.length, 0)
  assert.equal((await call(member, 'workspace-sessions', { action: 'session', personaId: 'default', title: 'Member private session' })).status, 200)
  assert.equal((await call(owner, 'workspace-sessions')).value.sessions.length, 0)
  const tab = await pageFor(memberContext, origin + '/#/devices')
  await tab.waitForSelector('.sh-console', { visible: true })
  assert.equal(await tab.$('[data-testid=device-host-toggle]'), null)
  await tab.goto(origin + '/#/settings')
  await tab.waitForSelector('.domain-header', { visible: true })
  assert.equal(await tab.$('#transport-security'), null)
  const reset = await call(owner, 'platform/users', {
    action: 'reset', userId: identity.userId, expectedRevision: identity.policyRevision, password: randomUUID(),
  })
  assert.equal(reset.status, 200)
  for (const page of [member, tab]) {
    await page.bringToFront()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForSelector('.auth-card input[type=password]', { visible: true, timeout: 8000 }).catch(async error => {
      console.error({errors, tab: page===member?'primary':'second', state: await page.evaluate(async () => ({
        login: !!document.querySelector('.auth-card'), shell: !!document.querySelector('.sh-console'),
        session: !!(await (await fetch('/api/auth/state')).json()).identity,
      }))})
      throw error
    })
    assert.equal(await page.$('.sh-console'), null)
  }
  assert.equal((await call(owner, 'platform/users')).status, 200)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ contexts: 2, memberTabs: 2, invitation: true, privateData: true, revocation: true, errors: 0 }))
} finally {
  await browser?.close()
  await host?.close()
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 })
}
