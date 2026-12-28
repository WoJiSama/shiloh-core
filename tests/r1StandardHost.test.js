import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { initializeStandardHost, openStandardHost } = await load('bootstrap/standaloneStandardHost.js')
const { readStandaloneAgentConfig } = await load('bootstrap/standaloneAgentConfig.js')
const { acquirePlatformHost } = await load('bootstrap/platformHostAuthority.js')
const { nextStandaloneConfigDatabaseContent } = await load('bootstrap/standaloneAgentConfigDatabase.js')
const { publishStandaloneAgentConfigDatabase } = await load('bootstrap/standaloneAgentConfigSources.js')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT || '.'), '.build-r1-standard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return path.join(root, 'agent-config.sqlite')
}
function publish(file, host, bindings) {
  const content = nextStandaloneConfigDatabaseContent({ format: 'json', personas: undefined,
    host: JSON.stringify({ version: 1, instance: 'home', ...host }),
    bindings: JSON.stringify({ version: 1, agents: [], connections: [], bindings: [], ...bindings }),
  })
  publishStandaloneAgentConfigDatabase(file, content, () => {})
}

test('cold boot without any provider, channel, Redis service or living persona supports owner setup and an authenticated console', { timeout: 60_000 }, async t => {
  const file = fixture(t)
  initializeStandardHost(file)
  assert.throws(() => initializeStandardHost(file))
  const config = readStandaloneAgentConfig(file, {})
  assert.equal(config.assembly, 'standard')
  assert.equal(config.usesChannelRuntime, false)
  assert.equal(config.personaLiving, false)
  assert.equal(config.console.host, '127.0.0.1')
  assert.equal(config.identity.agentId, 'shiloh')
  assert.equal(config.connections.length, 0)
  config.console = { ...config.console, port: 0 }
  const stopped = new AbortController()
  const host = await openStandardHost(config, { signal: stopped.signal, onLost: () => stopped.abort() })
  try {
    assert.equal(host.runtime.innerLife, undefined)
    assert.equal(host.runtime.journalService, undefined)
    assert.equal(host.runtime.getMoodSnapshot().mood, 'idle')
    assert.ok(host.runtime.goalTracker && host.runtime.briefingService && host.runtime.reflectionService)
    const endpoint = 'http://127.0.0.1:' + host.address.port
    const request = (url, init) => fetch(endpoint + url, { signal: AbortSignal.timeout(10_000), ...init })
    if (fs.existsSync(path.join(config.console.frontendDir, 'index.html'))) {
      const page = await request('/')
      assert.equal(page.status, 200)
      assert.match(await page.text(), /id="app"/u)
    }
    assert.equal((await request('/api/workspace')).status, 401)
    assert.equal((await (await request('/api/auth/state')).json()).hasUser, false)
    const setup = await request('/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'operator', password: 'test-only-operator-password' }) })
    assert.equal(setup.status, 200)
    const cookie = setup.headers.get('set-cookie').split(';')[0]
    for (const url of ['/api/workspace', '/api/host/readiness', '/api/jarvis/devices', '/api/jarvis/sessions', '/api/config-state']) {
      const response = await request(url, { headers: { cookie } })
      const result = await response.json()
      assert.equal(response.status, 200, url + ' ' + JSON.stringify(result))
      if (url === '/api/host/readiness') assert.equal(result.ready, true)
      if (url === '/api/workspace') {
        assert.equal(result.agents[0].id, 'shiloh')
        assert.deepEqual(result.connections, [])
      }
    }
    assert.equal((await request('/api/plugins')).status, 401)
    const list = await request('/api/plugins', { headers: { cookie } })
    assert.equal(list.status, 200)
    const { plugins, packs } = await list.json()
    assert.ok(plugins.every(p => p.phase === 'running' && !/^channel-|^persona-|^qq-/u.test(p.id)))
    assert.ok(packs.some(p => p.id === 'inspection' && p.schema.fields[0].key === 'view'))
    const inspect = overrides => request('/api/plugins/invoke', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ packId: 'inspection', capabilityId: 'inspection.count', input: { view: '在线设备' }, ...overrides }),
    })
    assert.equal((await inspect({ principalId: 'forged' })).status, 400)
    assert.equal((await inspect({ capabilityId: 'hub.health' })).status, 400)
    const inspected = await inspect({})
    const inspection = await inspected.json()
    assert.equal(inspected.status, 200, JSON.stringify(inspection))
    assert.deepEqual(inspection.output, { metric: '在线设备', count: 0 })
    assert.equal(inspection.status, 'succeeded')
    assert.deepEqual(packs.find(p=>p.id==='inspection').schema.fields[0].options,['execution','device'])
    const current=await inspect({input:{view:'device'}})
    assert.equal(current.status,200)
    assert.deepEqual((await current.json()).output,{metric:'device',count:0})
    const scope = { ...config.identity, taskId: inspection.taskId, executionId: inspection.executionId }
    assert.equal(host.runtime.executions.getTaskStatus(scope), 'succeeded')
    assert.equal(host.runtime.executions.listReceipts(scope).length, 1)
    await host.runtime.pluginHost.stop('inspection')
    assert.equal((await inspect({})).status, 503)
    assert.equal((await request('/api/plugins', { headers: { cookie } }).then(r => r.json())).packs.some(p => p.id === 'inspection'), false)
    const providers = await (await request('/api/ai/config', { headers: { cookie } })).json()
    assert.deepEqual(providers.sections.model, [])
    const key = 'offline-setup-key-for-test'
    const updated = await request('/api/ai/config', {
      method: 'PUT', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: providers.revisions.model, configKey: 'model',
        providers: [{ baseUrl: 'https://model.invalid/v1', name: 'local-test', apiKey: key }] }),
    })
    const response = await updated.text()
    assert.equal(updated.status, 200, response)
    assert.equal(response.includes(key), false)
    assert.equal(readStandaloneAgentConfig(file, {}).modelPools.model.entries[0].backend.apiKey, key)
    assert.equal(fs.readFileSync(file).includes(Buffer.from(key)), false)
    assert.throws(() => acquirePlatformHost({ ...config, onLost() {} }), /已有运行/)
  } finally {
    await host.close()
  }
  assert.equal(stopped.signal.aborted, false)
  const again = acquirePlatformHost({ ...config, onLost() {} })
  assert.equal(again.scopedOwner, true)
  again.close()
  for (const field of ['tenantId','agentId','ownerUserId']) {
    assert.throws(() => acquirePlatformHost({ ...config, identity: { ...config.identity, [field]: 'other' }, onLost() {} }), /绑定其他身份/)
  }
})

test('standard defaults need only a host identity and never infer it from a vertical service or from the first agent', t => {
  const file = fixture(t)
  publish(file, { identity: { agentId: 'chief', ownerUserId: 'owner-A' } }, { agents: [{ id: 'other', personaId: null }] })
  const config = readStandaloneAgentConfig(file, { SHILOH_AGENT_REDIS_URL: 'not-a-redis-url' })
  assert.equal(config.assembly, 'standard')
  assert.equal(config.identity.ownerUserId, 'owner-A')
  assert.equal(config.identity.agentId, 'chief')
  assert.equal(config.console.enabled, true)
  assert.equal(config.usesChannelRuntime, false)
  assert.equal(config.modelPools.model.entries[0].backend.apiUrl, '')
})

test('production v1 keeps connection, agent, owner and persona at upgrade; explicit identity always takes priority', t => {
  for (const explicit of [false, true]) {
    const file = fixture(t)
    publish(file, {
      ...(explicit ? { identity: { agentId: 'chosen', ownerUserId: '87654' } } : {}),
      model: { baseUrl: 'https://fixture.invalid/v1', name: 'example', apiKeyEnv: 'MODEL_KEY' },
      bilibiliQuality: { enabled: false, masters: [{ id: '98765', platform: 'qq', namespace: 'global' }] },
      connections: [{ id: 'main', url: 'ws://127.0.0.1:3001' }],
    }, { agents: [{ id: 'daily', personaId: 'default' }],
      connections: [{ id: 'main', platform: 'qq', namespace: 'global', accountId: '12345' }] })
    const config = readStandaloneAgentConfig(file, { MODEL_KEY: 'fixture-key', SHILOH_AGENT_REDIS_URL: 'redis://127.0.0.1:8888' })
    assert.equal(config.assembly, 'legacy-compatible')
    assert.equal(config.identity.ownerUserId, explicit ? '87654' : '98765')
    assert.equal(config.identity.agentId, explicit ? 'chosen' : 'daily')
    assert.equal(config.qqOwners[0].id, config.identity.ownerUserId)
    assert.equal(config.personaLiving, true)
    assert.equal(config.usesChannelRuntime, true)
    assert.equal(config.connections[0].connection.id, 'main')
    assert.equal(config.redisUrl, 'redis://127.0.0.1:8888')
  }
})

test('host lease loss retires authority immediately and never releases a successor lease', t => {
  const file = fixture(t)
  initializeStandardHost(file)
  const config = readStandaloneAgentConfig(file, {})
  let lost = 0
  const lease = acquirePlatformHost({ ...config, onLost() { lost++ } })
  const db = new DatabaseSync(path.join(config.dataDir, 'jarvis-unified.sqlite'))
  try {
    db.exec("UPDATE platform_host SET lease_id='next'")
    assert.equal(lease.isCurrent(), false)
    assert.equal(lost, 1)
    lease.close()
    assert.equal(db.prepare('SELECT lease_id FROM platform_host').get().lease_id, 'next')
  } finally { db.close(); lease.close() }
})
