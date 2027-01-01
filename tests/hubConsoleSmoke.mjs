// Local production frontend + real, isolated standard Hub. Never opens a non-loopback URL.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import puppeteer from 'puppeteer'
import { initializeStandardHost, openStandardHost } from '../dist/backend/bootstrap/standaloneStandardHost.js'
import { readStandaloneAgentConfig } from '../dist/backend/bootstrap/standaloneAgentConfig.js'

import { runV2AgentEvaluation } from '../dist/backend/modules/kernel/infrastructure/v2AgentEvaluation.js'
import { reviewFixture } from './helpers/reviewFixture.mjs'
const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT || '.'), '.build-hub-ui-'))
let host, browser
try {
  const file = path.join(root,'agent-config.sqlite')
  process.env.SHILOH_EVAL_REPORT=path.join(root,'offline.json')
  fs.writeFileSync(process.env.SHILOH_EVAL_REPORT,JSON.stringify(await runV2AgentEvaluation()))
  process.env.SHILOH_AUTOMATION_RULES=JSON.stringify([{id:'local',workspaceId:'local',repositoryId:'sample',targetRef:'refs/heads/main',
    source:{kind:'cron',expression:'0 9 * * 1',timezone:'Asia/Shanghai',missed:'skip',retrigger:'skip',concurrency:1}}])
  const review=reviewFixture(root)
  process.env.SHILOH_REVIEW_WORKSPACES=review.config
  initializeStandardHost(file)
  const config = readStandaloneAgentConfig(file,{})
  config.console = { ...config.console, port: 0 }
  const controller = new AbortController()
  host = await openStandardHost(config, { hostMode: 'compat', signal: controller.signal, onLost: () => controller.abort() })
  const endpoint = 'http://127.0.0.1:' + host.address.port
  const setup = await fetch(endpoint + '/api/auth/setup', { method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({ username:'operator',password:'offline-fixture-only-pass' }) })
  assert.equal(setup.status,200)
  const [name,value] = setup.headers.get('set-cookie').split(';')[0].split('=')
  browser = await puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    args: process.env.SHILOH_TEST_ISOLATED_WINDOWS === '1' ? ['--no-sandbox','--disable-gpu','--disable-background-networking'] : [] })
  await browser.setCookie({name,value,url:endpoint,httpOnly:true})
  const page = await browser.newPage()
  const errors = []
  await page.setRequestInterception(true)
  page.on('request', r => {
    if (r.url().startsWith(endpoint + '/') || /^(data|blob):/u.test(r.url())) return r.continue()
    errors.push('blocked outbound request')
    return r.abort()
  })
  page.on('pageerror', e => errors.push(e.message))
  await page.setViewport({ width: 1300, height: 800 })
  page.setDefaultTimeout(12000)
  const click = async label => {
    const handle = await page.waitForFunction(text => [...document.querySelectorAll('button')].find(button =>
      button.innerText.trim() === text && !button.disabled && button.getBoundingClientRect().width), {}, label)
    await handle.asElement().click()
    await handle.dispose()
  }
  await page.goto(endpoint + '/#/devices/access')
  await click('生成一次性邀请')
  const link = await page.waitForFunction(() => [...document.querySelectorAll('input')].find(input => input.value.startsWith('shiloh://'))?.value)
  const encoded = new URL(await link.jsonValue()).searchParams.get('bundle')
  const invite = JSON.parse(Buffer.from(encoded, 'base64url'))
  assert.equal(invite.hub, endpoint)
  const claim = await fetch(endpoint + '/device/v2/enroll', { method: 'POST', headers: { 'content-type':'application/json' },
    body: JSON.stringify({ invitationId: invite.invitationId, secret: invite.secret, name: 'Local desktop',
      platform: 'windows', tokenSha256: createHash('sha256').update(randomBytes(32)).digest('hex') }) })
  assert.equal(claim.status,200)
  const { deviceId, verificationCode } = await claim.json()
  await click('刷新登记')
  await page.waitForSelector('input[inputmode=numeric]')
  await page.type('input[inputmode=numeric]', verificationCode)
  const updated = page.waitForResponse(r => r.url() === endpoint + '/api/enrollment/decision')
  await click('同意登记')
  assert.equal((await updated).status(),200)
  const devices = await page.evaluate(() => fetch('/api/enrollment').then(r => r.json()))
  assert.equal(devices.devices.find(r => r.deviceId === deviceId).status, 'approved')
  await click('刷新节点')
  await page.waitForFunction(()=>document.querySelector('.nodes .node-card')?.innerText.includes('Local desktop'))
  assert.deepEqual(await page.$$eval('.nodes .tier > h4',nodes=>nodes.map(n=>n.innerText.trim())),['桌面客户端','无头代理','SSH 接入'])
  await click('查看文件')
  await page.waitForSelector('.transfer input[type=file]')
  const uploaded=page.waitForResponse(r=>r.request().method()==='PUT' && r.url().startsWith(endpoint+'/api/transfers/files/'))
  await page.evaluate(()=>{
    const input=document.querySelector('.transfer input[type=file]')
    const items=new DataTransfer()
    items.items.add(new File(['offline transfer'], 'sample.html', {type:'text/html'}))
    input.files=items.files
    input.dispatchEvent(new Event('change',{bubbles:true}))
  })
  assert.equal((await uploaded).status(),200)
  await page.waitForFunction(()=>document.querySelector('.transfer')?.innerText.includes('sample.html'))
  await click('查看剪贴栏')
  await page.waitForSelector('.transfer textarea')
  await page.type('.transfer textarea','fixture note <b>value</b>')
  await click('发送文本')
  await page.waitForFunction(()=>document.querySelector('.transfer pre')?.textContent.includes('<b>value</b>'))
  assert.equal(await page.$('.transfer pre b'),null)
  for (const width of [1300,736,360]) {
    await page.setViewport({ width, height:800 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1))
  }
  await click('收起并清空视图')
  await page.waitForFunction(()=>!document.querySelector('.transfer pre'))
  await page.goto(endpoint + '/#/tasks/automation')
  await page.waitForSelector('.task-center .metrics')
  await page.evaluate(() => [...document.querySelectorAll('.task-center .n-tabs-tab')].find(tab => tab.textContent.includes('额度与档案')).click())
  await page.waitForSelector('.task-center [aria-label="额度与档案"]')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1))
  await page.evaluate(() => [...document.querySelectorAll('.task-center .n-tabs-tab')].find(tab => tab.textContent.includes('会话中心')).click())
  const discovery = page.waitForResponse(r => r.url() === endpoint + '/api/task-center/action')
  await click('发现本机会话')
  assert.equal((await discovery).status(),200)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1))
  await page.setViewport({width:1300,height:850})
  await page.evaluate(() => [...document.querySelectorAll('.task-center .n-tabs-tab')].find(tab => tab.textContent.includes('代码评审')).click())
  await click('浏览目录')
  await click('sample.txt')
  await page.waitForFunction(()=>document.querySelector('.development pre')?.innerText.includes('<b>review</b>'))
  assert.equal(await page.$('.development b'),null)
  await click('查看变更')
  await page.waitForSelector('.development .added')
  await page.click('.development .added')
  await page.type('.development textarea[aria-label="评审意见"]','review body')
  await click('存为草稿')
  await click('本地发布（1）')
  await page.waitForFunction(()=>document.querySelector('.development article')?.innerText.includes('Open'))
  for (const width of [1300,736,360]) {
    await page.setViewport({width,height:800})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Review '+width)
  }
  await page.setViewport({width:1300,height:800})
  const switchTab=label=>page.evaluate(name=>[...document.querySelectorAll('.task-center .n-tabs-tab')].find(tab=>tab.textContent.includes(name)).click(),label)
  await switchTab('事件规则')
  await click('授权只读分析')
  await click('确认授权')
  await page.waitForFunction(()=>document.querySelector('.rules')?.innerText.includes('停用'))
  await switchTab('修复与版本诊断')
  await page.waitForFunction(()=>document.querySelector('.repair-panel')?.innerText.includes('未启用'))
  for(const width of [1300,736,360]){
    await page.setViewport({width,height:800})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Repair '+width)
  }
  await page.setViewport({width:1300,height:800})
  await switchTab('评测报告')
  await page.waitForFunction(()=>document.querySelector('.evaluation')?.innerText.includes('unknown_write_overwrite'))
  for(const width of [1300,736,360]){
    await page.setViewport({width,height:800})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Evaluation '+width)
  }
  assert.deepEqual(errors,[])
  console.log('Passed authenticated Hub enrollment, transfers, tasks, line review, approvals, repair diagnostics and evaluations at three widths')
} finally {
  await browser?.close()
  await host?.close()
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
}
