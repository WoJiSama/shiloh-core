import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { GroupGovernanceRule } from '../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  createFileJarvisSettingsStore, DEFAULT_GROUP_GOVERNANCE_SETTINGS, DEFAULT_JARVIS_SETTINGS,
  validateJarvisSettingsData,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'

const sundayEvening = Date.UTC(2026, 11, 6, 12, 5)
const ownerScope = { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const publicScope = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'qq-group' } satisfies UnifiedScopeKey
const governanceRule = {
  groupId: '123456', enabled: true, joinVerificationEnabled: true, joinTimeoutSeconds: 180,
  burstEnabled: true, burstMaxMessages: 6, burstWindowSeconds: 10, adGuardEnabled: true, adKeywords: ['促销返利'],
  actionMode: 'warn', muteDurationSeconds: 600, dryRun: true,
} satisfies GroupGovernanceRule

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-phase9-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function assertPrivateFile(path: string) {
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
}

test('Phase 8 snapshots load with disabled governance defaults and support a versioned settings round trip', async t => {
  const filePath = join(await tempDir(t), 'jarvis-settings.json')
  const { groupGovernance: _governance, ...phase8 } = DEFAULT_JARVIS_SETTINGS
  const legacy = { ...phase8, schema: 1, version: 8, updatedAt: sundayEvening - 1, qqOwnerMemorySync: false }
  await writeFile(filePath, JSON.stringify(legacy))
  const store = createFileJarvisSettingsStore({ filePath, now: () => sundayEvening })
  const loaded = await store.load()
  assert.deepEqual(loaded, { ...legacy, groupGovernance: { enabled: false, rules: [] } })
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), legacy)

  const settings = { ...phase8, qqOwnerMemorySync: false, groupGovernance: { enabled: true, rules: [governanceRule] } }
  const expected = { ...settings, schema: 1, version: 9, updatedAt: sundayEvening }
  assert.deepEqual(await store.save(settings, { expectedVersion: 8 }), { ok: true, snapshot: expected })
  const reopened = createFileJarvisSettingsStore({ filePath })
  assert.deepEqual(await reopened.load(), expected)
  assert.deepEqual(await reopened.save(settings, { expectedVersion: 8 }), { ok: false, reason: 'version_conflict' })
  await assertPrivateFile(filePath)
})

test('Phase 9 settings validate governance defaults and bounds', () => {
  const partialRule = { groupId: '123456', enabled: true, joinVerificationEnabled: true, burstEnabled: true,
    adGuardEnabled: true, adKeywords: ['促销返利'] }
  const governance = { enabled: true, rules: [partialRule] }
  assert.deepEqual(validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, groupGovernance: governance }).groupGovernance,
    { ...governance, rules: [governanceRule] })

  assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, groupGovernance: null }), TypeError)
  for (const [field, values] of Object.entries({ enabled: ['true'], rules: [null, {}, [governanceRule, governanceRule]] })) {
    for (const value of values) assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS,
      groupGovernance: { ...DEFAULT_GROUP_GOVERNANCE_SETTINGS, [field]: value } }), TypeError, `groupGovernance.${field} rejected`)
  }
  const invalidRules = { groupId: [''], joinTimeoutSeconds: [29, 1801], burstMaxMessages: [2, 31], burstWindowSeconds: [2, 121],
    muteDurationSeconds: [59, 86_401], actionMode: ['ban'], dryRun: [0], adKeywords: [[''], [1]], rawToken: ['credential-fixture'] }
  for (const [field, values] of Object.entries(invalidRules)) {
    for (const value of values) assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS,
      groupGovernance: { enabled: true, rules: [{ ...governanceRule, [field]: value }] } }), TypeError, field)
  }
})

function ownerAuth(): AgentConsoleAuthPort {
  const principal: AgentConsolePrincipal = { id: 'owner-phase9', username: 'owner', via: 'token' }
  return {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === 'phase9-console-fixture' ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent() { return true },
  }
}

function modelSse(delta: Record<string, unknown>, finishReason: string): Response {
  const chunk = { choices: [{ delta, finish_reason: finishReason }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

test('Phase 9 console governance HTTP and owner tool scoping work end to end', async t => {
  const dir = await tempDir(t)
  const frontendDir = join(dir, 'frontend')
  await mkdir(frontendDir)
  await writeFile(join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>')
  const secret = 'phase9-host-credential-fixture'
  const toolExposures: string[][] = []
  const mockFetch: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as {
      tools?: { function: { name: string } }[]
    }
    toolExposures.push((request.tools ?? []).map(tool => tool.function.name))
    return modelSse({ content: '收到。' }, 'stop')
  }
  const runtime = createStandaloneJarvisRuntime({ dataDir: join(dir, 'data'), agentId: ownerScope.agentId, ownerUserId: 'owner',
    resolveChatBackend: () => ({ apiUrl: 'https://chat.example.test/v1', apiKey: secret, model: 'fixture-model' }),
    fetch: mockFetch, now: () => sundayEvening })
  const authority = new AbortController()
  const server = createStandaloneAgentConsole({ frontendDir, port: 0, services: runtime.services, auth: ownerAuth(),
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    bindings: { list: () => [], resolve: () => undefined }, allowsResponse: () => true })

  try {
    const address = await server.listen()
    const base = `http://${address.address}:${address.port}/api/jarvis`
    const call = async <T = unknown>(method: string, route: string, body?: unknown, authenticated = true) => {
      const response = await fetch(base + route, { method, headers: {
        ...(authenticated ? { 'x-console-token': 'phase9-console-fixture' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, value: await response.json() as T }
    }
    runtime.start()
    assert.equal((await call('GET', '/governance/status', undefined, false)).status, 401)
    assert.deepEqual(await call('GET', '/governance/status'), { status: 200, value: { available: true, enabled: false, groups: [], events: [], pendingVerifications: [] } })

    const settings = { ...DEFAULT_JARVIS_SETTINGS, groupGovernance: { enabled: true, rules: [governanceRule] } }
    assert.equal((await call('PUT', '/settings', { expectedVersion: 0, settings: { ...settings,
      groupGovernance: { enabled: true, rules: [{ ...governanceRule, adKeywords: [secret] }] } } })).status, 400)
    assert.equal((await call('PUT', '/settings', { expectedVersion: 0, settings })).status, 200)
    const challenge = await runtime.groupGovernanceEngine.handleMemberJoin({ groupId: governanceRule.groupId, userId: 'member',
      occurredAt: sundayEvening, async sendGroupText() { assert.fail('dry run must not send a prompt') } })
    assert.match(challenge.code ?? '', /^\d{4}$/u)
    assert.deepEqual(await call('GET', '/governance/status'), { status: 200, value: {
      available: true, ...runtime.groupGovernanceEngine.getStatus(),
    } })
    const pending = runtime.groupGovernanceEngine.getStatus().pendingVerifications?.[0]
    assert.ok(pending)
    const resolution = { groupId: pending.groupId, userId: pending.userId, challengeId: pending.challengeId, action: 'cancel' }
    const route = '/governance/challenges/resolve'
    assert.equal((await call('POST', route, resolution, false)).status, 401)
    assert.equal((await call('POST', route, { ...resolution, action: 'kick' })).status, 400)
    assert.equal((await call('POST', route, resolution)).status, 200)
    assert.equal((await call('POST', route, resolution)).status, 404)
    assert.deepEqual(runtime.groupGovernanceEngine.getStatus().pendingVerifications, [])

    const turn = { text: '你好', directlyAddressed: true, occurredAt: sundayEvening, senderName: 'Owner' }
    await runtime.kernel.runTurn({ ...turn, scope: ownerScope, senderId: 'owner', turnId: 'p9-owner', platform: 'web' })
    assert.deepEqual(toolExposures[0]?.filter(name => name.startsWith('shiloh_')), [
      'shiloh_group_digest', 'shiloh_vibe_feedback',
    ])
    toolExposures.length = 0
    const publicTurn = await runtime.kernel.runTurn({ ...turn, scope: publicScope, senderId: 'member', turnId: 'p9-public', platform: 'qq' })
    assert.equal(publicTurn.toolCallsExecuted, 0)
    assert.ok(toolExposures.length > 0 && toolExposures.every(names => names.every(name => !name.startsWith('shiloh_'))))

    const savedSettings = await readFile(join(dir, 'data', 'jarvis-settings.json'), 'utf8')
    assert.ok(!savedSettings.includes(secret))
  } finally {
    authority.abort()
    await server.close()
    await runtime.close()
  }
})
