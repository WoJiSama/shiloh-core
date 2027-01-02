import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer'
import { jargonPattern, scanVisibleDom } from '../scripts/check-jargon.mjs'

const backend = resolve(process.env.SHILOH_BROWSER_BACKEND || 'dist/backend/bootstrap')
const frontend = resolve(process.env.SHILOH_BROWSER_FRONTEND || 'console/frontend/dist')
const executablePath = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync)
assert.ok(executablePath, 'Set CHROME_PATH to a local browser')
const { initializeStandardHost, openStandardHost, readStandardConfig } = await import(
  pathToFileURL(join(backend, 'standaloneStandardHost.js')).href
)
const dir = mkdtempSync(resolve('.build-business-tasks-browser-'))
assert.equal(dirname(dir), resolve('.'))
const stop = new AbortController()
const errors = []
const view = '[data-testid="business-tasks-view"]'
let host, browser, page

async function button(text, scope = view) {
  const handle = await page.waitForFunction((container, label) =>
    [...document.querySelectorAll(container + ' button')].find(item =>
      !item.disabled && item.getClientRects().length && item.innerText.trim() === label), {}, scope, text)
  await handle.asElement().click()
  await handle.dispose()
}

async function submit(path, click) {
  const [response] = await Promise.all([
    page.waitForResponse(item => new URL(item.url()).pathname === path && item.request().method() === 'POST'),
    click(),
  ])
  const data = await response.json()
  assert.ok(response.ok(), path + ' returned ' + response.status() + ' ' + (data.error ?? ''))
  return { data, headers: response.request().headers() }
}

const graph = {
  id: 'browser-intake', title: 'Intake workflow',
  nodes: [{ id: 'start', kind: 'trigger', label: 'Start' }, { id: 'finish', kind: 'finish', label: 'Finish' }],
  edges: [{ id: 'next', from: 'start', to: 'finish' }],
  limits: { maxSteps: 5, maxBudget: 0, maxTimeMs: 1000 },
}

try {
  const configFile = join(dir, 'agent-config.sqlite')
  initializeStandardHost(configFile)
  const config = readStandardConfig(configFile, {})
  config.console = { ...config.console, port: 0, frontendDir: frontend }
  host = await openStandardHost(config, { signal: stop.signal, onLost: () => stop.abort() })
  const origin = 'http://127.0.0.1:' + host.address.port
  const isolated = process.platform === 'win32' && !process.env.CI && process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1'
  browser = await puppeteer.launch({
    headless: true, executablePath, userDataDir: join(dir, 'chrome'),
    args: [...(isolated ? ['--no-sandbox'] : []), '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-dev-shm-usage', '--disable-background-networking'],
  })
  page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 1000 })
  await page.setRequestInterception(true)
  page.on('request', request => {
    const target = new URL(request.url())
    if (target.origin === origin || ['data:', 'blob:'].includes(target.protocol)) void request.continue().catch(() => {})
    else {
      errors.push('Unexpected non-local browser request')
      void request.abort().catch(() => {})
    }
  })
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/#/tasks?view=business', { waitUntil: 'domcontentloaded' })
  assert.equal(await page.evaluate(async password => {
    const response = await fetch('/api/auth/setup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'task-browser-owner', password }),
    })
    return response.status
  }, randomUUID()), 200)
  await page.evaluate(() => localStorage.setItem('shiloh-ui-locale', 'en-US'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector(view, { visible: true })
  await button('Submit a business task')
  const dialog = view + ' dialog[open]'
  await page.waitForSelector(dialog, { visible: true })
  await page.type(dialog + ' input', 'Browser intake')
  const inputs = await page.$$(dialog + ' textarea')
  await inputs[1].type('{"invoice":42}')
  await inputs[2].type('[{"name":"invoice.pdf"}]')
  await page.select(dialog + ' select', 'custom')
  const graphField = (await page.$$(dialog + ' textarea')).at(-1)
  await graphField.type(JSON.stringify(graph))
  const { data, headers } = await submit('/api/tasks', () => button('Submit a business task', dialog))
  const { task } = data
  assert.match(headers['idempotency-key'], /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)
  assert.deepEqual(task.subject_ref, { invoice: 42 })
  assert.equal(task.workflowRevision, 1)
  await page.waitForFunction((selector, id) =>
    location.hash.includes('businessTaskId=' + id) &&
    document.querySelector(selector + ' .business-list [aria-pressed="true"]')?.innerText.includes('Browser intake') &&
    document.querySelector(selector + ' .business-detail h2')?.innerText === 'Browser intake', {}, view, task.taskId)
  await button('Start')
  const confirm = '[role="alertdialog"]'
  const { data: started } = await submit('/api/tasks/' + task.taskId + '/transition', () => button('Start', confirm))
  assert.equal(started.task.status, 'RUNNING')
  await page.waitForSelector(view + ' [data-node-id="start"].live', { visible: true })
  await button('Edit task workflow')
  const graphEditor = view + ' .business-detail textarea.graph-text'
  await page.waitForSelector(graphEditor, { visible: true })
  const changeGraph = replacement => page.$eval(graphEditor, (field, updated) => {
    field.value = JSON.stringify(updated)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }, replacement)
  await changeGraph({ ...graph, nodes: graph.nodes.map(n => n.id === 'start' ? { ...n, label: 'Locked' } : n) })
  await button('Save workflow')
  await page.waitForSelector(view + ' .business-detail form [role="alert"]', { visible: true })
  const next = { ...graph, nodes: graph.nodes.map(n => n.id === 'finish' ? { ...n, label: 'Reviewed' } : n) }
  await changeGraph(next)
  const { data: saved } = await submit('/api/tasks/' + task.taskId + '/workflow', () => button('Save workflow'))
  assert.equal(saved.task.workflowRevision, 2)
  assert.deepEqual(saved.task.workflowGraph, next)
  await button('Workflow revision history')
  await page.waitForFunction(selector => [...document.querySelectorAll(selector + ' summary')]
    .filter(item => /Revision [12]/u.test(item.innerText)).length === 2, {}, view)
  assert.deepEqual(await page.evaluate(scanVisibleDom, jargonPattern), [])
  await page.goto(origin + '/#/members', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => [...document.querySelectorAll('h1, h2')]
    .some(item => item.innerText === 'Member management'))
  await button('Task roles', 'nav[aria-label="Member management"]')
  await page.waitForFunction(() => [...document.querySelectorAll('h2')].some(item => item.innerText === 'Task roles'))
  const createControls = 'main .wb-section-head'
  const editor = 'main .wb-drawer[role="dialog"] form'
  await button('Create task role', createControls)
  const name = editor + ' input.domain-input'
  await page.waitForSelector(name, { visible: true })
  await page.type(name, 'Invoice reviewer')
  await page.click('input[value="tasks.read.all"]')
  await page.click('input[value="tasks.approve"]')
  const savedRole = await submit('/api/platform/roles', () => button('Save', editor))
  assert.deepEqual(savedRole.data.role.permissions, ['tasks.read.all', 'tasks.approve'])
  await page.waitForFunction(() => [...document.querySelectorAll('main .wb-table tbody td strong')]
    .some(item => item.innerText === 'Invoice reviewer'))
  await button('External clients', 'nav[aria-label="Member management"]')
  await page.waitForFunction(() => [...document.querySelectorAll('h2')].some(item => item.innerText === 'External clients'))
  assert.deepEqual(await page.evaluate(scanVisibleDom, jargonPattern), [])
  await button('Create client', createControls)
  await page.waitForSelector(name, { visible: true })
  await page.type(name, 'Test intake')
  const issued = await submit('/api/platform/external-clients', () => button('Save', editor))
  assert.deepEqual(issued.data.client.permissions, ['tasks.submit'])
  const secretInput = 'article input[readonly]'
  await page.waitForSelector(secretInput, { visible: true })
  const secret = await page.$eval(secretInput, input => input.value)
  assert.ok(secret && secret === issued.data.secret)
  await button('Close', 'article')
  await page.waitForSelector(secretInput, { hidden: true })
  assert.ok(!await page.evaluate(value => document.body.innerText.includes(value), secret))
  for (const status of [201, 200]) {
    const result = await fetch(origin + '/api/external/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret, 'Idempotency-Key': 'browser-client' },
      body: JSON.stringify({ title: 'Client intake', subject_ref: { invoice: 43 } }),
    })
    assert.equal(result.status, status)
    const receipt = (await result.json()).task
    assert.deepEqual(Object.keys(receipt).sort(), ['status', 'taskId'])
    assert.equal(receipt.status, 'PENDING')
  }
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ submitted: true, listed: true, detail: true, transitioned: true, hotEdit: true, history: true,
    members: true, createdRole: true, issuedClient: true, submitOnlyReplay: true }))
} catch (error) {
  if (page) console.error('Business task browser failed', errors.length, 'page errors')
  throw error
} finally {
  await browser?.close()
  await host?.close()
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 })
}
