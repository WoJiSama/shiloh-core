// Built-asset browser QA against loopback fixtures only. Never loads production config or calls Docker/Redis.
// Usage: npm run console:build && node tests/consoleFrontendSmoke.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer'
import YAML from 'yaml'
import { buildSchemaConfigView, prepareSchemaUpdates } from '../console/lib/schemaConfig.js'
import { buildGroupAdminDefaultsView, buildGroupAdminView } from '../dist/backend/adapters/config/groupAdminConfig.js'
import { groupAdminStatus } from '../dist/backend/modules/groupAdmin/domain/groupAdminPolicy.js'
import conversationSchema from '../dist/backend/modules/config/domain/schemas/shared/conversation.js'
import reasoningSchema from '../dist/backend/modules/config/domain/schemas/shared/reasoning.js'
import personaSchema from '../dist/backend/modules/config/domain/schemas/shared/persona.js'
import pipelineSchema from '../dist/backend/modules/config/domain/schemas/shared/messagePipeline.js'
import riskSchema from '../dist/backend/modules/config/domain/schemas/shared/riskControl.js'
import diceSchema from '../dist/backend/modules/config/domain/schemas/shared/dice.js'
import trackingSchema from '../dist/backend/modules/config/domain/schemas/shared/tracking.js'
import memorySchema from '../dist/backend/modules/config/domain/schemas/shared/memory.js'
import { AI_PROVIDER_DEFINITIONS } from '../dist/backend/modules/config/domain/aiProviderConfig.js'
import { buildDiceReplyPayload } from '../dist/backend/modules/dice/domain/diceReplyCatalog.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'console/frontend/dist')
assert(fs.existsSync(path.join(dist, 'index.html')), 'Run npm run console:build before running browser QA')
const screenshotDir = process.env.CONSOLE_SMOKE_OUTPUT || '/tmp/shiloh-console-vue-review'
fs.mkdirSync(screenshotDir, { recursive: true })
const defaults = YAML.parse(fs.readFileSync(path.join(root, 'config_default/message.yaml'), 'utf8')).pluginSettings || {}
const schemas = { conversation: conversationSchema, reasoning: reasoningSchema, pipeline: pipelineSchema, persona: personaSchema, riskControl: riskSchema, dice: diceSchema, tracking: trackingSchema, memory: memorySchema }
const policySettings = structuredClone(defaults), policyRequests = []
const schemaViews = Object.fromEntries(Object.entries(schemas).map(([kind, schema]) => [kind, buildSchemaConfigView(kind, { title: kind, schema }, defaults)]))
const groupAdminSettings = {
  groupGuard: { enabled: true, enabledGroups: ['100001'], timeoutSeconds: 300 },
  groupModeration: { enabled: false, enabledGroups: ['100001'], globalAdmins: ['700001'] },
  groupNotice: { enabled: true, welcomeMessage: '{at} 欢迎加入周末桌游！', groupRules: [{ groupId: '100001', welcomeMessage: '{at} 欢迎来到活动群，先看看群公告吧。' }] },
  groupAdmin: { overrides: [{ groupId: '100001', groupGuard: { timeoutSeconds: 90, maxWrongTimes: 2 }, groupModeration: { admins: ['700002'] } }] }
}
schemaViews.groupAdmin = buildGroupAdminDefaultsView(groupAdminSettings)
// Even default files are treated as untrusted credential sources. Credentials in fixtures are always empty.
for (const view of Object.values(schemaViews)) for (const group of view.groups) for (const field of group.fields) if (field.secret) { field.value = ''; field.configured = true }
const accounts = [
  { account: '100001', container: 'napcat', running: true, status: 'running', loginState: '已登录', qrAvailable: false, memory: '186 MiB', exitIp: '192.0.2.11', sidecar: 'proxy-100001', fingerprint: { stable: true, changes: 0, firstSeen: '2026-10-01T00:00:00Z' } },
  { account: '200002', container: 'napcat-200002', running: false, status: 'exited', loginState: '掉线', qrAvailable: false, memory: '—', exitIp: null }
]
const traffic = { recv: 1234, send: 321, fail: 4 }
const library = { revision: 'fixture-library-r1', personas: [
  { id: 'friendly', name: '随和群友', identity: '熟悉的群友，善于接梗', tone: '随意自然', speechStyle: ['简短', '不客服'], moods: [{ name: '活泼', hint: '多接梗，语速快一点', probability: .12 }] },
  { id: 'careful', name: '安静观察者', identity: '在群聊中耐心倾听', preferences: ['游戏', '日常生活'], notes: '只在合适的时候加入讨论' }
], groupBindings: { '100001': 'friendly' }, accountBindings: { '100001': 'careful' }, privateBinding: '', basePersona: { name: '希洛', identity: '群里的真实群友', tone: '熟人、随意' } }
const ai = {
  definitions: AI_PROVIDER_DEFINITIONS.map(def => ({ configKey: def.configKey, title: def.title, usageHint: def.usageHint, urlPlaceholder: def.urlPlaceholder, modelPlaceholder: def.modelPlaceholder, kind: def.configKey.includes('image') ? 'image' : def.configKey.includes('embedding') ? 'embedding' : 'chat', extraFields: (def.extraFields || []).map(field => ({ field: field.panelField, label: field.label, placeholder: field.placeholder })) })),
  sections: Object.fromEntries(AI_PROVIDER_DEFINITIONS.map((def, index) => [def.configKey, [{ _consoleId: `c-${String(index).padStart(24, '0')}`, name: '主渠道', apiUrl: 'https://models.example.test/v1', model: def.modelPlaceholder || 'fixture-model', apiKey: '', apiKeyConfigured: true, priority: 1, autoResolve: true }]])),
  revisions: Object.fromEntries(AI_PROVIDER_DEFINITIONS.map(def => [def.configKey, 'fixture-ai-r1']))
}
const domains = [{ key: 'dice', name: '骰子与跑团', icon: '', desc: '骰子、人物卡与规则说明', order: 1, commands: [{ usage: '.r 1d100', desc: '掷骰', perm: 'all', src: 'domains/dice' }, { usage: '.骰规则启用 <包名>', desc: '启用规则', perm: 'admin', src: 'domains/dice' }, { usage: '.骰规则导入', desc: '导入规则', perm: 'master', src: 'domains/dice' }] }]
const dice = { ...buildDiceReplyPayload(defaults.diceSystem || {}), decks: [{ name: '故事开场', fileName: 'story.json', author: 'fixture', version: '1.0', visibleCount: 2, entryCount: 20, keys: ['开场', '遭遇'] }], packs: [{ id: 'sample-rule', name: '示例规则', versions: ['1.0'], enabledGroups: 1, commands: ['.sample'] }] }
const timing = { count: 20, avg: 1250, p50: 1100, p95: 2400 }
const observe = { report: { turns: 42, intents: [['chat', 30], ['tool', 12]], triggers: [['mention', 28]], routes: [['model', 42]], fastPathSkipCount: 3, totalMs: timing, modelStages: { reply: timing }, tools: { runs: 12, failures: 2, topFailures: [['mediaRelay', 2]] }, failureStages: [['send', 2]], outbound: { total: 60, avgPerTurn: 1.43 } }, hours: Array.from({ length: 24 }, (_, i) => ({ hour: `2026-10-12 ${String(i).padStart(2, '0')}`, turns: i % 7 + 1, failures: i % 5 === 0 ? 1 : 0 })), recent: [{ at: '14:20:00', group: '100001', trigger: 'mention', tools: 'mediaRelay', outbound: 2, totalMs: 2300, failures: ['send'] }] }
const memoryPath = '/api/jarvis/memories'
const memoryContent = '<strong>Fixture memory about weekend games</strong>'
let memories = ['100001', '200002'].map(scopeId => ({
  id: 'memory-' + scopeId, scopeKey: 'public:' + scopeId, trustDomain: 'public', scopeKind: 'group', scopeId,
  kind: 'semantic_chunk', content: memoryContent, portable: false, importance: .8,
  tags: [], hasEmbedding: false, updatedAt: Date.parse('2026-10-12T12:00:00Z')
}))
const memoryRequests = []
const missingApis = [], browserErrors = [], externalRequests = [], checks = [], screenshots = []
// These standalone-only probes return 404 in plugin mode; all other missing APIs remain failures.
const legacyProbePaths = new Set(['/api/workspace', '/api/config-state', '/api/bindings'])
let authMode = 'authenticated'
const json = (res, data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)) }
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9zQAAAAASUVORK5CYII=', 'base64')
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1'), pathname = url.pathname
  if (pathname === '/api/device-nodes') return json(res, {
    nodes: [{deviceId:'ssh-fixture',name:'Linux',platform:'linux',online:false,transport:'ssh',status:'on_demand',
      fingerprint:'SHA256:'+'X'.repeat(43),upgrade:'idle',
      capabilities:['exec','sftp_file_read','sftp_file_write','repo_diff'].map(id=>({id,riskTier:'L2_CONFIRM_REQUIRED'}))}],
    sshReady:true,upgradeReady:true,
  })
  if (pathname === '/api/enrollment') return json(res, { self: { deviceId: 'self', kind: 'HubSelfNode', name: 'Hub', environment: 'process' }, devices: [], endpoint: 'http://127.0.0.1' })
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return }
  if (pathname === '/api/auth/state') return json(res, { hasUser: authMode !== 'setup', username: authMode === 'authenticated' ? 'fixture-admin' : null, tokenWorks: false })
  if (req.method === 'GET' && legacyProbePaths.has(pathname)) return json(res, { error: 'Standalone endpoint unavailable in plugin fixture' }, 404)
  if (pathname === '/api/identities') return json(res, { bots: [{ id: '100001', name: '长昵称示例机器人与桌游助手' }, { id: '200002', name: '离线测试机器人' }], groups: [{ id: '100001', name: '周末游戏交流与桌游活动安排群（长名称示例）' }] })
  if (pathname === '/api/overview/accounts') return json(res, { accounts })
  if (pathname === '/api/overview/stats') return json(res, { stats: { total: traffic, week: [{ ...traffic, day: '10-12' }], todayGroups: { '100001': traffic, '200002': { recv: 8, send: 2, fail: 0 } } } })
  if (pathname === '/api/sentinel') return json(res, { status: '正常', alerts: ['[WARN] napcat(100001) fixture登录状态告警', '[WARN] napcat-200002 fixture离线告警'] })
  if (pathname === '/api/bot/stats') return json(res, { today: traffic, failCodes: { timeout: 2, throttled_dropped: 2 } })
  if (pathname === '/api/groups') return json(res, { groups: [{ id: '100001', name: '周末游戏交流与桌游活动安排群（长名称示例）', whitelisted: true, today: traffic, bots: ['100001'], groupAdmin: groupAdminStatus(groupAdminSettings, '100001') }, { id: '200002', name: '', whitelisted: false, today: { recv: 8, send: 2 }, bots: ['100001', '200002'], groupAdmin: groupAdminStatus(groupAdminSettings, '200002') }] })
  const groupAdminRoute = pathname.match(/^\/api\/groups\/(\d+)\/admin$/)
  if (groupAdminRoute) return json(res, buildGroupAdminView(groupAdminRoute[1], groupAdminSettings))
  if (pathname.startsWith('/api/config/')) {
    const kind = pathname.split('/').at(-1)
    if (req.method === 'PUT' && ['dice', 'tracking', 'memory'].includes(kind)) {
      try {
        let body = ''; for await (const chunk of req) body += chunk
        const payload = JSON.parse(body), entry = { title: kind, schema: schemas[kind] }
        const prepared = prepareSchemaUpdates(kind, entry, policySettings, payload)
        for (const [field, value] of Object.entries(prepared.updates)) {
          const keys = field.split('.'); let target = policySettings
          for (const key of keys.slice(0, -1)) target = target[key] ||= {}
          target[keys.at(-1)] = value
        }
        policyRequests.push({ kind, payload, changed: prepared.changed })
        schemaViews[kind] = buildSchemaConfigView(kind, entry, policySettings)
        return json(res, { changed: prepared.changed, revision: schemaViews[kind].revision, applyHint: '后续操作使用新配置' })
      } catch (error) { return json(res, { error: error.message }, error.status || 400) }
    }
    return json(res, schemaViews[kind] || {})
  }
  if (pathname === '/api/persona/library') return json(res, library)
  if (pathname === '/api/persona/accounts') return json(res, { accounts: accounts.map(item => ({ qq: item.account, container: item.container, running: item.running })) })
  if (pathname === '/api/ai/config') return json(res, ai)
  if (pathname === '/api/observe/summary') return json(res, observe)
  if (pathname === '/api/image/providers') return json(res, { generation: [{ label: '主生图渠道', model: 'fixture-image', host: 'models.example.test' }], edit: [{ label: '编辑渠道', model: 'fixture-edit', host: 'models.example.test' }] })
  if (pathname === '/api/image/history') return json(res, [])
  if (pathname === '/api/pipeline/jobs') return json(res, { returned: 1, scanTruncated: false, retention: { eventMinutes: 360, deliveryHours: 24 }, jobs: [{ id: 'fixture-job', kind: 'delivery', state: 'failed', platform: 'bilibili', botId: '100001', groupId: '100001', lastError: '下载请求超时，将按策略重试', updatedAt: Date.now(), createdAt: Date.now() - 10000, attempts: 2 }] })
  if (pathname === '/api/qzone/bots') return json(res, { bots: [{ qq: '100001', nickname: '示例账号' }] })
  if (pathname.startsWith('/shiloh/commands/api/')) {
    const endpoint = pathname.split('/api/')[1]
    if (endpoint === 'data') return json(res, { domains, commandCount: 3, loadError: '' })
    if (endpoint === 'dice-data') return json(res, dice)
    if (endpoint === 'emoji-data') return json(res, { items: Array.from({ length: 45 }, (_, i) => ({ hash: i.toString(16).padStart(12, 'a'), tags: ['反应', `素材${i + 1}`], usedCount: i, registeredAt: '2026-10-12T00:00:00Z', isBanned: i % 7 === 0 })), stats: { total: 45, banned: 7 } })
    if (endpoint === 'emoji-admission') return json(res, { allow: ['夸张的拟人反应'], reject: ['聊天记录截图'] })
    if (endpoint.startsWith('emoji-file/')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(pixel); return }
  }
  if (req.method === 'GET' && pathname === memoryPath) {
    const { trustDomain, scopeId, q } = Object.fromEntries(url.searchParams)
    memoryRequests.push({ method: 'GET', trustDomain, scopeId, q })
    return json(res, {
      memories: memories.filter(item => item.trustDomain === trustDomain &&
        (!scopeId || item.scopeId === scopeId) && (!q || item.content.includes(q))),
      embeddingConfigured: false
    })
  }
  if (req.method === 'DELETE' && pathname.startsWith(memoryPath + '/')) {
    const id = decodeURIComponent(pathname.slice(memoryPath.length + 1))
    memoryRequests.push({ method: 'DELETE', id })
    const scope = memories.find(item => item.id === id)
    if (!scope) return json(res, { error: 'Unknown fixture memory' }, 404)
    memories = memories.filter(item => item.id !== id)
    return json(res, { ok: true, scope })
  }
  if (pathname === '/shiloh/observe/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><html lang="zh"><body style="font:14px sans-serif;color:#8796ac;background:#191f29">本地运行明细 fixture</body></html>'); return }
  if (pathname.startsWith('/api/') || pathname.includes('/api/')) { missingApis.push(`${req.method} ${req.url}`); return json(res, { error: `Unmocked API ${pathname}` }, 404) }
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1), target = path.resolve(dist, relative)
  if (!target.startsWith(dist + path.sep) && target !== path.join(dist, 'index.html')) { res.writeHead(403); res.end(); return }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end(); return }
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(target)] || 'application/octet-stream'
  res.writeHead(200, { 'content-type': mime }); fs.createReadStream(target).pipe(res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port, origin = `http://127.0.0.1:${port}`
let browser, page
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const routes = [['/', '机器人'], ['/bot/100001', '100001'], ['/groups', '群聊'], ['/group-admin', '群管理'], ['/group-admin?group=100001', '群管理'], ['/group-admin?scope=defaults', '群管理'], ['/persona', '人设'], ['/ai', 'AI 模型'], ['/conversation', '对话设置'], ['/pipeline', '消息与搬运'], ['/risk', '风控管理'], ['/draw', '生图工作台'], ['/observe', '运行观测'], ['/observe/details', '运行观测明细'], ['/commands', '命令与骰子'], ['/memory', '记忆与知识']]
try {
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  page = await browser.newPage()
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = request.url()
    if (url.startsWith(origin) || url.startsWith('data:') || url.startsWith('blob:')) request.continue()
    else { externalRequests.push(url); request.abort() }
  })
  page.on('pageerror', error => browserErrors.push({ type: 'pageerror', message: error.message, url: page.url() }))
  page.on('console', item => {
    if (item.type() !== 'error') return
    const source = item.location().url
    if (item.text() === 'Failed to load resource: the server responded with a status of 404 (Not Found)' && source && legacyProbePaths.has(new URL(source, origin).pathname)) return
    browserErrors.push({ type: 'console', message: item.text(), url: page.url() })
  })
  async function click(text, selector = 'button') {
    const handle = await page.evaluateHandle((label, query) => [...document.querySelectorAll(query)].find(element => element.getClientRects().length && element.textContent.trim() === label), text, selector)
    const element = handle.asElement()
    if (!element) { await page.screenshot({ path: path.join(screenshotDir, 'missing-control.png'), fullPage: true }); console.error(JSON.stringify(await page.evaluate(() => ({ text: document.body.innerText, controls: [...document.querySelectorAll('button,.n-tabs-tab')].map(element => ({ tag: element.tagName, text: element.textContent.trim(), rect: element.getClientRects().length })) })), null, 2)) }
    assert(element, `Missing visible ${selector} ${text} on ${page.url()}`)
    await element.click(); await handle.dispose(); await delay(100)
  }
  async function ready(title) { await page.waitForFunction(value => document.querySelector('h1')?.textContent.includes(value), { timeout: 8000 }, title); await page.waitForNetworkIdle({ idleTime: 100, timeout: 5000 }); await delay(120) }
  async function navigate(route, title, destination = route) {
    // Hash routes keep the current document; wait for route/DOM/API readiness
    // instead of expecting a new document's navigation lifecycle events.
    await page.evaluate(value => { location.hash = value }, route)
    await page.waitForFunction(value => location.hash === '#' + value, { timeout: 8000 }, destination)
    await ready(title)
  }
  async function check(label) {
    await delay(80)
    const result = await page.evaluate(() => ({ width: innerWidth, documentWidth: document.documentElement.scrollWidth, bodyWidth: document.body.scrollWidth, overflow: [...document.querySelectorAll('body *')].filter(element => { const rect = element.getBoundingClientRect(); return rect.width && rect.right > innerWidth + 1 && getComputedStyle(element).position !== 'fixed' }).slice(0, 10).map(element => ({ tag: element.tagName, class: element.className?.baseVal ?? element.className, width: element.getBoundingClientRect().width, right: element.getBoundingClientRect().right })) }))
    checks.push({ label, ...result, ok: result.documentWidth <= result.width + 1 && result.bodyWidth <= result.width + 1 })
  }
  async function screenshot(name) { const target = path.join(screenshotDir, `${name}.png`); await page.screenshot({ path: target, fullPage: true }); screenshots.push(target) }
  const widths = process.env.CONSOLE_SMOKE_WIDTHS?.split(',').map(Number) || [1440, 736, 320]
  const themes = process.env.CONSOLE_SMOKE_THEMES?.split(',') || ['dark', 'light']
  const selectedRoutes = process.env.CONSOLE_SMOKE_ROUTES?.split(',')
  for (const width of widths) for (const theme of themes) {
    console.log(`Checking built console: ${width}px ${theme}`)
    await page.setViewport({ width, height: 900, deviceScaleFactor: 1 })
    await page.goto(origin, { waitUntil: 'networkidle0' })
    await page.evaluate(value => localStorage.setItem('shiloh-console-theme', value), theme)
    await page.reload({ waitUntil: 'networkidle0' })
    assert.equal(await page.$eval('html', element => element.dataset.theme), theme)
    for (const [route, title] of routes) {
      if (selectedRoutes && !selectedRoutes.includes(route)) continue
      await navigate(route, title)
      const label = `${width}-${theme}-${route.replace(/\//g, '_') || 'home'}`
      await check(label)
      const blankTabs = await page.$$eval('.n-tabs-tab', elements => elements.filter(element => element.getClientRects().length && !element.textContent.trim()).map(element => element.getAttribute('data-name')))
      if (blankTabs.length) browserErrors.push({ type: 'blank-tabs', message: `Empty labels: ${blankTabs.join(', ')}`, url: page.url() })
      if (route === '/') assert.match(await page.$eval('.alerts-list', element => element.textContent), /长昵称示例机器人与桌游助手/)
      if (route === '/' || route === '/bot/100001') {
        assert.match(await page.$eval('.account-card', element => element.textContent), /长昵称示例机器人与桌游助手/)
      }
      if (route === '/groups') {
        assert.match(await page.$eval('.group-bot-links', element => element.textContent), /长昵称示例机器人与桌游助手/)

        assert.deepEqual(await page.$$eval('.group-name', elements => elements.map(element => element.textContent)), ['周末游戏交流与桌游活动安排群（长名称示例）', '群名未获取'])
        await page.type('.group-filters input', '活动安排'); await delay(150)
        assert.equal(await page.$$eval('.group-identity', elements => elements.length), 1)
        await click('100001'); await page.waitForSelector('.drawer-group-name')
        assert.match(await page.$eval('.drawer-group-name', element => element.textContent), /周末游戏交流/)
        await page.keyboard.press('Escape'); await page.waitForSelector('.n-drawer', { hidden: true })
        await page.$eval('.group-filters input', element => { element.value = ''; element.dispatchEvent(new Event('input', { bubbles: true })) }); await delay(150)
        await check(`${label}-group-names`); await screenshot(`${label}-group-names`)
      }
      if (route === '/commands') {
        await click('骰子基础')
        for (const text of ['开关与检定', '掷骰上限', '日期与团录']) {
          await click(text, '.n-tabs-tab'); await check(`${label}-骰子基础-${text}`)
        }
        await click('高级设置 · 存储目录', '.n-collapse-item__header-main')
        await check(`${label}-骰子目录`)
        if ((width === 1440 && theme === 'dark') || (width === 320 && theme === 'light')) await screenshot(`${label}-骰子基础`)
        for (const text of ['骰子回复', '牌堆与规则', '表情包', '命令总表']) { await click(text); await check(`${label}-${text}`) }
      }
      if (route.startsWith('/group-admin')) {
        if (route.includes('group=')) {
          assert.match(await page.$eval('.module-header-panel', element => element.textContent), /本群已启用/)
          assert.equal(await page.$eval('#field-groupGuard-timeoutSeconds', element => element.value), '90')
          assert.match(await page.$eval('[data-field="groupGuard.timeoutSeconds"]', element => element.textContent), /本群自定义/)
        }
        if (route.includes('?')) for (const text of ['广告与刷屏', '欢迎与退群', '入群验证']) {
          await click(text, '.n-tabs-tab')
          // This fixture explicitly enables the group in enabledGroups even
          // though moderation defaults to off; the per-group policy wins.
          if (route.includes('group=') && text === '广告与刷屏') {
            assert.equal(groupAdminSettings.groupModeration.enabled, false)
            assert.match(await page.$eval('.module-header-panel', element => element.textContent), /本群已启用/)
            assert.equal(await page.$eval('.module-enable-row [role="switch"]', element => element.getAttribute('aria-checked')), 'true')
          }
          await check(`${label}-${text}`)
          if ((width === 1440 && theme === 'dark') || (width === 320 && theme === 'light')) await screenshot(`${label.replace(/[?=]/g, '_')}-${text}`)
        }
        if (route === '/group-admin') await screenshot(`${label}-overview`)
      }
      if (route === '/persona') {
        for (const text of ['账号与会话绑定', '默认人设与画像', '人设库']) { await click(text, '.n-tabs-tab'); if (text === '账号与会话绑定') { assert.match(await page.$eval('.binding-panel', element => element.textContent), /长昵称示例机器人与桌游助手/); assert.match(await page.$$eval('.binding-panel', elements => elements.map(element => element.textContent).join(' ')), /周末游戏交流/); } await check(`${label}-${text}`); if (text === '默认人设与画像' && width === 320 && theme === 'light') await screenshot('persona-default-long-tags-mobile') }
      }
      if (route === '/conversation') {
        for (const text of ['访问权限', '上下文与路由', '任务模型', '回复方式', '触发与私聊']) {
          await click(text, '.n-tabs-tab'); await check(`${label}-${text}`)
          if (text === '任务模型') assert.equal(await page.$eval('#field-taskAiConfig-casual-maxOutputTokens', e => e.value), '1200')
          if ((width === 1440 && theme === 'dark') || (width === 320 && theme === 'light')) await screenshot(`${label}-${text}`)
        }
        await click('对话追踪', 'nav[aria-label="对话设置任务分区"] button')
        for (const text of ['严格模式', '参与频率', '回复与续话', '焦点与唤醒', '防刷屏', '画像与复读']) {
          await click(text, '.n-tabs-tab'); await check(`${label}-追踪-${text}`)
        }
        await click('参与频率', '.n-tabs-tab')
        await click('高级设置 · 判断预算与状态细节', '.n-collapse-item__header-main')
        await check(`${label}-追踪高级`)
        if ((width === 1440 && theme === 'dark') || (width === 320 && theme === 'light')) await screenshot(`${label}-对话追踪`)
      }
      if (route === '/pipeline') {
        const pipelineTabs = '[role="tablist"][aria-label="消息与搬运"] [role="tab"]'
        await click('策略与授权', pipelineTabs)
        await page.waitForSelector('.n-tabs-tab[data-name="pipeline"]', { visible: true })
        if (width === 1440 && theme === 'dark') await screenshot('pipeline-config-desktop')
        for (const text of ['平台授权', '健康报告', '可靠管道']) { await click(text, '.n-tabs-tab'); await check(`${label}-${text}`) }
        if (width === 1440 && theme === 'dark') { await click('平台授权', '.n-tabs-tab'); await screenshot('pipeline-authorization-desktop'); await click('可靠管道', '.n-tabs-tab') }
        await click('任务记录', pipelineTabs); await page.waitForNetworkIdle({ idleTime: 100 }); await check(`${label}-任务记录`)
        assert.match(await page.$eval('.job-row', element => element.textContent), /长昵称示例机器人与桌游助手/)
        assert.match(await page.$eval('.job-row', element => element.textContent), /周末游戏交流/)
        await page.click('.job-row'); await page.waitForSelector('.detail-list .identity-label'); await delay(350)
        assert.match(await page.$eval('.detail-list', element => element.textContent), /长昵称示例机器人与桌游助手/)
        assert.match(await page.$eval('.detail-list', element => element.textContent), /周末游戏交流/)
        await check(`${label}-任务详情`); await page.keyboard.press('Escape'); await page.waitForSelector('.n-drawer', { hidden: true })
      }
      if (route === '/observe') assert.match(await page.$eval('.recent-panel', element => element.textContent), /周末游戏交流/)
      if (width === 1440 && theme === 'dark' && ['/pipeline', '/ai', '/persona', '/commands', '/observe'].includes(route)) await screenshot(label)
      if (width === 320 && theme === 'light' && ['/pipeline', '/persona', '/commands'].includes(route)) await screenshot(label)
    }
  }
  // The desktop shortcut really filters, and the mobile drawer navigates with an actual click.
  await page.setViewport({ width: 1440, height: 900 })
  await navigate('/', '机器人')
  await click('重启', '.account-actions button'); await page.waitForSelector('.n-dialog'); assert.match(await page.$eval('.n-dialog', element => element.textContent), /100001 · 长昵称示例机器人与桌游助手/); await click('取消', '.n-dialog button'); await page.waitForSelector('.n-dialog', { hidden: true })
  await page.keyboard.down('Meta'); await page.keyboard.press('k'); await page.keyboard.up('Meta')
  await page.waitForSelector('.search-modal input')
  await page.type('.search-modal input', 'AI')
  await delay(100)
  assert.deepEqual(await page.$$eval('.search-results button', elements => elements.map(element => element.innerText.split('\n')[0])), ['AI 模型'])
  await page.click('.search-results button'); await ready('AI 模型'); await check('desktop-quick-search')
  await page.waitForSelector('.search-modal', { hidden: true }); await delay(150)
  for (const [term, expected] of [['长昵称', '/bot/100001'], ['活动安排', '/groups?group=100001']]) {
    await page.keyboard.down('Meta'); await page.keyboard.press('k'); await page.keyboard.up('Meta'); await page.waitForSelector('.search-modal input')
    await page.type('.search-modal input', term); await delay(100)
    assert.equal(await page.$$eval('.search-results button', elements => elements.length), 1)
    await page.click('.search-results button'); await page.waitForFunction(value => location.hash === '#' + value, {}, expected)
    await page.waitForSelector('.search-modal', { hidden: true }); await delay(150)
  }
  assert.equal(await page.$eval('.group-filters input', element => element.value), '100001')
  // A group deep link now opens its detail drawer; close it before opening mobile navigation.
  await page.waitForSelector('.drawer-group-name')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.n-drawer', { hidden: true })

  await page.setViewport({ width: 320, height: 900 })
  const mobileMenu = await page.waitForSelector('.mobile-menu-button', { visible: true })
  await mobileMenu.focus()
  await page.keyboard.press('Enter')
  await page.waitForSelector('.n-drawer a[href$="#/groups"]', { visible: true, timeout: 5000 })
  await page.evaluate(() => document.querySelector('.n-drawer a[href$="#/groups"]').scrollIntoView())
  await page.click('.n-drawer a[href$="#/groups"]')
  await page.waitForFunction(() => location.hash === '#/groups')
  await ready('群聊')
  await page.waitForSelector('.n-drawer', { hidden: true }); await check('mobile-drawer-navigation')
  for (const mode of ['login', 'setup']) {
    authMode = mode
    await page.reload({ waitUntil: 'networkidle0' }); await page.waitForSelector('.auth-page')
    assert.equal(await page.$$eval('.auth-page input[type="password"]', elements => elements.length), mode === 'setup' ? 2 : 1)
    await check(`320-${mode}`)
    await screenshot(`auth-${mode}-mobile`)
  }
  authMode = 'authenticated'
  await page.setViewport({ width: 1440, height: 900 })
  // Reboot after changing the auth fixture. Legacy routes fall back to the console home.
  await page.goto(origin + '/?auth-restored=1#/', { waitUntil: 'networkidle0' })
  for (const route of ['/simulation', '/life', '/semantic', '/qzone']) {
    // Start off the destination to ensure the test observes actual navigation.
    await navigate('/groups', '群聊')
    await navigate(route, '机器人', '/')
    assert.match(await page.$eval('.alerts-list', element => element.textContent), /长昵称示例机器人与桌游助手/)
    await check('legacy-redirect' + route)
  }
  const typeInto = async (selector, value) => { await page.$eval(selector, element => { element.value = ''; element.dispatchEvent(new Event('input', { bubbles: true })) }); await page.type(selector, value) }
  // Search a group, then change the draft group without submitting it.
  // The visible result's scope and its deletion ID must stay bound to the result.
  await navigate('/memory', '记忆与知识')
  await page.click('[aria-label="记忆信任域"]')
  const publicDomain = await page.waitForFunction(label => [...document.querySelectorAll('.n-base-select-option')]
    .find(option => option.getClientRects().length && option.textContent.trim() === label), { timeout: 5000 }, '公开群聊')
  await publicDomain.asElement().click(); await publicDomain.dispose()
  const groupInput = 'input[aria-label="群聊范围标识"]'
  await typeInto(groupInput, '100001')
  await typeInto('input[aria-label="搜索长期记忆"]', 'weekend')
  await click('搜索', '.memory-controls button')
  await page.waitForNetworkIdle({ idleTime: 100 })
  assert.deepEqual(memoryRequests.at(-1), { method: 'GET', trustDomain: 'public', scopeId: '100001', q: 'weekend' })
  assert.equal(await page.evaluate(() => document.querySelectorAll('.memory-card').length), 1)
  assert.equal(await page.$eval('.memory-text', element => element.textContent), memoryContent)
  assert.equal(await page.evaluate(() => document.querySelectorAll('.memory-text strong').length), 0)
  await typeInto(groupInput, '200002')
  await click('遗忘', '.memory-card button')
  assert.match(await page.$eval('.memory-actions', element => element.textContent), /100001/)
  await click('确认遗忘', '.memory-card button')
  await page.waitForSelector('.memory-card', { hidden: true })
  assert.deepEqual(memoryRequests.filter(request => request.method === 'DELETE'), [{ method: 'DELETE', id: 'memory-100001' }])
  await click('按群聊范围筛选', '.memory-controls button')
  await page.waitForSelector('.memory-card')
  assert.deepEqual(memoryRequests.at(-1), { method: 'GET', trustDomain: 'public', scopeId: '200002', q: 'weekend' })
  assert.match(await page.$eval('.memory-scope', element => element.textContent), /200002/)
  await check('memory-search-and-forget-scope')
  await screenshot('memory-search-and-forget-scope')
  // Save the real schema payloads through each native page. Hidden editors keep
  // drafts but must not handle the visible editor's keyboard shortcut.
  for (const policy of [
    { kind: 'dice', route: '/commands', title: '命令与骰子', entry: '骰子基础', part: '掷骰上限', field: 'diceSystem.maxDiceSides', value: '20' },
    { kind: 'tracking', route: '/conversation', title: '对话设置', entry: '对话追踪', part: '参与频率', field: 'smartTrigger.talkValue', value: '0.08' }
  ]) {
    await navigate(policy.route, policy.title)
    await click(policy.entry)
    await click(policy.part, '.n-tabs-tab')
    const input = '#field-' + policy.field.replace(/[^a-zA-Z0-9_-]/g, '-')
    await typeInto(input, policy.value)
    await page.$eval(input, element => element.blur())
    if (policy.kind === 'dice') {
      const before = policyRequests.length
      await click('骰子回复')
      await page.keyboard.down('Meta'); await page.keyboard.press('s'); await page.keyboard.up('Meta'); await delay(150)
      assert.equal(policyRequests.length, before, 'Hidden dice editor handled the save shortcut')
      await page.click('nav[aria-label="命令与骰子任务分区"] button:nth-child(2)')
      assert.equal(await page.$eval(input, element => element.value), policy.value, 'Dice draft disappeared on tab switch')
    }
    const revision = schemaViews[policy.kind].revision
    const response = page.waitForResponse(res => res.url().endsWith('/api/config/' + policy.kind) && res.request().method() === 'PUT')
    await click('保存修改', '.save-bar button')
    assert.equal((await response).status(), 200)
    await page.waitForNetworkIdle({ idleTime: 100 })
    assert.deepEqual(policyRequests.at(-1), {
      kind: policy.kind,
      changed: 1,
      payload: { values: { [policy.field]: Number(policy.value) }, secrets: {}, revision }
    })
    assert.match(await page.$eval('.schema-page .save-bar-status', element => element.textContent), /无未保存修改/)
    await check(`${policy.kind}-validated-save`)
  }
  const report = { builtAt: fs.statSync(path.join(dist, 'index.html')).mtime.toISOString(), checks, failures: checks.filter(check => !check.ok), browserErrors, missingApis, externalRequests, policyRequests, memoryRequests, screenshots }
  fs.writeFileSync(path.join(screenshotDir, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ checks: checks.length, failures: report.failures, browserErrors, missingApis, externalRequests, screenshots, report: path.join(screenshotDir, 'report.json') }, null, 2))
  assert.equal(missingApis.length, 0, 'Browser requested unmocked APIs')
  assert.equal(externalRequests.length, 0, 'Browser attempted an external request')
  assert.equal(browserErrors.length, 0, 'Browser emitted errors')
  assert.equal(report.failures.length, 0, 'One or more pages have horizontal document overflow')
} catch (error) {
  const partial = { error: String(error), builtAt: fs.statSync(path.join(dist, 'index.html')).mtime.toISOString(), checks, failures: checks.filter(check => !check.ok), browserErrors, missingApis, externalRequests, policyRequests, memoryRequests, screenshots }
  fs.writeFileSync(path.join(screenshotDir, 'report-partial.json'), JSON.stringify(partial, null, 2))
  if (page) await page.screenshot({ path: path.join(screenshotDir, 'failure.png'), fullPage: true }).catch(() => {})
  throw error
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)) }
