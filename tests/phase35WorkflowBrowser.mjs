import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer'
import { jargonPattern, scanVisibleDom } from '../scripts/check-jargon.mjs'

const backend = resolve(process.env.SHILOH_BROWSER_BACKEND || 'dist/backend/bootstrap')
const frontend = resolve(process.env.SHILOH_BROWSER_FRONTEND || 'console/frontend/dist')
const evidence = resolve(process.env.SHILOH_BROWSER_EVIDENCE_DIR || 'docs/delivery/screenshots/phase35')
const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync)
assert.ok(executablePath, 'PUPPETEER_EXECUTABLE_PATH must point to local Chrome')
const { initializeStandardHost, openStandardHost, readStandardConfig } = await import(pathToFileURL(join(backend, 'standaloneStandardHost.js')).href)
const temp = mkdtempSync(resolve('.build-workflow-browser-'))
const abort = new AbortController()
const evidenceIndex = { viewport: { width: 1440, height: 1000 }, screenshots: [], checks: {} }
const errors = []
let host
let browser
let page
let peer
let decideBarrier
let stage = 'host setup'
function intercept(candidate, origin) {
  candidate.on('request', request => {
    const url = new URL(request.url())
    if (request.method() === 'POST' && url.pathname === '/api/workflows/decide' && decideBarrier) {
      decideBarrier.push(request)
      if (decideBarrier.length === 2) {
        const both = decideBarrier
        decideBarrier = undefined
        for (const pending of both) void pending.continue().catch(()=>{})
      }
    } else if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) void request.continue().catch(()=>{})
    else { errors.push('Unexpected non-local browser request'); void request.abort().catch(()=>{}) }
  })
  candidate.on('dialog', dialog => { void dialog.accept().catch(error => errors.push(error.message)) })
  candidate.on('pageerror', error => errors.push(error.message))
}
function fixtureRepo(root, id) {
  const directory = join(root,id)
  const remote = 'https://example.invalid/workbench/' + id
  mkdirSync(directory)
  const git = (...args) => execFileSync('git',['-C',directory,'-c','user.name=Console Test','-c','user.email=console@example.invalid',...args],{
    encoding:'utf8',windowsHide:true,env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_ALLOW_PROTOCOL:''},
  }).trim()
  git('init','-q')
  git('remote','add','origin',remote)
  writeFileSync(join(directory,'README.md'), id + '\n')
  git('add','README.md')
  git('commit','-qm','Fixture')
  return { id, remote, directory,baseline:git('branch','--show-current'),basis:git('rev-parse','HEAD') }
}

const test = id => '[data-testid="' + id + '"]'
const workflow = id => test('workflow-' + id)
async function click(selector) {
  const element = await page.waitForSelector(selector, { visible: true })
  await page.waitForFunction(sel => !document.querySelector(sel)?.disabled, {}, selector)
  await element.click()
  await element.dispose()
}
async function fill(selector, value) {
  const field = await page.waitForSelector(selector, { visible: true })
  await field.click({ clickCount: 3 })
  await page.keyboard.press('Backspace')
  await page.keyboard.type(value)
  await page.keyboard.press('Tab')
  await field.dispose()
}
async function bbox(selector) {
  const element = await page.waitForSelector(selector, { visible: true })
  const bounds = await element.boundingBox()
  await element.dispose()
  assert.ok(bounds, selector)
  return bounds
}
async function location(path) {
  await page.evaluate(hash => { window.location.hash = hash }, path)
}
async function response(path, action) {
  const [result] = await Promise.all([page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === 'POST'), action()])
  const body = await result.json()
  assert.ok(result.ok(), path + ' returned ' + result.status() + ': ' + JSON.stringify(body))
  return body
}
async function screenshot(name) {
  assert.deepEqual(await page.evaluate(scanVisibleDom, jargonPattern), [])
  const frame = await page.evaluate(() => {
    const root = document.documentElement
    const toolbar = document.querySelector('.workspace-topbar')
    return { width:root.clientWidth, scrollWidth:root.scrollWidth, right:toolbar?.getBoundingClientRect().right, lang:root.lang }
  })
  assert.ok(frame.scrollWidth <= frame.width + 1 && frame.right <= frame.width + 1, 'The managed page fits its viewport')
  if (frame.lang === 'en-US') {
    const visible = await page.$eval('.workspace-content', el => el.innerText)
    assert.doesNotMatch(visible, /[一-鿿]/u, 'The English view has no untranslated interface text')
  }
  await page.screenshot({ path: join(evidence, name), fullPage: true })
  evidenceIndex.screenshots.push(name)
}

const graph = {
  version: 2,
  id: 'console-browser-workflow',
  title: 'Delivery review',
  lanes: [
    { id:'control', label:'Coordination', binding:{ kind:'system' } },
    { id:'review', label:'Review station', binding:{ kind:'cli', target:{ deviceId:'review-machine', workspaceId:'checkout', tool:'codex', permission:'read-only' } }, continueSession:true },
    { id:'verify', label:'Verification station', binding:{ kind:'cli', target:{ deviceId:'verification-machine', workspaceId:'checkout', tool:'codex', permission:'read-only' } } },
  ],
  nodes: [
    { id:'start', kind:'trigger', laneId:'control', label:'Start', triggerMode:'manual', y:108 },
    { id:'owner-review', kind:'approval', laneId:'control', label:'Approve delivery review', y:205 },
    { id:'dispatch', kind:'coordinator', laneId:'control', label:'Coordinate reviews', goal:'Summarize project status\nReview test coverage', y:318,
      coordinator:{ deviceIds:['review-machine','verification-machine'], laneIds:['review','verify'], tools:['codex','deepseekHarness'], maxChildren:2, maxParallel:2, maxBudget:10, maxQuestions:2 } },
    { id:'action', kind:'action', laneId:'review', label:'Collect results', goal:'Summarize review findings.', y:238 },
    { id:'check', kind:'if', laneId:'control', label:'Check result', condition:{kind:'exit-code',expected:0}, loopLimit:2, y:479 },
    { id:'finish', kind:'finish', laneId:'control', label:'Finish', y:600 },
    { id:'destination', kind:'notify', laneId:'verify', label:'Share result', goal:'Report the review outcome.', y:375 },
  ],
  edges: [
    { id:'start-review', from:'start', to:'owner-review' },
    { id:'review-dispatch', from:'owner-review', to:'dispatch' },
    { id:'handoff', from:'dispatch', to:'action' },
    { id:'check-result', from:'action', to:'check' },
    { id:'pass', from:'check', to:'finish', when:'PASS' },
    { id:'repeat', from:'check', to:'action', when:'FAIL' },
    { id:'summary', from:'check', to:'destination', when:'INCONCLUSIVE' },
    { id:'complete', from:'destination', to:'finish' },
  ],
  limits:{ maxSteps:20, maxBudget:20, maxTimeMs:600000 },
}

try {
  mkdirSync(evidence, { recursive:true })
  const configFile = join(temp, 'standard.sqlite')
  initializeStandardHost(configFile)
  const checkouts = join(temp, 'checkouts')
  const managed = join(temp, 'managed')
  mkdirSync(checkouts)
  mkdirSync(managed)
  const repositories = ['frontend','backend'].map(id=>fixtureRepo(checkouts,id))
  const config = readStandardConfig(configFile, { SHILOH_WORKSPACE_SCAN_ROOTS:[checkouts].join(delimiter), SHILOH_WORKSPACE_MANAGED_ROOT:managed })
  config.console = { ...config.console, port:0, frontendDir:frontend }
  host = await openStandardHost(config, { signal:abort.signal, onLost:() => abort.abort() })
  const origin = 'http://127.0.0.1:' + host.address.port
  const isolated = process.platform === 'win32' && !process.env.CI && process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1'
  browser = await puppeteer.launch({ headless:true, executablePath, userDataDir:join(temp,'chrome'),
    args:[...(isolated ? ['--no-sandbox'] : []), '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-background-networking','--disable-dev-shm-usage'] })
  page = await browser.newPage()
  await page.setViewport(evidenceIndex.viewport)
  await page.setRequestInterception(true)
  intercept(page, origin)
  await page.goto(origin + '/#/workspace', { waitUntil:'domcontentloaded' })
  assert.equal(await page.evaluate(async password => {
    const result = await fetch('/api/auth/setup', { method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ username:'browser-owner', password }) })
    localStorage.setItem('shiloh-ui-locale', 'zh-CN')
    localStorage.setItem('shiloh-ui-theme', 'light')
    return result.ok
  }, 'Browser-test-' + randomUUID()), true)
  await page.reload({ waitUntil:'domcontentloaded' })
  await page.waitForSelector(test('workbench-workflow-draft'), { visible:true })
  assert.equal(await page.$$('.desktop-sidebar .shell-navigation > section').then(elements => elements.length), 3)
  const revision = execFileSync('git', ['rev-parse','--short','HEAD'], { encoding: 'utf8', windowsHide: true }).trim()
  assert.equal(await page.$eval('.sidebar-footer .build-info', el => el.textContent.trim()), revision)
  assert.equal(await page.$$eval('.desktop-sidebar a', anchors => anchors.some(a => /#\/(?:manage\/|shiloh(?:\?|$)|bot\/)/u.test(a.getAttribute('href') ?? ''))), false)
  const taskBranch = '.desktop-sidebar .branch-toggle[aria-expanded="true"]'
  await click(taskBranch)
  await page.waitForSelector('.desktop-sidebar a[href="#/tasks?view=workflows"]', { hidden:true })
  await click('.desktop-sidebar .branch-toggle[aria-expanded="false"]')
  await page.waitForSelector('.desktop-sidebar a[href="#/tasks?view=workflows"]', { visible:true })
  await click('.sidebar-toggle')
  await page.waitForSelector('.sh-console[data-compact]', { visible:true })
  await click('.sidebar-toggle')
  await page.waitForSelector('.sh-console:not([data-compact])', { visible:true })
  evidenceIndex.checks.sidebar = true

  const permission = '.mode-button'
  const initialProjectResponse = await page.evaluate(async()=>fetch('/api/projects').then(result=>result.json()))
  assert.deepEqual(initialProjectResponse.workspaces, [])
  for (const [option, expected] of [[0,'review'],[2,'fast'],[1,'auto']]) {
    await click(permission)
    assert.equal(await page.$$('.permission-row').then(items=>items.length), 3)
    const result = await response('/api/platform/policy', async () => {
      await click('.permission-row:nth-of-type(' + (option + 1) + ')')
      if (expected === 'fast') await click(test('confirm-dialog-confirm'))
    })
    assert.equal(result.mode, expected)
    await page.waitForSelector(permission + '[data-mode="' + expected + '"]')
  }
  await click(permission)
  await screenshot('permission-light.zh-CN.png')
  await click(permission)
  evidenceIndex.checks.permissionModes = ['review','fast','auto']

  await click(test('workbench-workflow-draft'))
  await fill(workflow('draft-prompt'), 'Review a project, check the results and summarize the next steps.')
  const draft = await response('/api/workflows/draft', () => click(workflow('draft-submit')))
  assert.equal(draft.graph.version, 2)
  await page.waitForFunction(id => location.hash.includes('draftId=' + encodeURIComponent(id)), {}, draft.graph.id)
  await page.waitForSelector(workflow('editor') + ' [data-lane-id]', { visible:true })
  await screenshot('draft-light.zh-CN.png')
  evidenceIndex.checks.workbenchDraft = true

  await page.keyboard.down('Control')
  await page.keyboard.press('k')
  await page.keyboard.up('Control')
  await click(test('command-workflow-draft'))
  await fill(workflow('draft-prompt'), 'Plan a short quality review for the repository.')
  const command = await response('/api/workflows/draft', () => click(workflow('draft-submit')))
  assert.equal(command.graph.version, 2)
  await page.waitForFunction(id => location.hash.includes('draftId=' + encodeURIComponent(id)), {}, command.graph.id)
  evidenceIndex.checks.commandDraft = true
  const fixture = join(temp, 'workflow.json')
  writeFileSync(fixture, JSON.stringify(graph))
  const input = await page.waitForSelector(workflow('file'))
  await input.uploadFile(fixture)
  await input.dispose()
  await page.waitForSelector('[data-node-id="dispatch"]', { visible:true })
  await click(workflow('fit'))
  const from = await bbox('[data-node-id="action"]')
  const destination = await bbox('[data-lane-id="verify"]')
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(destination.x + destination.width / 2, from.y + from.height / 2 + 10, { steps:24 })
  await page.mouse.up()
  await page.waitForSelector('[data-node-id="action"][data-node-lane="verify"]')
  assert.equal(await page.$(workflow('cli-device')), null)
  await click(workflow('lane-review'))
  await page.waitForSelector(workflow('lane-panel'))
  await fill(test('lane-name'), 'Review station A')
  await click(workflow('lane-verify'))
  await page.select(test('lane-tool'),'deepseekHarness')
  await page.waitForFunction(()=>document.querySelector('[data-lane-id="verify"]')?.textContent?.includes('DeepSeek'))
  await click(workflow('layout'))
  await click(workflow('fit'))
  await page.waitForSelector('path[data-edge-id="repeat"]')
  await screenshot('swimlanes-light.zh-CN.png')
  evidenceIndex.checks.crossLaneDrag = true
  evidenceIndex.checks.loopEdgePresent = true

  stage = 'save workflow through the editor'
  const saved = await response('/api/workflows/save', () => click(workflow('save')))
  assert.equal(saved.graph.nodes.find(node=>node.id==='action').laneId, 'verify')
  assert.ok(saved.graph.nodes.every(node=>!Object.hasOwn(node,'target') && !Object.hasOwn(node,'agentId')))
  assert.equal(saved.graph.lanes.find(lane=>lane.id==='review').label, 'Review station A')
  assert.equal(saved.graph.lanes.find(lane=>lane.id==='verify').binding.target.tool,'deepseekHarness')
  assert.deepEqual(saved.graph.edges.map(({from,to})=>[from,to]),graph.edges.map(({from,to})=>[from,to]))
  evidenceIndex.checks.headerTool='deepseekHarness'
  stage = 'configure run and replace a lane binding'
  await click(workflow('run'))
  await page.waitForSelector(workflow('run-dialog') + '[open]')
  await click(workflow('run-dialog') + ' .domain-details:nth-of-type(2) > button')
  await fill(workflow('run-dialog') + ' ' + test('lane-workspace'), 'replacement-checkout')
  stage = 'trigger the saved revision'
  const run = await response('/api/workflows/trigger', () => click(workflow('trigger-confirm')))
  assert.equal(run.plan.revision, saved.revision)
  assert.equal(run.plan.hash, saved.hash)
  assert.equal(run.plan.bindings.review.target.workspaceId, 'replacement-checkout')
  assert.equal(saved.graph.lanes.find(lane=>lane.id==='review').binding.target.workspaceId, 'checkout')
  evidenceIndex.checks.runRebinding = true
  await page.waitForFunction(id=>location.hash.includes('runId=' + encodeURIComponent(id)), {}, run.id)
  await page.waitForSelector(workflow('run-tree'), { visible:true })
  await page.waitForSelector(workflow('decision-approve'), { visible:true })
  await page.waitForSelector('.desktop-sidebar [data-type="approvals"]',{visible:true})
  assert.equal(await page.$eval('.desktop-sidebar [data-type="approvals"]',badge=>badge.textContent.trim()),'1')
  stage = 'open a second authenticated tab'
  peer = await browser.newPage()
  await peer.setViewport(evidenceIndex.viewport)
  await peer.setRequestInterception(true)
  intercept(peer, origin)
  await peer.goto(origin + '/#/tasks?view=workflows&runId=' + encodeURIComponent(run.id), {waitUntil:'domcontentloaded'})
  await peer.waitForSelector(workflow('decision-approve'), { visible:true })
  stage = 'submit both approval decisions'
  decideBarrier = []
  const answers = [page, peer].map(candidate => candidate.waitForResponse(res => new URL(res.url()).pathname === '/api/workflows/decide' && res.request().method() === 'POST'))
  const clicks = (async()=>{
    await page.bringToFront()
    await page.click(workflow('decision-approve'))
    await click(test('confirm-dialog-confirm'))
    await peer.bringToFront()
    await peer.click(workflow('decision-approve'))
    const confirmation = await peer.waitForSelector(test('confirm-dialog-confirm'), {visible:true})
    await confirmation.click()
  })()
  const [decisions] = await Promise.all([Promise.all(answers), clicks])
  const decisionStatuses = decisions.map(result => result.status())
  assert.equal(decisionStatuses.filter(status=>status>=200&&status<300).length, 1)
  evidenceIndex.checks.concurrentApprovalStatuses = decisionStatuses.sort((a,b)=>a-b)
  stage = 'observe coordinator child tasks'
  await peer.close()
  peer = undefined
  await page.waitForSelector(workflow('run-tree') + ' [data-child-id]', { timeout:20000 })
  await page.waitForSelector('.desktop-sidebar [data-type="approvals"]',{hidden:true})
  evidenceIndex.checks.runChildCount = await page.$$eval(workflow('run-tree') + ' [data-child-id]', elements=>elements.length)
  assert.equal(evidenceIndex.checks.runChildCount, 2)

  await click('button[aria-label="选项"]')
  await click('[data-theme-toggle]')
  await click('[data-language]')
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.documentElement.lang === 'en-US')
  await screenshot('run-tree-dark.en-US.png')
  await click(workflow('edit-mode'))
  await click(workflow('fit'))
  await screenshot('swimlanes-dark.en-US.png')
  evidenceIndex.checks.retainedRunDeepLink = true

  stage = 'register and bind two repositories'
  await location('/projects')
  await page.waitForSelector(test('project-workspaces'))
  for (const repository of repositories) {
    await click(test('project-register-repository'))
    await fill(test('project-repo-id'), repository.id)
    await fill(test('project-remote'), repository.remote)
    if(repository.id==='frontend') await fill(test('project-baseline'),repository.baseline)
    else await fill(test('project-basis'),repository.basis)
    await response('/api/projects', () => click(test('project-submit')))
    await click('[data-repository-id="' + repository.id + '"] ' + test('project-bind'))
    const scan = await response('/api/projects', () => click(test('project-scan')))
    assert.equal(scan.candidates.length, 1)
    await fill(test('project-location'), scan.candidates[0])
    await click(test('project-confirm-binding'))
    await response('/api/projects', () => click(test('project-submit')))
  }
  await click(test('project-new'))
  await fill(test('project-id'), 'delivery-workspace')
  for (const repository of repositories) await click('input[value="' + repository.id + '"]')
  await response('/api/projects', () => click(test('project-submit')))
  await page.waitForSelector(test('project-details'))
  assert.match(await page.$eval(test('project-details'), el=>el.textContent), /frontend.*backend|backend.*frontend/s)
  evidenceIndex.checks.projectRepositories = repositories.map(item=>item.id)
  await screenshot('projects-dark.en-US.png')

  stage = 'pin an enabled plugin page'
  await location('/plugins')
  await page.waitForSelector('.domain-header h1',{visible:true})
  const pluginPages = await page.evaluate(async()=>fetch('/api/plugins').then(result=>result.json()))
  const pinnedPage = pluginPages.pages.find(item=>item.enabled&&item.pinned) ?? pluginPages.pages.find(item=>item.enabled)
  assert.ok(pinnedPage, 'The host exposes an enabled plugin page')
  await location('/plugins?plugin=' + encodeURIComponent(pinnedPage.id))
  await page.waitForSelector(test('plugin-page-pin'),{visible:true})
  if (pinnedPage.pinned) await response('/api/platform/pin',()=>click(test('plugin-page-pin')))
  await response('/api/platform/pin',()=>click(test('plugin-page-pin')))
  const pinSelector = '.desktop-sidebar .pin-link[href$="plugin=' + encodeURIComponent(pinnedPage.id) + '"]'
  await page.waitForSelector(pinSelector,{visible:true})
  assert.equal(await page.$$(pinSelector).then(items=>items.length),1)
  evidenceIndex.checks.uniquePluginPin = true
  assert.deepEqual(errors, [])
  writeFileSync(join(evidence,'workflow-interactions.json'), JSON.stringify(evidenceIndex, null, 2) + '\n')
  rmSync(join(evidence,'workflow-failure.png'), { force:true })
  console.log(JSON.stringify(evidenceIndex))
} catch (error) {
  console.error('Browser test stage:', stage, error)
  if (page) {
    console.error(errors, await page.evaluate(() => document.body.innerText.slice(0,1800)).catch(()=> ''))
    await page.screenshot({ path:join(evidence,'workflow-failure.png') }).catch(()=>{})
  }
  throw error
} finally {
  await browser?.close()
  await host?.close()
  rmSync(temp, { recursive:true, force:true, maxRetries:5 })
}
