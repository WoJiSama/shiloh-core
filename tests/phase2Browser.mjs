// Production assets, real local standard host and a disposable SQLite database.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer'
import { initializeStandardHost, openStandardHost } from '../dist/backend/bootstrap/standaloneStandardHost.js'
import { readStandaloneAgentConfig } from '../dist/backend/bootstrap/standaloneAgentConfig.js'
import { scanVisibleDom, jargonPattern } from '../scripts/check-jargon.mjs'


// These expectations are independent of the app's translations and the jargon regex.
// A loading state or a missing capability must not count as a passing scan.
const pluginInventory = {
  'zh-CN': {
    '核心扩展': ['仅读取','受限修改','需要确认'],
    'MCP 工具连接': ['仅读取','受限修改','需要确认'],
    '中台状态监测': ['查看运行状态'],
    '批量状态监测': ['汇总运行状态'],
    '中台巡检': ['统计巡检指标'],
    '批量中台巡检': ['查看巡检汇总'],
  },
  'en-US': {
    'Core extensions': ['Read-only','Limited write','Needs confirmation'],
    'MCP connector': ['Read-only','Limited write','Needs confirmation'],
    'Hub monitoring': ['View hub health'],
    'Batch monitoring': ['Summarize hub health'],
    'Hub inspection': ['Count inspection results'],
    'Batch hub inspection': ['View inspection summary'],
  },
}

async function checkPluginLabels(page, lang, label, scan) {
  const expected = pluginInventory[lang]
  await page.waitForFunction(count => document.querySelectorAll('main .plugin-row h3').length >= count,
    {}, Object.keys(expected).length)
  const cards = await page.$$eval('main .plugin-row', rows => rows.map(row => ({
    name: row.querySelector('h3').innerText.trim(),
    badges: [...row.querySelectorAll('.domain-actions .domain-badge')].map(badge => badge.innerText.trim()),
  })))
  const tabs = await page.$$('main .domain > nav button')
  const names = await Promise.all(tabs.map(tab => tab.evaluate(el => el.innerText.trim())))
  assert.deepEqual(names.slice(1), cards.map(card => card.name), label+' tab titles')
  for (const [name, badges] of Object.entries(expected)) {
    assert.deepEqual(cards.find(card => card.name === name)?.badges, badges, label+' '+name)
    const button = tabs[names.indexOf(name)]
    await button.click()
    await page.waitForFunction(title =>
      document.querySelector('main article:nth-of-type(2) h2')?.innerText.trim() === title, {}, name)
    await scan(label+' '+name)
  }
  await tabs[0].click()
  await page.waitForSelector('main article:nth-of-type(2)', {hidden:true})
  return Object.keys(expected).length
}

async function verifyScanner(browser) {
  const probe = await browser.newPage()
  try {
    await probe.setContent('<span title="D1_foo" aria-description="E25_bar">core-extensions.L0_READ</span>' +
      '<span aria-label="R5_ext">L1_SAFE_WRITE L2_CONFIRM_REQUIRED</span>' +
      '<span hidden>L0_READ</span><span data-shiloh-raw-content>R0</span><p>Read-only model2</p>')
    const matches = await probe.evaluate(scanVisibleDom, jargonPattern)
    assert.deepEqual(matches.map(hit => hit.term).sort(), [
      'D1', 'E25', 'L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED', 'R5',
    ])
    return matches.length
  } finally { await probe.close() }
}

// Separate fixture page. The matrix above uses the real Hub and its actual device inventory.
async function verifyLivePrivacy(browser, origin) {
  const fixture = await browser.newPage()
  const sentinel = 'private-live-' + randomUUID()
  try {
    await fixture.evaluateOnNewDocument((marker) => {
      const realFetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href)
        if (url.origin !== location.origin) return realFetch(input, init)
        if (url.pathname === '/api/task-center' && !url.search) {
          return Promise.resolve(Response.json({
            selfDeviceId: 'fixture-hub',
            sessions: [{
              workspaceId: 'fixture-workspace', deviceId: 'fixture-device', profileId: 'fixture-profile',
              sessionId: 'fixture-session', provider: 'codex', count: 0, updatedAt: Date.now(),
              archived: false, briefing: false, content: true, remoteWatch: true,
            }],
            tasks: [{
              taskId: 'fixture-task', workspaceId: 'fixture-workspace', deviceId: 'fixture-device',
              job: { profileId: 'fixture-profile', sessionId: 'fixture-session' },
              runs: [{ executionId: 'fixture-execution', status: 'running' }],
            }],
          }))
        }
        if (url.pathname === '/api/task-center/watch' && url.searchParams.get('executionId') === 'fixture-execution') {
          const cursor = { watchId: 'fixture-watch', epoch: 1, seq: 0 }
          const stream = new ReadableStream({
            start(controller) {
              const frames = [
                ['watch', { ...cursor, seq: -1 }],
                ['live', { ...cursor, kind: 'output', text: marker }],
              ]
              controller.enqueue(new TextEncoder().encode(frames.map(([type, data]) =>
                'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n',
              ).join('')))
              init.signal.addEventListener('abort', () => { window.fixtureWatchStopped = true }, { once: true })
            },
          })
          return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
        }
        return realFetch(input, init)
      }
    }, sentinel)
    await fixture.goto(origin + '/?live-privacy-fixture=1#/sessions', { waitUntil: 'domcontentloaded' })
    const control = async (label) => (await fixture.waitForFunction((text) =>
      [...document.querySelectorAll('main button')].find((button) => button.textContent.trim() === text),
    { timeout: 30000 }, label)).asElement()
    await fixture.waitForSelector('main[data-domain="/sessions"] h1', { timeout: 30000 })
    const english = await fixture.evaluate(() => document.documentElement.lang === 'en-US')
    await (await control(english ? 'Start watching' : '开始观看')).click()
    await fixture.waitForFunction((marker) => document.querySelector('main [role="log"]')?.innerText.includes(marker), {}, sentinel)
    await (await control(english ? 'Stop watching' : '停止观看')).click()
    await fixture.waitForFunction((marker) => window.fixtureWatchStopped && !document.querySelector('main').innerText.includes(marker), {}, sentinel)
    const locations = await fixture.evaluate(async (marker) => {
      const found = []
      const seen = new WeakSet()
      async function contains(value) {
        if (typeof value === 'string') return value.includes(marker)
        if (!value || typeof value !== 'object' || seen.has(value)) return false
        seen.add(value)
        if (value instanceof Blob) return (await value.text()).includes(marker)
        if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return new TextDecoder().decode(value).includes(marker)
        const children = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : [...Object.keys(value), ...Object.values(value)]
        for (const child of children) if (await contains(child)) return true
        return false
      }
      const inspect = async (location, value) => { if (await contains(value)) found.push(location) }
      for (const [name, storage] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]]) {
        for (const key of Object.keys(storage)) await inspect(name, [key, storage.getItem(key)])
      }
      for (const name of await caches.keys()) {
        await inspect('Cache Storage name', name)
        const cache = await caches.open(name)
        for (const request of await cache.keys()) {
          const response = await cache.match(request)
          await inspect('Cache Storage entry', [request.url, [...request.headers], response?.url,
            response && [...response.headers], response && await response.text()])
        }
      }
      const result = (request) => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      for (const { name } of await indexedDB.databases()) {
        await inspect('IndexedDB name', name)
        const db = await result(indexedDB.open(name))
        try {
          for (const store of db.objectStoreNames) {
            const objectStore = db.transaction(store, 'readonly').objectStore(store)
            const [keys, values] = await Promise.all([result(objectStore.getAllKeys()), result(objectStore.getAll())])
            await inspect('IndexedDB entry', [store, keys, values])
          }
        } finally { db.close() }
      }
      return found
    }, sentinel)
    assert.deepEqual(locations, [], 'Live browser fixture text persisted after stopping observation')
    return { mode: 'production-page-browser-fixture', displayed: true, stopped: true, persisted: locations }
  } finally {
    await fixture.close()
  }
}

const dir=mkdtempSync(resolve('.build-browser-'))
const configFile=join(dir,'agent-config.sqlite')
const stopped=new AbortController()
const target=resolve('.build-p2/dom')
mkdirSync(target,{recursive:true})
let host,browser,page,checks=0,dialogs=0
const errors=[]
try {
  initializeStandardHost(configFile)
  const config=readStandaloneAgentConfig(configFile,{})
  config.console={...config.console,port:0,frontendDir:resolve('console/frontend/dist')}
  host=await openStandardHost(config, { hostMode: 'compat', signal:stopped.signal,onLost:()=>stopped.abort()})
  const origin='http://127.0.0.1:'+host.address.port
  const executablePath=process.env.CHROME_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(existsSync)
  browser=await puppeteer.launch({headless:true,executablePath,userDataDir:join(dir,'chromium'),args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']})
  const scannerControls=await verifyScanner(browser)
  const pluginScreenshots={}
  let pluginTabs=0, pluginViews=0
  page=await browser.newPage()
  await page.evaluateOnNewDocument(()=>{
    const Native=window.Notification
    window.observedNotifications=[]
    if (Native) window.Notification=new Proxy(Native,{
      construct(Target,args) {
        window.observedNotifications.push([args[0],args[1]?.body])
        return Reflect.construct(Target,args)
      }
    })
  })
  let failRead=false
  page.on('request',r=>{
    if (!r.url().startsWith(origin+'/') && !/^(data:|blob:)/.test(r.url())) { errors.push('external request');if(failRead)void r.abort();return }
    if (!failRead) return
    if(failRead&&r.url()===origin+'/api/account-pool') {void r.respond({status:503,contentType:'application/json',body:'{"error":"unavailable","code":"unavailable"}'});return}
    void r.continue()
  })
  page.on('pageerror',e=>errors.push(e.message))
  page.on('response',res=>{if(res.status()>=400&&!failRead)errors.push(res.status()+' '+res.url())})
  page.on('console',entry=>{if(entry.type()==='error'&&!failRead)errors.push(entry.text())})
  await page.goto(origin+'/')
  await page.waitForSelector('.auth-page')
  assert.equal(await page.evaluate(async()=> (await fetch('/api/auth/setup',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({username:'operator',password:crypto.randomUUID()})})).status),200)
  const domains=['overview','workspace','tasks','sessions','devices','models','plugins','settings']
  const wait=ms=>new Promise(done=>setTimeout(done,ms))
  const scan=async label=>{
    const jargon=await page.evaluate(scanVisibleDom,jargonPattern)
    assert.deepEqual(jargon,[],label+' '+JSON.stringify(jargon))
    const state=await page.evaluate(()=>{
      const root=document.querySelector('main')
      const copy=document.body.innerText+' '+[...document.querySelectorAll('input,[aria-label],[title]')]
        .filter(e=>e.getClientRects().length&&!e.closest('[data-shiloh-raw-content]'))
        .flatMap(e=>['placeholder','title','aria-label'].map(k=>e.getAttribute(k))).join(' ')
      return {lang:document.documentElement.lang,heading:root.querySelector('h1')?.textContent,
        width:document.documentElement.scrollWidth,viewport:innerWidth,copy}
    })
    assert.ok(state.heading,label+' missing heading')
    assert.ok(state.width<=state.viewport+1,label+' overflow '+state.width)
    if(state.lang==='en-US') assert.doesNotMatch(state.copy.replaceAll('中文',''),/[\u3400-\u9fff]/u,label+' '+state.copy.slice(0,800))
    assert.doesNotMatch(state.copy,/\b(?:nav|common|shell|status|public)\.[a-zA-Z]/u)
    const notifications=await page.evaluate(()=>window.observedNotifications)
    assert.doesNotMatch(JSON.stringify(notifications),new RegExp(jargonPattern,'iu'))
    assert.deepEqual(notifications,[],label+' unexpected unsolicited notification')
    assert.deepEqual(errors,[],label+' '+errors.join(', '))
  }
  for (const width of [1440,768,320]) for (const lang of ['zh-CN','en-US']) for (const theme of ['light','dark']) {
    await page.setViewport({width,height:940})
    await page.evaluate((l,t)=>{localStorage.setItem('shiloh-ui-locale',l);localStorage.setItem('shiloh-ui-theme',t)},lang,theme)
    await page.goto(origin+'/?matrix='+width+lang+theme+'#/overview',{waitUntil:'domcontentloaded'})
    for(const id of domains) {
      const label=[width,lang,theme,id].join('-')
      await page.evaluate(domain=>{location.hash='/'+domain},id)
      await page.waitForSelector('main[data-domain="/'+id+'"] .domain h1',{timeout:30000})
      await page.waitForFunction((l,t)=>document.documentElement.lang===l&&document.documentElement.dataset.theme===t,{},lang,theme)
      if (id==='overview') {
        await page.waitForFunction(()=>!document.querySelector('main [role="status"]') &&
          document.querySelectorAll('main .domain-empty').length>=1, {timeout:30000})
      }
      if (id==='settings') {
        await page.waitForSelector('main option[value="auto_quiet"]')
        assert.equal(await page.evaluate(()=>document.querySelector('main option[value="auto_quiet"]').selected &&
          !document.querySelector('main input[type=checkbox]:checked')),true)
      }
      await wait(170)
      await scan(label)
      if (id==='plugins') {
        pluginTabs+=await checkPluginLabels(page,lang,label,scan)
        pluginViews++
        console.log('Plugin inventory',label,'and all six tabs passed')
      }
      if (['models','overview'].includes(id)) {
        const rings=await page.$$eval('main svg[role=img] circle[stroke-dasharray="4 3"]',els=>els.length)
        assert.equal(rings,4,label+' unknown quota')
      }
      if(['tasks','models'].includes(id)) {
        await page.click('main .domain-header button[data-tone=brand]')
        await page.waitForSelector('dialog[open]',{timeout:3000})
        await scan(label+' dialog')
        await page.keyboard.press('Escape')
        dialogs++
      }
      if(width===1440&&theme==='light'&&(lang==='zh-CN'||id==='plugins')) {
        const name=lang==='zh-CN'?id+'.png':'plugins.en-US.png'
        const bytes=await page.screenshot({path:join(target,name),fullPage:true})
        if(id==='plugins') pluginScreenshots[name]=createHash('sha256').update(bytes).digest('hex')
      }
      checks++
    }
    console.log('DOM',width,lang,theme,checks)
  }
  assert.equal(checks,96)
  assert.equal(pluginViews,12)
  assert.equal(pluginTabs,72)
  await page.keyboard.down('Control');await page.keyboard.press('k');await page.keyboard.up('Control')
  await page.waitForSelector('.search-modal input',{timeout:3000})
  await scan('commands')
  await page.keyboard.press('Escape')
  await wait(320)
  failRead=true
  await page.setBypassServiceWorker(true)
  await page.setRequestInterception(true)
  const [failure] = await Promise.all([
    page.waitForResponse(response=>response.url()===origin+'/api/account-pool'),
    page.goto(origin+'/?failure=1#/models',{waitUntil:'domcontentloaded'}),
  ])
  assert.equal(failure.status(),503)
  await page.waitForSelector('main[data-domain="/models"] [role=alert]',{visible:true})
  assert.match(await page.$eval('main [role=alert]',el=>el.innerText),/The service is temporarily unavailable/u)
  await scan('failed account pool')
  const persisted=await page.evaluate(async()=>({local:Object.keys(localStorage),session:Object.keys(sessionStorage),
    databases:(await indexedDB.databases()).map(db=>db.name),caches:await caches.keys()}))
  assert.doesNotMatch(JSON.stringify(persisted),/cli[-_]|live[-_]|transcript|briefing|watchId/i)
  await page.setRequestInterception(false)
  await page.setBypassServiceWorker(false)
  failRead=false
  const livePrivacy=await verifyLivePrivacy(browser,origin)
  console.log(JSON.stringify({checks,dialogs,errors,scannerControls,pluginViews,pluginTabs,pluginScreenshots,unknownQuota:true,empty:true,errorState:true,errorStatus:failure.status(),storage:persisted,livePrivacy}))
} catch(e) {
  if(page) {
    console.error(errors,await page.evaluate(()=>document.body.innerText.slice(0,1200)).catch(()=>''));await page.screenshot({path:join(target,'failure.png')}).catch(()=>{})
  }
  throw e
} finally {
  await browser?.close()
  await host?.close()
  rmSync(dir,{recursive:true,force:true,maxRetries:5})
}
