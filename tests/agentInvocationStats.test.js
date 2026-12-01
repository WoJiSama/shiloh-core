import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const [
  { classifyInvocationEvent, computeInvocationHealthStatus, mergeInvocationCatalog, KNOWN_JOB_DEFINITIONS },
  { createAgentInvocationStats },
  { createAgentDiagnostics },
  { createAgentCoreCapabilities },
  { createStandaloneAgentOperations },
  { AgentConsoleError },
  { agentConversationKey },
] = await Promise.all([
  load('modules/runtime/domain/invocationStats.js'),
  load('modules/runtime/infrastructure/agentInvocationStats.js'),
  load('modules/runtime/infrastructure/agentDiagnostics.js'),
  load('modules/tools/infrastructure/agentCoreCapabilities.js'),
  load('bootstrap/standaloneAgentOperations.js'),
  load('contracts/agentConsole.js'),
  load('modules/runtime/domain/agentBindings.js'),
])

function createMemoryInvocationRedis() {
  const strings = new Map()
  const hashes = new Map()
  const ttls = new Map()

  function ensureHash(key) {
    let map = hashes.get(key)
    if (!map) {
      map = new Map()
      hashes.set(key, map)
    }
    return map
  }

  return {
    strings,
    hashes,
    ttls,
    async eval(script, { keys = [], arguments: args = [] }) {
      if (script.includes("redis.call('SET', KEYS[1], ARGV[1], 'NX')")) {
        if (!strings.has(keys[0])) {
          strings.set(keys[0], String(args[0]))
          return 'OK'
        }
        return null
      }
      if (script.includes("redis.call('HINCRBY', dayKey, countField, 1)")) {
        const [prefix, outcome, atStr, failureCode, ttlStr] = args
        const atNum = Number(atStr)
        const ttl = Number(ttlStr)
        const countField = `${prefix}:${outcome}`
        for (let index = 0; index < keys.length; index += 2) {
          const dayKey = keys[index]
          const metaKey = keys[index + 1]
          const dayMap = ensureHash(dayKey)
          dayMap.set(countField, String(Number(dayMap.get(countField) ?? '0') + 1))
          ttls.set(dayKey, ttl)
          const metaMap = ensureHash(metaKey)
          if (atNum >= Number(metaMap.get(`${prefix}:lastAt`) ?? '0')) {
            metaMap.set(`${prefix}:lastAt`, atStr)
          }
          if (outcome === 'succeeded') {
            if (atNum >= Number(metaMap.get(`${prefix}:lastSucceededAt`) ?? '0')) {
              metaMap.set(`${prefix}:lastSucceededAt`, atStr)
            }
          } else if (outcome === 'failed' || outcome === 'unknown') {
            if (atNum >= Number(metaMap.get(`${prefix}:lastFailedAt`) ?? '0')) {
              metaMap.set(`${prefix}:lastFailedAt`, atStr)
              if (failureCode) metaMap.set(`${prefix}:lastFailureCode`, failureCode)
            }
          }
          ttls.set(metaKey, ttl)
        }
        return 1
      }
      if (script.includes("redis.call('HGETALL', KEYS[i])")) {
        const result = [strings.get(keys[0]) ?? null]
        for (let index = 1; index < keys.length; index++) {
          const map = hashes.get(keys[index])
          const flat = []
          if (map) {
            for (const [field, value] of map) flat.push(field, value)
          }
          result.push(flat)
        }
        return result
      }
      throw new Error(`Unexpected script in memory redis: ${script.slice(0, 60)}`)
    },
  }
}

function makeBinding(agentId = 'daily', groupId = '10001') {
  return {
    source: 'configured',
    id: `binding-${agentId}-${groupId}`,
    revision: 'v1',
    agentId,
    personaId: 'default',
    connectionId: 'qq-main',
    target: {
      account: { platform: 'qq', namespace: 'global', id: '23000101' },
      kind: 'group',
      id: groupId,
    },
  }
}

test('classifyInvocationEvent filters noise, captures tools and jobs, and normalizes legacy failure aliases', () => {
  assert.equal(classifyInvocationEvent({ stage: 'tool', operation: 'searchInformationTool', outcome: 'started' }), undefined)
  assert.equal(classifyInvocationEvent({ stage: 'runtime', operation: 'simulation_turn', outcome: 'succeeded', code: 'runtime_info' }), undefined)
  assert.equal(classifyInvocationEvent({ stage: 'tool', operation: 'simFinishTurn', outcome: 'succeeded', code: 'finish_unused_reply_reference_removed' }), undefined)
  assert.equal(classifyInvocationEvent({ stage: 'tool', operation: 'simulation_tool_observer', outcome: 'failed' }), undefined)
  assert.equal(classifyInvocationEvent({ stage: 'host', operation: 'host_start', outcome: 'succeeded' }), undefined)

  assert.deepEqual(
    classifyInvocationEvent({ stage: 'tool', operation: 'searchInformationTool', outcome: 'succeeded' }),
    { kind: 'tool', name: 'searchInformationTool', outcome: 'succeeded' },
  )
  assert.deepEqual(
    classifyInvocationEvent({ stage: 'tool', operation: 'cap.personal.activity', outcome: 'succeeded' }),
    { kind: 'tool', name: 'cap.personal.activity', outcome: 'succeeded' },
  )
  assert.deepEqual(
    classifyInvocationEvent({ stage: 'runtime', operation: 'simulation_turn', outcome: 'succeeded' }),
    { kind: 'job', name: 'simulation_turn', outcome: 'succeeded' },
  )
  assert.deepEqual(
    classifyInvocationEvent({ stage: 'runtime', operation: 'self_profile', outcome: 'failed' }),
    { kind: 'job', name: 'personal_review', outcome: 'failed' },
  )
  assert.deepEqual(
    classifyInvocationEvent({ stage: 'runtime', operation: 'media_deliver', outcome: 'unknown' }),
    { kind: 'job', name: 'media_outbox_deliver', outcome: 'unknown' },
  )
  assert.deepEqual(
    classifyInvocationEvent({ stage: 'runtime', operation: 'torrent_run', outcome: 'failed' }),
    { kind: 'job', name: 'torrent_job', outcome: 'failed' },
  )
  assert.deepEqual(
    classifyInvocationEvent({ stage: 'runtime', operation: 'simulation_character_background', outcome: 'failed' }),
    { kind: 'job', name: 'simulation_reflection', outcome: 'failed' },
  )
})

test('computeInvocationHealthStatus identifies dropped, failing, unused, healthy, and disabled items', () => {
  const zero = { total: 0, succeeded: 0, failed: 0, unknown: 0, cancelled: 0 }
  const ok5 = { total: 5, succeeded: 5, failed: 0, unknown: 0, cancelled: 0 }
  const fail2 = { total: 4, succeeded: 2, failed: 2, unknown: 0, cancelled: 0 }

  assert.equal(computeInvocationHealthStatus({ enabled: false, window: ok5, recent7d: ok5, baseline30d: ok5 }), 'disabled')
  assert.equal(computeInvocationHealthStatus({ enabled: true, window: zero, recent7d: zero, baseline30d: ok5 }), 'dropped')
  assert.equal(computeInvocationHealthStatus({ enabled: true, window: fail2, recent7d: fail2, baseline30d: fail2 }), 'failing')
  assert.equal(computeInvocationHealthStatus({ enabled: true, window: zero, recent7d: zero, baseline30d: zero }), 'unused')
  assert.equal(computeInvocationHealthStatus({ enabled: true, window: zero, recent7d: ok5, baseline30d: ok5 }), 'healthy')
})

test('agentInvocationStats persists Beijing daily hashes with TTL and separates global, agent, and scope views', async () => {
  const redis = createMemoryInvocationRedis()
  const nowTs = Date.UTC(2026, 11, 1, 4, 0, 0) // 2026-12-01 12:00 CST
  const stats = createAgentInvocationStats(redis, () => nowTs)
  await stats.start()

  const groupA = makeBinding('daily', '10001')
  const groupB = makeBinding('other', '20002')
  const tenDaysAgo = nowTs - 10 * 86_400_000

  // Tool called 10 days ago, 0 times in the last 7 days -> should be marked "dropped"
  await stats.record({
    version: 1, id: 'e1', traceId: 't1', at: tenDaysAgo,
    scope: { kind: 'conversation', binding: groupA },
    stage: 'tool', operation: 'webParserTool', outcome: 'succeeded',
  })
  // Tool failing today in groupA
  await stats.record({
    version: 1, id: 'e2', traceId: 't2', at: nowTs - 1000,
    scope: { kind: 'conversation', binding: groupA },
    stage: 'tool', operation: 'searchInformationTool', outcome: 'failed', code: 'provider_timeout',
  })
  // Job succeeding today in groupB
  await stats.record({
    version: 1, id: 'e3', traceId: 't3', at: nowTs - 500,
    scope: { kind: 'conversation', binding: groupB },
    stage: 'runtime', operation: 'simulation_turn', outcome: 'succeeded',
  })
  // Host-scoped job succeeding today (visible in global view)
  await stats.record({
    version: 1, id: 'e4', traceId: 't4', at: nowTs - 200,
    scope: { kind: 'host' },
    stage: 'runtime', operation: 'personal_work', outcome: 'succeeded',
  })

  const catalog = [
    { kind: 'tool', name: 'webParserTool', label: '网页解析读取', category: '内置工具', enabled: true },
    { kind: 'tool', name: 'searchInformationTool', label: '联网搜索', category: '内置工具', enabled: true },
    { kind: 'tool', name: 'voiceTool', label: '语音合成发送', category: '内置工具', enabled: false },
    { kind: 'tool', name: 'githubRepoTool', label: 'GitHub 仓库查询', category: '内置工具', enabled: true },
    { kind: 'job', name: 'simulation_turn', label: '仿真回合执行', category: '仿真与认知', enabled: true },
    { kind: 'job', name: 'personal_work', label: '本人自主工作', category: '本人自主', enabled: true },
  ]

  const globalReport = await stats.query({ view: { kind: 'global' }, days: 7, catalog })
  assert.equal(globalReport.summary.droppedTools, 1)
  assert.equal(globalReport.summary.failingTools, 1)
  assert.equal(globalReport.summary.unusedTools, 1)
  assert.equal(globalReport.summary.activeJobs, 2)
  // Dropped item sorts first, followed by failing
  assert.equal(globalReport.items[0].name, 'webParserTool')
  assert.equal(globalReport.items[0].status, 'dropped')
  assert.equal(globalReport.items[0].window.total, 0)
  assert.equal(globalReport.items[0].baseline30d.total, 1)
  assert.equal(globalReport.items[1].name, 'searchInformationTool')
  assert.equal(globalReport.items[1].status, 'failing')
  assert.equal(globalReport.items[1].lastFailureCode, 'provider_timeout')

  // Agent filter only sees groupA's counts
  const agentAReport = await stats.query({ view: { kind: 'agent', agentId: 'daily' }, days: 7, catalog })
  const simTurnA = agentAReport.items.find(item => item.name === 'simulation_turn')
  assert.equal(simTurnA.window.total, 0)
  const searchA = agentAReport.items.find(item => item.name === 'searchInformationTool')
  assert.equal(searchA.window.failed, 1)

  // Scope filter for groupB only sees groupB's simulation_turn
  const scopeBReport = await stats.query({ view: { kind: 'scope', binding: groupB }, days: 7, catalog })
  const simTurnB = scopeBReport.items.find(item => item.name === 'simulation_turn')
  assert.equal(simTurnB.window.succeeded, 1)
  const searchB = scopeBReport.items.find(item => item.name === 'searchInformationTool')
  assert.equal(searchB.window.total, 0)

  // Every written key carries the 91-day retention TTL
  for (const ttl of redis.ttls.values()) assert.equal(ttl, 7_862_400)
})

test('diagnostics + coreCapabilities hooks record invocation counts without triggering failure alerts on success', async () => {
  const redis = createMemoryInvocationRedis()
  const nowTs = Date.UTC(2026, 11, 1, 5, 0, 0)
  const stats = createAgentInvocationStats(redis, () => nowTs)
  await stats.start()

  const failures = []
  const diagnostics = createAgentDiagnostics({
    now: () => nowTs,
    logger: { info() {}, warn() {}, error() {} },
    onFailure: event => failures.push(event),
    sink: {
      async append(event) {
        await stats.record(event)
        return true
      },
    },
  })

  const capabilities = createAgentCoreCapabilities(() => true, {
    onCall(name, outcome, durationMs) {
      diagnostics.emit({ stage: 'tool', operation: `cap.${name}`, outcome, durationMs })
    },
  })
  capabilities.register([{
    name: 'personal.activity',
    description: 'test',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    available: () => true,
    async execute() { return { status: 'succeeded', content: 'ok' } },
  }])

  const result = await capabilities.call('personal.activity', {}, {
    agentId: 'daily',
    signal: new AbortController().signal,
    isCurrent: () => true,
  })
  assert.equal(result.status, 'succeeded')
  diagnostics.emit({ stage: 'runtime', operation: 'personal_work', outcome: 'succeeded', code: 'completed', durationMs: 12 })
  await diagnostics.flush()

  assert.equal(failures.length, 0)
  const report = await stats.query({
    view: { kind: 'global' },
    days: 7,
    catalog: [
      { kind: 'tool', name: 'cap.personal.activity', category: 'Core 能力', enabled: true },
      ...KNOWN_JOB_DEFINITIONS.filter(job => job.name === 'personal_work').map(job => ({ kind: 'job', ...job, enabled: true })),
    ],
  })
  assert.equal(report.items.find(item => item.name === 'cap.personal.activity')?.window.succeeded, 1)
  assert.equal(report.items.find(item => item.name === 'personal_work')?.window.succeeded, 1)
})

test('GET /api/runtime/invocations enforces query validation and binding visibility', async () => {
  const redis = createMemoryInvocationRedis()
  const nowTs = Date.UTC(2026, 11, 1, 6, 0, 0)
  const stats = createAgentInvocationStats(redis, () => nowTs)
  await stats.start()

  const visibleBinding = makeBinding('daily', '10001')
  const hiddenBinding = makeBinding('secret', '99999')
  await stats.record({
    version: 1, id: 'e1', traceId: 't1', at: nowTs,
    scope: { kind: 'conversation', binding: visibleBinding },
    stage: 'tool', operation: 'deltaForceTool', outcome: 'succeeded',
  })

  const services = createStandaloneAgentOperations({
    directory: {
      async read() { return {} },
      async accounts() { return [] },
      async visibleBindings() { return [{ binding: visibleBinding }] },
    },
    traffic: { async list() { return { dates: [], rows: [], startedAt: nowTs } } },
    invocations: stats,
    invocationCatalog: () => [{ kind: 'tool', name: 'deltaForceTool', category: '内置工具', enabled: true }],
    readiness: () => ({ ready: true, accounts: [] }),
    journal: () => ({ degraded: false, written: 0, failed: 0 }),
    dataDir: process.cwd(),
    apps: {},
  })
  const route = services.find(service => service.operation === 'invocations.read')
  assert.ok(route)

  const ctx = {
    principal: { id: 'admin', username: 'admin', via: 'session' },
    signal: new AbortController().signal,
    isCurrent: () => true,
    ensureCurrent() {},
  }
  const req = (query) => ({ method: 'GET', pathname: '/api/runtime/invocations', params: {}, query, body: null })

  const globalRes = await route.handle(req({ days: '7' }), ctx)
  assert.equal(globalRes.kind, 'json')
  assert.equal(globalRes.value.items[0].window.succeeded, 1)

  const scopeRes = await route.handle(req({ days: '7', scopeKey: agentConversationKey(visibleBinding) }), ctx)
  assert.equal(scopeRes.value.scope.kind, 'scope')
  assert.equal(scopeRes.value.items[0].window.succeeded, 1)

  await assert.rejects(() => route.handle(req({ days: '99' }), ctx), error => error instanceof AgentConsoleError && error.code === 'invalid_request')
  await assert.rejects(() => route.handle(req({ agentId: 'daily', scopeKey: agentConversationKey(visibleBinding) }), ctx), error => error instanceof AgentConsoleError && error.code === 'invalid_request')
  await assert.rejects(() => route.handle(req({ agentId: 'secret' }), ctx), error => error instanceof AgentConsoleError && error.code === 'not_found')
  await assert.rejects(() => route.handle(req({ scopeKey: agentConversationKey(hiddenBinding) }), ctx), error => error instanceof AgentConsoleError && error.code === 'not_found')
})

test('mergeInvocationCatalog includes historical Redis entries no longer in live catalog as disabled', () => {
  const dates30d = Array.from({ length: 30 }, (_, i) => `2026-11-${String(30 - i).padStart(2, '0')}`)
  const daily30d = dates30d.map((date, i) => ({
    date,
    total: i === 0 ? 3 : 0,
    succeeded: i === 0 ? 3 : 0,
    failed: 0,
    unknown: 0,
    cancelled: 0,
  }))
  const merged = mergeInvocationCatalog({
    catalog: [],
    records: [{ kind: 'tool', name: 'legacyRemovedTool', daily30d }],
    dates30d,
    windowDays: 7,
  })
  assert.equal(merged.items.length, 1)
  assert.equal(merged.items[0].enabled, false)
  assert.equal(merged.items[0].status, 'disabled')
  assert.equal(merged.items[0].window.succeeded, 3)
})
