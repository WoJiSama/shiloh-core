// Production assets, real local standard host and a disposable SQLite database.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer'
import { initializeStandardHost, openStandardHost } from '../dist/backend/bootstrap/standaloneStandardHost.js'
import { readStandaloneAgentConfig } from '../dist/backend/bootstrap/standaloneAgentConfig.js'
import { scanVisibleDom, jargonPattern } from '../scripts/check-jargon.mjs'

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
  host=await openStandardHost(config,{signal:stopped.signal,onLost:()=>stopped.abort()})
  const origin='http://127.0.0.1:'+host.address.port
  const executablePath=process.env.CHROME_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(existsSync)
  browser=await puppeteer.launch({headless:true,executablePath,userDataDir:join(dir,'chromium'),args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']})
  page=await browser.newPage()
  await page.setRequestInterception(true)
  let failRead=false
  page.on('request',r=>{
    if (!r.url().startsWith(origin+'/') && !/^(data:|blob:)/.test(r.url())) { errors.push('external request');void r.abort();return }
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
    assert.deepEqual(errors,[],label+' '+errors.join(', '))
  }
  for (const width of [1440,768,320]) for (const lang of ['zh-CN','en-US']) for (const theme of ['light','dark']) {
    await page.setViewport({width,height:940})
    await page.evaluate((l,t)=>{localStorage.setItem('shiloh-ui-locale',l);localStorage.setItem('shiloh-ui-theme',t)},lang,theme)
    await page.goto(origin+'/?matrix='+width+lang+theme+'#/overview',{waitUntil:'domcontentloaded'})
    for(const id of domains) {
      const label=[width,lang,theme,id].join('-')
      await page.evaluate(domain=>{location.hash='/'+domain},id)
      await page.waitForSelector('main[data-domain="/'+id+'"] .domain h1',{timeout:9000})
      await page.waitForFunction((l,t)=>document.documentElement.lang===l&&document.documentElement.dataset.theme===t,{},lang,theme)
      await wait(170)
      await scan(label)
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
      if(width===1440&&theme==='light'&&lang==='zh-CN') await page.screenshot({path:join(target,id+'.png'),fullPage:true})
      checks++
    }
    console.log('DOM',width,lang,theme,checks)
  }
  assert.equal(checks,96)
  await page.keyboard.down('Control');await page.keyboard.press('k');await page.keyboard.up('Control')
  await page.waitForSelector('.search-modal input',{timeout:3000})
  await scan('commands')
  await page.keyboard.press('Escape')
  await wait(320)
  failRead=true
  await page.goto(origin+'/?failure=1#/models',{waitUntil:'domcontentloaded'})
  await page.waitForSelector('main [role=alert]',{timeout:6000})
  await scan('failed account pool')
  const persisted=await page.evaluate(async()=>({local:Object.keys(localStorage),session:Object.keys(sessionStorage),
    databases:(await indexedDB.databases()).map(db=>db.name),caches:await caches.keys()}))
  assert.doesNotMatch(JSON.stringify(persisted),/cli[-_]|live[-_]|transcript|briefing|watchId/i)
  console.log(JSON.stringify({checks,dialogs,errors,unknownQuota:true,empty:true,errorState:true,storage:persisted}))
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
