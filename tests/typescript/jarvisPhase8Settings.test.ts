import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { JarvisMcpServerSetting } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { JarvisSettingsData } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import {
  createFileJarvisSettingsStore, DEFAULT_BUTLER_BRIEFING_SETTINGS, DEFAULT_BUTLER_MEMORY_SETTINGS,
  DEFAULT_GOAL_TRACKING_SETTINGS, DEFAULT_GROUP_GOVERNANCE_SETTINGS, DEFAULT_JARVIS_MCP_SERVERS, DEFAULT_JARVIS_SETTINGS,
  DEFAULT_JOURNAL_SETTINGS, DEFAULT_QQ_KERNEL_SETTINGS, DEFAULT_WEEKLY_REFLECTION_SETTINGS, validateJarvisSettingsData,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'

const timestamp = Date.parse('2026-01-02T20:03:04.000Z')
const now = () => timestamp

const phase8Defaults = {
  personaBindings: {
    defaultPersonaId: 'default', devicePersonas: {}, groupPersonas: {}, sessionPersonas: {},
  },
  memoryConsolidation: {
    enabled: true, idleThresholdMs: 600_000, minMessagesToConsolidate: 6, maxMessagesPerPass: 40,
    extractFacts: true, updateRollingSummary: true, embedNewMemories: true,
  },
  briefing: {
    enabled: false, morningEnabled: true, morningHour: 8, eveningEnabled: true, eveningHour: 21,
    includeDevices: true, includeCommitments: true, includeTasks: true, respectQuietHours: true,
  },
  mcpServers: [],
}

const httpServer = {
  name: 'Work-Calendar', enabled: true, transport: 'http', baseUrl: 'https://calendar.example.test/mcp',
  authHeaderName: 'Authorization', authTokenEnv: 'JARVIS_CALENDAR_TOKEN', trustDomain: 'owner',
  defaultRiskTier: 'L1_SAFE_WRITE', includeTools: ['list_events', 'create_event'], excludeTools: ['delete_event'],
} satisfies JarvisMcpServerSetting

const sseServer = {
  name: 'public_feed', enabled: false, transport: 'sse', baseUrl: 'http://localhost:8080/sse',
  trustDomain: 'public', defaultRiskTier: 'L0_READ',
} satisfies JarvisMcpServerSetting

const stdioServer = {
  name: '_local_tasks', enabled: true, transport: 'stdio', command: 'node',
  args: ['tasks-server.js', '--label', '', 'project tasks'], cwd: './mcp tasks', envNames: ['JARVIS_TASK_TOKEN', '_WORKSPACE'],
  trustDomain: 'owner', defaultRiskTier: 'L2_CONFIRM_REQUIRED',
} satisfies JarvisMcpServerSetting

async function settingsPath(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-phase8-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'jarvis-settings.json')
}

function invalidField(field: string) {
  return { name: 'TypeError', message: `Invalid Jarvis settings field ${field}` }
}

test('A missing settings file loads the Phase 8 defaults', async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  assert.deepEqual(await store.load(), { schema: 1, version: 0, updatedAt: 0, ...DEFAULT_JARVIS_SETTINGS, ...phase8Defaults })

  assert.equal(DEFAULT_JARVIS_SETTINGS.memoryConsolidation, DEFAULT_BUTLER_MEMORY_SETTINGS)
  assert.equal(DEFAULT_JARVIS_SETTINGS.briefing, DEFAULT_BUTLER_BRIEFING_SETTINGS)
  assert.equal(DEFAULT_JARVIS_SETTINGS.mcpServers, DEFAULT_JARVIS_MCP_SERVERS)
  assert.ok(Object.isFrozen(DEFAULT_BUTLER_MEMORY_SETTINGS))
  assert.ok(Object.isFrozen(DEFAULT_BUTLER_BRIEFING_SETTINGS))
  assert.ok(Object.isFrozen(DEFAULT_JARVIS_MCP_SERVERS))
})

test('Phase 5 and Phase 7 files load Phase 8 defaults and can be saved', async t => {
  const { quietHours, voice, zones, pushChannels, personaExtensions } = DEFAULT_JARVIS_SETTINGS
  const phase5: JarvisSettingsData = {
    quietHours: { ...quietHours, sleepFrom: 22 }, voice, zones, pushChannels, personaExtensions, qqOwnerMemorySync: false,
  }
  const phase7: JarvisSettingsData = { ...phase5, qqKernel: { ...DEFAULT_QQ_KERNEL_SETTINGS, groupCooldownMs: 30_000 } }
  const previousSettings = [[5, phase5], [7, phase7]] as const

  for (const [version, settings] of previousSettings) {
    await t.test(`Phase ${version}`, async t => {
      const filePath = await settingsPath(t)
      const previous = { schema: 1, version, updatedAt: timestamp - 1, ...settings }
      await writeFile(filePath, JSON.stringify(previous), 'utf8')

      const store = createFileJarvisSettingsStore({ filePath, now })
      const expected = { ...previous, doNotDisturb: false, qqKernel: settings.qqKernel ?? DEFAULT_QQ_KERNEL_SETTINGS, ...phase8Defaults,
        goalTracking: DEFAULT_GOAL_TRACKING_SETTINGS, weeklyReflection: DEFAULT_WEEKLY_REFLECTION_SETTINGS,
        groupGovernance: DEFAULT_GROUP_GOVERNANCE_SETTINGS, journal: DEFAULT_JOURNAL_SETTINGS }
      assert.deepEqual(await store.load(), expected)

      const snapshot = { ...expected, version: version + 1, updatedAt: timestamp }
      assert.deepEqual(await store.save(settings, { expectedVersion: version }), { ok: true, snapshot })
      assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), snapshot)
    })
  }
})

test('Legacy persona bindings load with an empty Web session map', async t => {
  const filePath = await settingsPath(t)
  const previous = {
    schema: 1, version: 8, updatedAt: timestamp - 1,
    ...DEFAULT_JARVIS_SETTINGS,
    personaBindings: {
      defaultPersonaId: 'ruanxi', devicePersonas: { 'win-pc': 'pgtw2wf' }, groupPersonas: { '888888': 'default' },
    },
  }
  await writeFile(filePath, JSON.stringify(previous), 'utf8')

  const store = createFileJarvisSettingsStore({ filePath, now })
  assert.deepEqual(await store.load(), {
    ...previous, personaBindings: { ...previous.personaBindings, sessionPersonas: {} },
  })
})

test('Web session persona bindings round-trip valid IDs and reject invalid IDs and oversized maps', async t => {
  const filePath = await settingsPath(t)
  const store = createFileJarvisSettingsStore({ filePath, now })
  const invalidMaps: Record<string, string>[] = [
    { 'web:workbench': 'ruanxi' },
    { ['x'.repeat(129)]: 'ruanxi' },
    Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`session-${i}`, 'ruanxi'])),
  ]
  for (const sessionPersonas of invalidMaps) {
    const settings = {
      ...DEFAULT_JARVIS_SETTINGS,
      personaBindings: { ...phase8Defaults.personaBindings, sessionPersonas },
    }
    await assert.rejects(store.save(settings, { expectedVersion: 0 }), invalidField('personaBindings.sessionPersonas'))
  }
  const sessionPersonas = { legacy: 'pgtw2wf', ['x'.repeat(65)]: 'ruanxi', ['x'.repeat(128)]: 'ruanxi' }
  const settings = { ...DEFAULT_JARVIS_SETTINGS, personaBindings: { ...phase8Defaults.personaBindings, sessionPersonas } }
  const saved = await store.save(settings, { expectedVersion: 0 })
  assert.equal(saved.ok, true)
  const reopened = createFileJarvisSettingsStore({ filePath, now })
  assert.deepEqual((await reopened.load()).personaBindings?.sessionPersonas, sessionPersonas)
})

test('Phase 8 settings round-trip across HTTP, SSE and stdio with version checks', async t => {
  const filePath = await settingsPath(t)
  const store = createFileJarvisSettingsStore({ filePath, now })
  const settings: JarvisSettingsData = {
    ...DEFAULT_JARVIS_SETTINGS,
    personaBindings: {
      ...phase8Defaults.personaBindings,
      sessionPersonas: { 'workbench-1': 'pgtw2wf', 'workbench-2': 'ruanxi' },
    },
    memoryConsolidation: {
      enabled: false, idleThresholdMs: 60_000, minMessagesToConsolidate: 100, maxMessagesPerPass: 100,
      extractFacts: false, updateRollingSummary: false, embedNewMemories: false,
    },
    briefing: {
      enabled: true, morningEnabled: false, morningHour: 0, eveningEnabled: false, eveningHour: 23,
      includeDevices: false, includeCommitments: false, includeTasks: false, respectQuietHours: false,
    },
    mcpServers: [httpServer, sseServer, stdioServer],
  }

  const snapshot = { schema: 1, version: 1, updatedAt: timestamp, ...settings }
  assert.deepEqual(await store.save(settings, { expectedVersion: 0 }), { ok: true, snapshot })
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), snapshot)
  const reopened = createFileJarvisSettingsStore({ filePath, now })
  assert.deepEqual(await reopened.load(), snapshot)

  const next = { ...settings, mcpServers: [sseServer, stdioServer] }
  assert.deepEqual(await reopened.save(next, { expectedVersion: 0 }), { ok: false, reason: 'version_conflict' })
  assert.deepEqual(await store.load(), snapshot)
  const updated = { ...snapshot, ...next, version: 2, updatedAt: timestamp + 1 }
  assert.deepEqual(await reopened.save(next, { expectedVersion: 1, now: timestamp + 1 }), { ok: true, snapshot: updated })
  assert.deepEqual(await store.load(), updated)
})

test('Consolidation and briefing settings require booleans and bounded integers', () => {
  const invalidSections = [
    ['memoryConsolidation', { ...DEFAULT_BUTLER_MEMORY_SETTINGS, minMessagesToConsolidate: 2 }, [
      ['enabled', 1], ['extractFacts', 'true'], ['updateRollingSummary', null], ['embedNewMemories', 0],
      ['idleThresholdMs', 59_999], ['idleThresholdMs', 86_400_001], ['idleThresholdMs', 60_000.5],
      ['minMessagesToConsolidate', 1], ['minMessagesToConsolidate', 101],
      ['maxMessagesPerPass', 3], ['maxMessagesPerPass', 201],
    ]],
    ['briefing', DEFAULT_BUTLER_BRIEFING_SETTINGS, [
      ['enabled', 1], ['morningEnabled', 1], ['eveningEnabled', 1], ['includeDevices', 1],
      ['includeCommitments', 1], ['includeTasks', 1], ['respectQuietHours', 1],
      ['morningHour', -1], ['morningHour', 24], ['morningHour', 8.5],
      ['eveningHour', -1], ['eveningHour', 24], ['eveningHour', '21'],
    ]],
  ] as const

  for (const [section, defaults, invalidFields] of invalidSections) {
    assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, [section]: null }), invalidField(section))
    for (const [field, value] of invalidFields) {
      const settings = { ...DEFAULT_JARVIS_SETTINGS, [section]: { ...defaults, [field]: value } }
      assert.throws(() => validateJarvisSettingsData(settings), invalidField(`${section}.${field}`), `${field} = ${value}`)
    }
  }

  const memoryConsolidation = { ...DEFAULT_BUTLER_MEMORY_SETTINGS, minMessagesToConsolidate: 6, maxMessagesPerPass: 5 }
  assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, memoryConsolidation }),
    invalidField('memoryConsolidation.maxMessagesPerPass'))
})

test('MCP settings reject too many servers, duplicate names and invalid common fields', () => {
  const tooMany = Array.from({ length: 9 }, (_, i) => ({ ...httpServer, name: `server-${i}` }))
  assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, mcpServers: tooMany }), invalidField('mcpServers'))
  const duplicates = [httpServer, { ...stdioServer, name: httpServer.name }]
  assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, mcpServers: duplicates }), invalidField('mcpServers.name'))

  const tooManyTools = Array.from({ length: 65 }, (_, i) => `tool_${i}`)
  const invalidFields = [
    ['name', '1server'], ['name', 'a'.repeat(41)], ['name', 'bad/name'], ['enabled', 'true'],
    ['transport', 'websocket'], ['trustDomain', 'guest'], ['defaultRiskTier', 'L3_DENY'],
    ['includeTools', tooManyTools], ['includeTools', ['list', 'list']], ['includeTools', ['']],
    ['excludeTools', tooManyTools], ['excludeTools', ['delete', 'delete']], ['excludeTools', [' ']],
    ['includeTools', ['x'.repeat(129)]], ['excludeTools', ['bad\u0085tool']],
  ] as const
  for (const [field, value] of invalidFields) {
    const settings = { ...DEFAULT_JARVIS_SETTINGS, mcpServers: [{ ...httpServer, [field]: value }] }
    assert.throws(() => validateJarvisSettingsData(settings), invalidField(`mcpServers.${field}`), field)
  }
})

test('HTTP and SSE settings enforce URL, header and transport requirements', () => {
  const invalidFields: [field: string, value: unknown, errorField?: string][] = [
    ['baseUrl', undefined], ['baseUrl', 'https://'], ['baseUrl', 'ftp://calendar.example.test/mcp'],
    ['baseUrl', 'https://user:fixture@calendar.example.test/mcp'], ['baseUrl', 'https://calendar.example.test/mcp#'],
    ['authHeaderName', 'Bad:Header'], ['authHeaderName', 'X'.repeat(129)],
    ['authHeaderName', 'Host'], ['authHeaderName', 'cOoKiE'], ['authHeaderName', 'Content-Length'],
    ['command', 'node', 'transport'], ['args', [], 'transport'], ['cwd', './mcp', 'transport'], ['envNames', [], 'transport'],
  ]
  for (const server of [httpServer, sseServer]) {
    for (const [field, value, errorField = field] of invalidFields) {
      const settings = { ...DEFAULT_JARVIS_SETTINGS, mcpServers: [{ ...server, [field]: value }] }
      assert.throws(() => validateJarvisSettingsData(settings), invalidField(`mcpServers.${errorField}`), `${server.transport}.${field}`)
    }
  }
})

test('MCP credentials must be environment variable references before saving', async t => {
  const filePath = await settingsPath(t)
  const store = createFileJarvisSettingsStore({ filePath, now })
  const settings = { ...DEFAULT_JARVIS_SETTINGS, mcpServers: [httpServer] }
  const snapshot = { schema: 1, version: 1, updatedAt: timestamp, ...settings }
  assert.deepEqual(await store.save(settings, { expectedVersion: 0 }), { ok: true, snapshot })

  for (const authTokenEnv of ['sk-1234', 'Bearer abc', 'TOKEN=fixture', 'lowercase_token', 'A'.repeat(129)]) {
    const invalid = { ...settings, mcpServers: [{ ...httpServer, authTokenEnv }] }
    await assert.rejects(store.save(invalid, { expectedVersion: 1 }), invalidField('mcpServers.authTokenEnv'))
  }
  const rawCredentialField = { ...settings, mcpServers: [{ ...httpServer, authToken: 'Bearer abc' }] }
  await assert.rejects(store.save(rawCredentialField, { expectedVersion: 1 }), invalidField('mcpServers'))
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), snapshot)
})

test('Stdio settings enforce process, environment and transport requirements', () => {
  const tooManyEnvNames = Array.from({ length: 33 }, (_, i) => `ENV_${i}`)
  const invalidFields: [field: string, value: unknown, errorField?: string][] = [
    ['command', undefined], ['command', ' '], ['command', 'x'.repeat(513)], ['command', 'no\0de'],
    ['args', Array(65).fill('')], ['args', ['x'.repeat(1025)]], ['args', [1]], ['args', ['bad\0arg']], ['args', ['bad\narg']],
    ['cwd', ''], ['cwd', 'x'.repeat(513)], ['cwd', 'bad\tdir'],
    ['envNames', tooManyEnvNames], ['envNames', ['TOKEN', 'TOKEN']], ['envNames', ['TOKEN=fixture']], ['envNames', ['1TOKEN']],
    ['baseUrl', httpServer.baseUrl, 'transport'], ['authHeaderName', httpServer.authHeaderName, 'transport'],
    ['authTokenEnv', httpServer.authTokenEnv, 'transport'],
  ]
  for (const [field, value, errorField = field] of invalidFields) {
    const settings = { ...DEFAULT_JARVIS_SETTINGS, mcpServers: [{ ...stdioServer, [field]: value }] }
    assert.throws(() => validateJarvisSettingsData(settings), invalidField(`mcpServers.${errorField}`), field)
  }
})
