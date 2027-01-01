import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer'
import { scanVisibleDom, jargonPattern } from '../scripts/check-jargon.mjs'

const backend = resolve(process.env.SHILOH_BROWSER_BACKEND || 'dist/backend/bootstrap')
const frontend = resolve(process.env.SHILOH_BROWSER_FRONTEND || 'console/frontend/dist')
const { initializeStandardHost, openStandardHost, readStandardConfig } = await import(pathToFileURL(join(backend, 'standaloneStandardHost.js')).href)
const scratch = mkdtempSync(resolve('.build-workflow-browser-'))
const output = resolve(process.env.SHILOH_BROWSER_EVIDENCE_DIR || 'docs/delivery/screenshots/phase3')
mkdirSync(output, { recursive: true })
const stop = new AbortController()
const metrics = { dialogs: 0, screenshots: [], pointerEvents: {}, viewport: { width: 1440, height: 1000 } }
const errors = []
const control = id => `[data-testid="workflow-${id}"]`
const card = id => `[data-node-id="${id}"]`
const endpoint = id => `[data-handle="${id}"]`
const canvas = '[data-workflow-canvas]'
const edgeSelector = id => `path[data-edge-id="${id}"]`
let host, browser, page

async function waitForEdges(count) {
  await page.waitForFunction(value => document.querySelectorAll('path[data-edge-id]').length === value, {}, count)
}

async function button(id) {
  const selector = control(id)
  await page.waitForFunction(s => {
    const element = document.querySelector(s)
    return element && !element.disabled && element.getClientRects().length > 0
  }, {}, selector)
  await page.click(selector)
}

async function box(selector) {
  const handle = await page.waitForSelector(selector, { visible: true })
  const bounds = await handle.boundingBox()
  await handle.dispose()
  assert.ok(bounds, selector)
  return bounds
}

const point = (bounds, x = 0.5, y = 0.5) => ({ x: bounds.x + bounds.width * x, y: bounds.y + bounds.height * y })
async function clickAt(p) { await page.mouse.click(p.x, p.y) }

async function drag(a, b, frames = 18) {
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: frames })
  await page.mouse.up()
  await page.evaluate(() => new Promise(requestAnimationFrame))
}

async function dragFrameSample(a, b) {
  await page.evaluate(() => {
    window.workflowFrameSample = []
    let last = performance.now()
    function frame(now) {
      window.workflowFrameSample.push(now - last)
      last = now
      window.workflowFrameId = requestAnimationFrame(frame)
    }
    window.workflowFrameId = requestAnimationFrame(frame)
  })
  await drag(a, b, 40)
  return page.evaluate(() => {
    cancelAnimationFrame(window.workflowFrameId)
    return window.workflowFrameSample
  })
}

async function screenshot(name) {
  await page.screenshot({ path: join(output, name), fullPage: true })
  metrics.screenshots.push(name)
}

async function chooseEdge(id) {
  const pill = `button[data-edge-id="${id}"]`
  if (await page.$(pill)) {
    await page.click(pill)
    return
  }
  const target = await page.$eval(edgeSelector(id), path => {
    for (const fraction of [0.5, 0.4, 0.6, 0.3, 0.7]) {
      const p = path.getPointAtLength(path.getTotalLength() * fraction).matrixTransform(path.getScreenCTM())
      if (document.elementFromPoint(p.x, p.y) === path) return { x: p.x, y: p.y }
    }
    return undefined
  })
  assert.ok(target, 'At least one edge segment is hit-testable')
  await clickAt(target)
}

async function visibleInCanvas(selector) {
  await page.waitForFunction((target, area) => {
    const item = document.querySelector(target)?.getBoundingClientRect()
    const bounds = document.querySelector(area)?.getBoundingClientRect()
    return item && bounds && item.left >= bounds.left - 1 && item.right <= bounds.right + 1 &&
      item.top >= bounds.top - 1 && item.bottom <= bounds.bottom + 1
  }, {}, selector, canvas)
}

async function endpointError(nodeId, end) {
  return page.evaluate((id, side) => {
    const node = document.querySelector(`[data-node-id="${id}"]`).getBoundingClientRect()
    const handle = document.querySelector(`[data-handle="${side}"]`).getBoundingClientRect()
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2
    return Math.min(Math.abs(x - node.left), Math.abs(x - node.right), Math.abs(y - node.top), Math.abs(y - node.bottom))
  }, nodeId, end)
}

async function graphCounts() {
  return page.evaluate(() => ({ nodes: document.querySelectorAll('[data-node-id]').length, edges: document.querySelectorAll('path[data-edge-id]').length }))
}

async function assertChanged(before, selector, message) {
  const after = await box(selector)
  assert.ok(Math.hypot(before.x - after.x, before.y - after.y) > 4, message)
  return after
}

try {
  const configFile = join(scratch, 'agent-config.sqlite')
  initializeStandardHost(configFile)
  const config = readStandardConfig(configFile, {})
  config.console = { ...config.console, port: 0, frontendDir: frontend }
  host = await openStandardHost(config, { signal: stop.signal, onLost: () => stop.abort() })
  const origin = 'http://127.0.0.1:' + host.address.port
  const executablePath = process.env.CHROME_PATH || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(existsSync)
  const isolated = process.platform === 'win32' && !process.env.CI && process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1'
  browser = await puppeteer.launch({ headless: true, executablePath, userDataDir: join(scratch, 'chrome'),
    args: [...(isolated ? ['--no-sandbox'] : []), '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-dev-shm-usage', '--disable-background-networking'] })
  page = await browser.newPage()
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) void request.continue().catch(()=>{})
    else {
      errors.push('Unexpected non-local browser request')
      void request.abort().catch(()=>{})
    }
  })
  await page.setViewport(metrics.viewport)
  page.on('dialog', dialog => { metrics.dialogs++; void dialog.accept().catch(error => errors.push(error.message)) })
  page.on('pageerror', error => errors.push(error.message))
  await page.evaluateOnNewDocument(() => {
    window.workflowPointerEvents = {}
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) {
      window.addEventListener(type, event => {
        if (event.isTrusted) window.workflowPointerEvents[type] = (window.workflowPointerEvents[type] || 0) + 1
        if (event.isTrusted && type === 'wheel') window.workflowWheelAnchor = { x: event.clientX, y: event.clientY }
      }, { passive: true })
    }
  })
  const navigate = () => page.goto(origin + '/#/tasks?view=workflows&editor=classic', { waitUntil: 'domcontentloaded' })
  await navigate()
  const password = 'Workflow-test-' + randomUUID()
  assert.equal(await page.evaluate(async secret => {
    const result = await fetch('/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'workflow-owner', password: secret }) })
    return result.ok
  }, password), true, 'The disposable console owner can sign in')
  await page.evaluate(() => {
    localStorage.setItem('shiloh-ui-locale', 'zh-CN')
    localStorage.setItem('shiloh-ui-theme', 'light')
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector(control('editor'), { visible: true })
  await page.waitForSelector(card('draft'), { visible: true })
  await button('fit')
  const templates = await page.$eval(control('template'), element => [...element.options].map(option => option.value).filter(Boolean))
  assert.deepEqual(templates, ['requirements-review', 'nightly-ci', 'dual-review', 'idle-checkup'])
  metrics.templates = templates
  assert.equal(await page.$eval(control('template'), element => element.value), templates[0])
  for (const template of templates.slice(1)) {
    await page.select(control('template'), template)
    await page.waitForSelector(card('start'), { visible: true })
  }
  await page.select(control('template'), templates[0])
  await page.waitForSelector(card('review'), { visible: true })
  await button('fit')
  await visibleInCanvas(card('verify'))
  const baseline = await graphCounts()
  await screenshot('workflow-edit-light.zh-CN.png')
  assert.deepEqual(await page.evaluate(scanVisibleDom, jargonPattern), [])
  const sizeOfCli = await box(card('review'))
  const sizeOfIf = await box(card('check'))
  metrics.ifAreaRatio = sizeOfIf.width * sizeOfIf.height / (sizeOfCli.width * sizeOfCli.height)
  assert.ok(Math.abs(metrics.ifAreaRatio - 0.27) < 0.02)
  await page.click(card('implement'))
  assert.equal(await page.$eval(control('cli-permission'), el => el.value), 'worktree')
  metrics.toggles = []
  for (const key of ['cli-subagents', 'cli-continue', 'cli-experience']) {
    const selector = control(key)
    const before = await page.$eval(selector, el => el.checked)
    assert.equal(before, key !== 'cli-experience')
    await page.click(selector)
    assert.equal(await page.$eval(selector, el => el.checked), !before)
    await page.click(selector)
    assert.equal(await page.$eval(selector, el => el.checked), before)
    metrics.toggles.push(key)
  }
  await page.click(card('draft'))
  assert.equal(await page.$eval(control('cli-subagents'), el => el.disabled), true)
  assert.equal(await page.$eval(control('cli-continue'), el => el.disabled), true)
  const tools = await page.$eval(control('cli-tool'), input => [...input.options].map(option => option.value))
  assert.deepEqual([...tools].sort(), ['agy', 'codex', 'deepseekHarness'])
  for (const tool of ['deepseekHarness', 'codex', 'agy']) {
    await page.select(control('cli-tool'), tool)
    const name = { deepseekHarness: 'DeepSeek', codex: 'Codex', agy: 'Antigravity' }[tool]
    await page.waitForFunction(({ node, label }) => document.querySelector(node)?.textContent.includes(label),
      {}, { node: card('draft'), label: name })
  }
  metrics.tools = tools

  const beforeMove = await box(card('review'))
  const reviewElement = await page.$(card('review'))
  const frames = await dragFrameSample(point(beforeMove, 0.4), { x: point(beforeMove, 0.4).x + 34, y: point(beforeMove).y + 72 })
  metrics.sameNodeAfterDrag = await reviewElement.evaluate(el => el.isConnected && document.querySelector('[data-node-id="review"]') === el)
  await reviewElement.dispose()
  assert.equal(metrics.sameNodeAfterDrag, true)
  assert.ok(frames.length >= 10, 'Real dragging spans multiple animation frames')
  const medianMs = [...frames].sort((a, b) => a - b)[Math.floor(frames.length / 2)]
  metrics.dragFrames = { sampled: frames.length, medianMs, medianFps: 1000 / medianMs, maxMs: Math.max(...frames) }
  assert.ok(medianMs > 0 && medianMs <= 17, 'Dragging preserves a 60Hz median frame cadence')
  await assertChanged(beforeMove, card('review'), 'A real drag changes the card position')
  const position = await page.$eval(card('review'), element => [parseFloat(element.style.left), parseFloat(element.style.top)])
  assert.ok(position.every(value => value % 8 === 0), 'The completed drag lands on the 8 px grid')
  await page.keyboard.down('Control')
  await page.keyboard.press('KeyZ')
  await page.keyboard.up('Control')
  assert.ok(Math.abs((await box(card('review'))).y - beforeMove.y) < 0.1)
  await button('redo')
  await assertChanged(beforeMove, card('review'), 'Redo restores the drag')

  await chooseEdge('review-check')
  const check = await box(card('check'))
  const z = await page.$eval(endpoint('to'), element => getComputedStyle(element.ownerSVGElement).zIndex)
  assert.equal(z, '20')
  metrics.handleLayer = Number(z)
  metrics.handleSides = []
  for (const [side, x, y] of [['top', 0.52, 0], ['right', 1, 0.55], ['left', 0, 0.42]]) {
    const drop = point(check, x, y)
    await drag(point(await box(endpoint('to'))), drop)
    const attached = point(await box(endpoint('to')))
    assert.ok(Math.hypot(attached.x - drop.x, attached.y - drop.y) < 1.5, side + ' attachment follows the pointer')
    metrics.handleSides.push(side)
  }
  await drag(point(await box(endpoint('to'))), point(check, 0.31, 0.96))
  const sliding = await box(endpoint('to'))
  assert.ok(Math.abs(point(sliding).y - (check.y + check.height)) < 0.1)
  assert.ok(Math.abs(point(sliding).x - point(check, 0.31).x) < 0.8, 'The endpoint remains under the pointer within Chrome event quantization')
  metrics.handleSides.push('bottom')
  const implementation = await box(card('implement'))
  await drag(point(sliding), point(implementation, 0.12, 0.5))
  assert.ok(await endpointError('implement', 'to') < 0.1, 'Attachment switches to the nearest edge on a different card')
  await button('undo')
  assert.ok(await endpointError('check', 'to') < 0.1)
  const edgeCountBeforeWire = (await graphCounts()).edges
  const magnetStart = point(await box(card('draft') + ' [data-port="bottom"]'))
  await drag(magnetStart, { x: point(check).x, y: check.y - 38 })
  assert.equal((await graphCounts()).edges, edgeCountBeforeWire, 'Outside the 36px magnetic radius')
  await drag(magnetStart, { x: point(check).x, y: check.y - 35 })
  assert.equal((await graphCounts()).edges, edgeCountBeforeWire + 1, 'Inside the 36px magnetic radius')
  await button('undo')
  metrics.magnet = { acceptedPx: 35, rejectedPx: 38 }
  await drag(point(await box(card('draft') + ' [data-port="bottom"]')), point(check, 0.25, 0.20))
  assert.equal((await graphCounts()).edges, edgeCountBeforeWire + 1, 'Dropping anywhere inside a different card creates a connection')
  assert.ok(await endpointError('draft', 'from') < 0.1)
  assert.ok(await endpointError('check', 'to') < 0.1)
  await button('undo')

  const review = await box(card('review'))
  const originalEdges = (await graphCounts()).edges
  await drag(point(await box(card('review') + ' [data-port="top"]')), point(review, 0.66, 0.94))
  assert.equal((await graphCounts()).edges, originalEdges + 1, 'Self-loop is created from a real perimeter drag')
  await screenshot('workflow-self-loop.zh-CN.png')
  const edgesBeforeCancel = (await graphCounts()).edges
  const cancelPort = point(await box(card('draft') + ' [data-port="top"]'))
  await page.mouse.move(cancelPort.x, cancelPort.y)
  await page.mouse.down()
  await page.mouse.move(cancelPort.x + 38, cancelPort.y - 46, { steps: 8 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.equal((await graphCounts()).edges, edgesBeforeCancel)
  const loopEdge = await page.$eval('button[data-edge-id].selected, g.selected path[data-edge-id]',
    element => element.getAttribute('data-edge-id')).catch(() => undefined)
  const loopId = loopEdge ?? await page.$eval('button[data-edge-id].fail:last-child', element => element.getAttribute('data-edge-id'))
  await chooseEdge(loopId)
  await page.keyboard.press('Delete')
  await waitForEdges(originalEdges)

  const beforeZoom = await box(card('draft'))
  const pivot = point(beforeZoom, 0.44, 0.63)
  await page.mouse.move(pivot.x, pivot.y)
  await page.mouse.wheel({ deltaY: -190 })
  await page.waitForFunction(({ width }) => document.querySelector('[data-node-id="draft"]').getBoundingClientRect().width > width, {}, beforeZoom)
  const measuredPivot = await page.evaluate(() => window.workflowWheelAnchor)
  const afterZoom = point(await box(card('draft')), (measuredPivot.x - beforeZoom.x) / beforeZoom.width,
    (measuredPivot.y - beforeZoom.y) / beforeZoom.height)
  metrics.wheelAnchorErrorPx = Math.hypot(afterZoom.x - measuredPivot.x, afterZoom.y - measuredPivot.y)
  assert.ok(metrics.wheelAnchorErrorPx < 0.1, 'Wheel zoom preserves the actual browser cursor anchor')
  await chooseEdge('draft-review')
  metrics.zoomEndpointErrorPx = await endpointError('draft', 'from')
  assert.ok(metrics.zoomEndpointErrorPx < 0.1)
  const area = await box(canvas)
  const beforePan = await box(card('draft'))
  await drag(point(area, 0.5, 0.82), point(area, 0.56, 0.90))
  await assertChanged(beforePan, card('draft'), 'An empty-canvas drag pans the graph')
  await button('fit')
  await button('layout')
  const afterLayout = await page.$$eval('[data-node-id]', elements =>
    elements.map(element => [parseFloat(element.style.left), parseFloat(element.style.top)]))
  assert.ok(afterLayout.flat().every(pixel => pixel % 8 === 0), 'Automatic layout uses grid coordinates')

  await button('add-cli')
  assert.equal((await graphCounts()).nodes, baseline.nodes + 1)
  await button('undo')
  assert.equal((await graphCounts()).nodes, baseline.nodes)
  for (const format of ['json', 'yaml']) {
    await page.select(control('format'), format)
    const exportResponse = page.waitForResponse(response => response.url().endsWith('/api/workflows/export') &&
      response.request().method() === 'POST')
    await button('export')
    const exported = await exportResponse
    assert.ok(exported.ok())
    const exportBody = await exported.json()
    assert.equal(typeof exportBody.source, 'string')
    const file = join(scratch, 'workflow.' + format)
    writeFileSync(file, exportBody.source)
    const importResponse = page.waitForResponse(response => response.url().endsWith('/api/workflows/import') &&
      response.request().method() === 'POST')
    const [chooser] = await Promise.all([page.waitForFileChooser(), button('import')])
    await chooser.accept([file])
    assert.ok((await importResponse).ok())
    assert.equal((await graphCounts()).nodes, baseline.nodes)
  }
  metrics.importExport = ['json', 'yaml']
  await button('save')
  await page.waitForFunction(async () => {
    const response = await fetch('/api/workflows')
    return response.ok && (await response.json()).definitions.some(item => item.graph.id === 'requirements-review')
  })
  await button('grant')
  const grantConfirm = '[role="alertdialog"] [data-testid="confirm-dialog-confirm"]'
  await page.waitForSelector(grantConfirm, { visible: true })
  assert.equal(await page.$eval(grantConfirm, el => el.textContent.trim()), '预授权')
  await page.click(grantConfirm)
  metrics.dialogs++
  const authorized = () => page.$eval(control('editor'), element => element.getAttribute('data-granted') === 'true')
  await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-granted') === 'true', {}, control('editor'))
  const beforeRevoke = await box(card('review'))
  const revoked = page.waitForResponse(response => response.url().endsWith('/api/workflows/revoke') &&
    response.request().method() === 'POST')
  await drag(point(beforeRevoke), { x: point(beforeRevoke).x + 18, y: point(beforeRevoke).y + 24 })
  assert.ok((await revoked).ok(), 'Editing revokes the previous authorization in the real host')
  assert.equal(await authorized(), false)
  await button('undo')
  assert.equal(await authorized(), false)
  const approval = await page.evaluate(async () => {
    const response = await fetch('/api/workflows')
    return (await response.json()).definitions.find(item => item.graph.id === 'requirements-review')?.grantExpiresMs
  })
  assert.equal(approval, 0, 'Undo does not reinstate the revoked authorization')
  metrics.grantRevocationSurvivesUndo = true
  await button('run')
  await page.waitForFunction(() => !!document.querySelector('[data-run-id]')?.getAttribute('data-run-id'))
  const runId = await page.$eval('[data-run-id]', element => element.getAttribute('data-run-id'))
  assert.ok(runId)
  await button('live-mode')
  await page.click(card('draft'))
  const marker = 'Workflow browser test output'
  assert.ok(host.runtime.platform?.live, 'Test has access to the production in-memory live broadcaster')
  for (let attempt = 0; attempt < 12; attempt++) {
    host.runtime.platform.live.publish(runId, 'draft', marker)
    const visible = await page.evaluate(value => document.body.innerText.includes(value), marker)
    if (visible) break
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  await page.waitForFunction(value => document.body.innerText.includes(value), { timeout: 4000 }, marker)
  await screenshot('workflow-live-light.zh-CN.png')
  await button('watch-close')
  await button('edit-mode')
  await page.waitForFunction(value => !document.body.innerText.includes(value), {}, marker)
  const persisted = await page.evaluate(async value => {
    const hits = []
    for (const [name, storage] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]]) {
      if (Object.entries(storage).some(([key, text]) => key.includes(value) || text.includes(value))) hits.push(name)
    }
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const key of await cache.keys()) {
        const entry = await cache.match(key)
        if (key.url.includes(value) || (entry && (await entry.text()).includes(value))) hits.push('Cache Storage')
      }
    }
    for (const entry of await indexedDB.databases()) {
      if (!entry.name) continue
      await new Promise((resolve, reject) => {
        const request = indexedDB.open(entry.name)
        request.onerror = reject
        request.onsuccess = () => {
          const db = request.result
          const stores = [...db.objectStoreNames]
          if (!stores.length) { db.close(); resolve(); return }
          const tx = db.transaction(stores, 'readonly')
          tx.onabort = () => { db.close(); reject(tx.error) }
          tx.oncomplete = () => { db.close(); resolve() }
          for (const name of stores) {
            const result = tx.objectStore(name).getAll()
            result.onsuccess = () => {
              if (JSON.stringify(result.result).includes(value)) hits.push('IndexedDB')
            }
          }
        }
      })
    }
    return hits
  }, marker)
  assert.deepEqual(persisted, [])
  metrics.browserPlaybackPersisted = persisted
  const runJson = await page.evaluate(async id => {
    const response = await fetch('/api/workflows/run?runId=' + encodeURIComponent(id))
    return response.text()
  }, runId)
  assert.ok(!runJson.includes(marker), 'Run state contains no live output')
  function inspectHostFiles() {
    function inventory(folder) {
      return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
        if (folder === scratch && entry.name === 'chrome') return []
        if (entry.isDirectory()) return inventory(join(folder, entry.name))
        return entry.isFile() ? [entry] : []
      })
    }
    const files = inventory(scratch)
    assert.ok(files.some(entry => entry.name === 'shiloh-platform.sqlite'), 'The standard business database is in the fixture')
    for (const entry of files) {
      const contents = readFileSync(join(entry.parentPath, entry.name))
      assert.ok(!contents.includes(marker) && !contents.includes(Buffer.from(marker, 'utf16le')),
        'Live content must stay out of host files, including WAL and configuration')
    }
    return files.length
  }
  metrics.hostFilesInspected = { beforeClose: inspectHostFiles() }
  metrics.pointerEvents = await page.evaluate(() => window.workflowPointerEvents)

  await page.evaluate(() => {
    localStorage.setItem('shiloh-ui-locale', 'en-US')
    localStorage.setItem('shiloh-ui-theme', 'dark')
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector(canvas + '.dark', { visible: true })
  await page.waitForSelector(card('draft'), { visible: true })
  assert.equal(await page.$eval(canvas, element => element.getAttribute('aria-label')), 'Workflow canvas')
  assert.ok(await page.$eval(canvas, element => element.innerText.includes('Computer CLI')))
  metrics.darkPills = await page.$$eval(canvas + ' .pill', pills => pills.map(el => {
    const style = getComputedStyle(el)
    return { background: style.backgroundColor, opacity: Number(style.opacity) }
  }))
  assert.ok(metrics.darkPills.length >= 2 && metrics.darkPills.every(pill =>
    pill.background.startsWith('rgb(') && pill.opacity === 1), 'Dark branch labels have an opaque solid background')
  await screenshot('workflow-edit-dark.en-US.png')
  const jargon = await page.evaluate(scanVisibleDom, jargonPattern)
  assert.deepEqual(jargon, [])
  assert.equal(await page.$eval(control('template'), el => el.value), '')
  assert.equal(await page.$eval(control('saved'), el => el.value), 'requirements-review')
  await page.select(control('template'), 'requirements-review')
  await page.waitForFunction(selector => document.querySelector(selector)?.value.endsWith(' (copy)'), {}, control('title'))
  assert.equal(await page.$eval(control('saved'), el => el.value), '')
  assert.equal(await page.$eval(control('editor'), el => el.dataset.granted), 'false')
  await page.click(control('title'), {clickCount:3})
  await page.keyboard.type('Independent requirements review')
  await page.keyboard.press('Enter')
  await button('save')
  await page.waitForFunction(selector => document.querySelector(selector)?.value.startsWith('workflow-'), {}, control('saved'))
  const copyId = await page.$eval(control('saved'), el => el.value)
  const stored = await page.evaluate(async () => (await (await fetch('/api/workflows')).json()).definitions)
  assert.equal(stored.find(item => item.graph.id === copyId)?.graph.title, 'Independent requirements review')
  assert.equal(stored.find(item => item.graph.id === copyId)?.grantExpiresMs, 0)
  assert(stored.some(item => item.graph.id === 'requirements-review' && item.graph.title !== 'Independent requirements review'))
  metrics.independentTemplateCopy = true
  await page.goto(origin + '/#/tasks?view=workflows&runId=' + encodeURIComponent(runId), { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(id => document.querySelector('[data-run-id]')?.getAttribute('data-run-id') === id, {}, runId)
  metrics.approvalDeepLink = true
  metrics.accountLocales = []
  for (const [locale, title, add] of [['en-US', 'Model account pool', 'Add channel'], ['zh-CN', '模型号池', '添加渠道']]) {
    await page.evaluate(value => localStorage.setItem('shiloh-ui-locale', value), locale)
    await page.goto(origin + '/#/models', { waitUntil: 'domcontentloaded' })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#platform-accounts-heading', { visible: true })
    assert.equal(await page.$eval('#platform-accounts-heading', el => el.textContent.trim()), title)
    const article = 'article[aria-labelledby="platform-accounts-heading"]'
    await page.waitForFunction((selector, label) => [...document.querySelectorAll(selector + ' button')]
      .some(el => el.textContent.trim() === label), {}, article, add)
    const action = await page.evaluateHandle((selector, label) => [...document.querySelectorAll(selector + ' button')]
      .find(el => el.textContent.trim() === label), article, add)
    await action.asElement().click()
    await page.waitForSelector(article + ' form', { visible: true })
    assert.deepEqual(await page.evaluate(scanVisibleDom, jargonPattern), [])
    metrics.accountLocales.push(locale)
  }
  assert.deepEqual(errors, [])
  await page.close()
  page = undefined
  await host.close()
  metrics.hostFilesInspected.afterClose = inspectHostFiles()
  writeFileSync(join(output, 'workflow-interactions.json'), JSON.stringify(metrics, null, 2) + '\n')
  rmSync(join(output, 'workflow-failure.png'), { force: true })
  console.log(JSON.stringify(metrics))
} catch (error) {
  if (page) {
    console.error(errors, await page.evaluate(() => document.body.innerText.slice(0, 1400)).catch(() => ''))
    await page.screenshot({ path: join(output, 'workflow-failure.png') }).catch(() => {})
  }
  throw error
} finally {
  await browser?.close()
  await host?.close()
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
}
