import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisSettingsServices } from '../../apps/server/bootstrap/standaloneAgentConsoleSettings.js'
import type { AgentConsoleAuthPort, AgentConsoleService } from '../../packages/core/contracts/agentConsole.js'
import type { KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { AgentTool } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { JarvisSettingsData } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { QqGroupExtensionPolicy, QqKernelSettings } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  categorizeLegacyQqTool, createQqExtensionRegistryFromLegacyTools, resolveQqExtensionScopePolicy,
} from '../../apps/server/modules/extensions/infrastructure/qqExtensionBridge.js'
import { QQ_VERTICAL_MANIFESTS, type QqVerticalId } from '../../plugins/qq-verticals/modules/extensions/infrastructure/qqVerticalCatalog.js'
import {
  createFileJarvisSettingsStore, DEFAULT_JARVIS_SETTINGS, DEFAULT_QQ_KERNEL_SETTINGS, validateJarvisSettingsData,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'

const timestamp = Date.parse('2026-01-02T20:03:04.000Z')
const now = () => timestamp
const publicScope = { agentId: 'jarvis-test', trustDomain: 'public', scopeKind: 'group', scopeId: '10001' } satisfies UnifiedScopeKey
const ownerScope = { ...publicScope, trustDomain: 'owner', scopeKind: 'private', scopeId: 'owner' } satisfies UnifiedScopeKey
const qqGroup = { platform: 'qq', scope: publicScope }

const namesByVertical: Readonly<Record<Exclude<QqVerticalId, 'qq-group-governance'>, readonly string[]>> = {
  'qq-dice': ['diceTool', 'rollDiceTool', 'drawTarot', 'draw_from_deck'],
  'qq-games': ['turtleSoupTool', 'groupGameTool', 'umaRaceTool', 'deltaForceTool'],
  'qq-media-relay': [
    'bilibiliRelay', 'DouYinTool', 'xiaohongshu_tool', 'YouTubeRelayTool', 'pixivSearchTool',
    'searchVideoTool', 'searchMusicTool', 'bingImageSearchTool', 'sendLocalEmojiTool', 'emojiSearchTool',
  ],
  'qq-torrent-magnet': ['torrentDownloadTool', 'searchMagnetTool'],
  'qq-group-admin': [
    'groupAdminTool', 'moderationTool', 'muteMemberTool', 'kickMemberTool', 'group-log-export',
    'jinyanTool', 'changeCardTool', 'recallTool',
  ],
  'qq-social-qzone': ['QQZoneTool', 'simQzoneInteract', 'sendGiftTool', 'claim_red_packet', 'grabRedBagTool', 'pokeTool', 'likeProfile', 'likeTool'],
}
const coreToolNames = ['coreCapabilities', 'jarvis_memory_search', 'searchInformationTool', 'controllerTool', 'humanFeedbackTool', 'commuteTool']

function registryFixture() {
  const names = [...Object.values(namesByVertical).flat(), ...coreToolNames]
  const tools = names.map((name): AgentTool => ({
    name, description: name, parameters: { type: 'object', properties: {}, required: [] },
    async execute(input, context) {
      return { status: 'succeeded', content: JSON.stringify({ input, groupId: context.binding.target.id, userId: context.actor.user?.id }) }
    },
  }))
  return createQqExtensionRegistryFromLegacyTools({
    tools,
    buildLegacyContext(context) {
      const user = { platform: context.platform, namespace: 'test', id: context.senderId }
      return {
        binding: {
          source: 'configured', id: 'test-binding', revision: '1', personaId: 'persona-1', connectionId: 'qq-1',
          agentId: context.scope.agentId, target: { account: { ...user, id: 'bot-1' }, kind: 'group', id: context.scope.scopeId },
        },
        actor: { kind: 'user', user },
        signal: context.signal ?? new AbortController().signal,
        isCurrent: context.isCurrent,
        ensureCurrent: context.ensureCurrent,
      }
    },
  })
}

const groupPolicy = {
  groupId: publicScope.scopeId, enabled: true, participationMode: 'lightweight_natural', cooldownMs: 3_600_000,
  enabledExtensions: ['qq-group-admin', 'qq-dice', 'qq-social-qzone'],
  disabledExtensions: ['qq-dice', 'qq-social-qzone'],
} satisfies QqGroupExtensionPolicy
const customQqKernel: QqKernelSettings = {
  ...DEFAULT_QQ_KERNEL_SETTINGS,
  retireLegacyPersonaLoop: true,
  defaultGroupParticipation: 'lightweight_natural',
  groupCooldownMs: 0,
  wakeAliases: ['助手', 'Jarvis'],
  defaultGroupExtensions: ['qq-media-relay', 'qq-games', 'qq-group-admin', 'qq-torrent-magnet'],
  groupPolicies: [groupPolicy, { groupId: '10002', enabled: false, participationMode: 'addressed_only' }],
}
const customSettings: JarvisSettingsData = { ...DEFAULT_JARVIS_SETTINGS, qqKernel: customQqKernel }

test('legacy QQ tool names map to the six verticals and core tools stay unclassified', () => {
  for (const [id, names] of Object.entries(namesByVertical)) {
    for (const name of names) assert.equal(categorizeLegacyQqTool(name), id, name)
  }
  for (const name of [...coreToolNames, '']) assert.equal(categorizeLegacyQqTool(name), null, name)
})

test('the QQ bridge mounts each populated pack and passes kernel context to the legacy adapter', async () => {
  const registry = registryFixture()
  assert.deepEqual(registry.listManifests().map(manifest => manifest.id), Object.keys(namesByVertical).sort())
  for (const manifest of QQ_VERTICAL_MANIFESTS) {
    const extension = registry.get(manifest.id)
    if (manifest.id === 'qq-group-governance') {
      assert.equal(extension, null)
      continue
    }
    assert.deepEqual(extension?.manifest, manifest)
    assert.deepEqual(extension?.tools.map(tool => tool.name), [...namesByVertical[manifest.id]].sort())
  }

  const tool = registry.resolveTools(qqGroup).tools.find(tool => tool.name === 'rollDiceTool')
  assert.ok(tool)
  const context: KernelToolContext = {
    turnId: 'test-turn', platform: 'qq', scope: publicScope, senderId: 'member-1', senderName: 'Member',
    trustDomain: 'public', taskFirst: true, isCurrent: () => true, async ensureCurrent() {},
  }
  const input = { sides: 6 }
  assert.deepEqual(await tool.execute(input, context), {
    status: 'succeeded', content: JSON.stringify({ input, groupId: publicScope.scopeId, userId: context.senderId }),
  })
})

test('QQ packs enforce platform and trust domains with confirmation for opt-in admin and social tools', () => {
  const registry = registryFixture()
  const group = registry.resolveTools(qqGroup)
  assert.deepEqual(group.activeExtensionIds, ['qq-dice', 'qq-games', 'qq-media-relay'])
  assert.deepEqual(group.skippedExtensions, [
    { id: 'qq-group-admin', reason: 'opt_in_required' },
    { id: 'qq-social-qzone', reason: 'opt_in_required' },
    { id: 'qq-torrent-magnet', reason: 'opt_in_required' },
  ])
  const policy = { enabledExtensions: Object.keys(namesByVertical) }
  assert.deepEqual(registry.resolveTools({ ...qqGroup, policy }).activeExtensionIds, Object.keys(namesByVertical).sort())
  assert.deepEqual(registry.resolveTools({ platform: 'qq', scope: ownerScope, policy }).activeExtensionIds, [
    'qq-dice', 'qq-media-relay', 'qq-social-qzone', 'qq-torrent-magnet',
  ])
  assert.deepEqual(registry.resolveTools({ ...qqGroup, platform: 'web', policy }).tools, [])

  for (const id of ['qq-group-admin', 'qq-social-qzone']) {
    const extension = registry.get(id)
    assert.ok(extension)
    assert.equal(extension.manifest.enabledByDefault, false)
    assert.equal(extension.manifest.defaultRiskTier, 'L2_CONFIRM_REQUIRED')
    assert.ok(extension.tools.every(tool => tool.riskTier === 'L2_CONFIRM_REQUIRED'))
  }
})

test('QQ scope policies select group overrides and give explicit disables priority', () => {
  const registry = registryFixture()
  const policy = resolveQqExtensionScopePolicy(customQqKernel, publicScope)
  assert.deepEqual(policy, { enabledExtensions: groupPolicy.enabledExtensions, disabledExtensions: groupPolicy.disabledExtensions })
  const group = registry.resolveTools({ ...qqGroup, policy })
  assert.ok(group.activeExtensionIds.includes('qq-group-admin'))
  assert.deepEqual(group.skippedExtensions, [
    { id: 'qq-dice', reason: 'disabled_by_policy' },
    { id: 'qq-social-qzone', reason: 'disabled_by_policy' },
    { id: 'qq-torrent-magnet', reason: 'opt_in_required' },
  ])

  const fallback = { enabledExtensions: customQqKernel.defaultGroupExtensions, disabledExtensions: [] }
  for (const scopeId of ['10002', 'unconfigured']) {
    assert.deepEqual(resolveQqExtensionScopePolicy(customQqKernel, { ...publicScope, scopeId }), fallback)
  }
  const owner = resolveQqExtensionScopePolicy(customQqKernel, { ...ownerScope, scopeId: publicScope.scopeId })
  assert.deepEqual(owner, {
    enabledExtensions: ['qq-media-relay', 'qq-torrent-magnet'],
    disabledExtensions: ['qq-games', 'qq-group-admin', 'qq-group-governance'],
  })
})

async function settingsPath(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qq-kernel-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'jarvis-settings.json')
}

test('Phase 5 settings without qqKernel load with defaults and can still be saved', async t => {
  const filePath = await settingsPath(t)
  const { qqKernel: _qqKernel, ...phase5Settings } = DEFAULT_JARVIS_SETTINGS
  const previous = { schema: 1, version: 5, updatedAt: timestamp - 1, ...phase5Settings }
  await writeFile(filePath, JSON.stringify(previous), 'utf8')

  const qqKernel = {
    enabled: true, ownerPrivateEnabled: true, groupChatEnabled: true, retireLegacyPersonaLoop: true,
    defaultGroupParticipation: 'lightweight_natural', groupCooldownMs: 45_000, wakeAliases: ['希洛', 'shiloh'],
    defaultGroupExtensions: ['qq-media-relay', 'qq-dice'], groupPolicies: [],
  }
  const store = createFileJarvisSettingsStore({ filePath, now })
  assert.deepEqual(await store.load(), { ...previous, qqKernel })
  const snapshot = { ...previous, version: 6, updatedAt: timestamp, qqKernel }
  assert.deepEqual(await store.save(phase5Settings, { expectedVersion: 5 }), { ok: true, snapshot })
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), snapshot)
})

test('custom QQ kernel settings and per-group policies survive save and reload', async t => {
  const filePath = await settingsPath(t)
  const store = createFileJarvisSettingsStore({ filePath, now })
  const snapshot = { schema: 1, version: 1, updatedAt: timestamp, ...customSettings }
  assert.deepEqual(await store.save(customSettings, { expectedVersion: 0 }), { ok: true, snapshot })
  assert.deepEqual(await createFileJarvisSettingsStore({ filePath }).load(), snapshot)
})

test('QQ kernel settings reject malformed fields and group policies', async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  const qq = customQqKernel
  const invalidPolicies: [label: string, policy: unknown][] = [
    ['blank group ID', { ...groupPolicy, groupId: ' ' }],
    ['numeric group ID', { ...groupPolicy, groupId: 10001 }],
    ['non-boolean group flag', { ...groupPolicy, enabled: 'true' }],
    ['invalid group participation mode', { ...groupPolicy, participationMode: 'always' }],
    ['excessive group cooldown', { ...groupPolicy, cooldownMs: 3_600_001 }],
    ['invalid enabled extension ID', { ...groupPolicy, enabledExtensions: ['qq/admin'] }],
    ['too many disabled extensions', { ...groupPolicy, disabledExtensions: Array(33).fill('qq-dice') }],
    ['unknown group field', { ...groupPolicy, extraValue: true }],
  ]
  const invalid: [label: string, qqKernel: unknown][] = [
    ['null configuration', null],
    ['incomplete configuration', { enabled: true }],
    ['unknown QQ field', { ...qq, extraValue: true }],
    ['non-boolean enabled flag', { ...qq, enabled: 1 }],
    ['non-boolean owner private flag', { ...qq, ownerPrivateEnabled: 'yes' }],
    ['non-boolean group chat flag', { ...qq, groupChatEnabled: null }],
    ['non-boolean persona retirement flag', { ...qq, retireLegacyPersonaLoop: {} }],
    ['invalid default group participation mode', { ...qq, defaultGroupParticipation: 'always' }],
    ['negative default cooldown', { ...qq, groupCooldownMs: -1 }],
    ['fractional default cooldown', { ...qq, groupCooldownMs: 0.5 }],
    ['excessive default cooldown', { ...qq, groupCooldownMs: 3_600_001 }],
    ['too many aliases', { ...qq, wakeAliases: Array(17).fill('shiloh') }],
    ['long alias', { ...qq, wakeAliases: ['x'.repeat(65)] }],
    ['blank alias', { ...qq, wakeAliases: [' '] }],
    ['non-string alias', { ...qq, wakeAliases: [42] }],
    ['too many default extensions', { ...qq, defaultGroupExtensions: Array(33).fill('qq-dice') }],
    ['invalid default extension ID', { ...qq, defaultGroupExtensions: ['QQ-Dice'] }],
    ['duplicate group IDs', { ...qq, groupPolicies: [groupPolicy, { ...groupPolicy, enabled: false }] }],
    ['too many group policies', { ...qq, groupPolicies: Array.from({ length: 201 }, (_, i) => ({ ...groupPolicy, groupId: String(i + 1) })) }],
  ]
  for (const [label, policy] of invalidPolicies) invalid.push([label, { ...qq, groupPolicies: [policy] }])
  for (const [label, qqKernel] of invalid) {
    const input = { ...DEFAULT_JARVIS_SETTINGS, qqKernel }
    assert.throws(() => validateJarvisSettingsData(input), TypeError, label)
    await assert.rejects(store.save(input as JarvisSettingsData, { expectedVersion: 0 }), TypeError, label)
  }
  assert.equal((await store.load()).version, 0)
})

async function startConsole(t: TestContext, services: readonly AgentConsoleService[]) {
  const token = 'fixture-qq-kernel-settings-token'
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: null, tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === token ? { id: 'owner', username: 'Owner', via: 'token' } : undefined },
    async run() { return {} },
    async authorize(_principal, operation) {
      return services.some(service => service.operation === operation) ? 'allowed' : 'denied'
    },
    isCurrent: () => true,
  }
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth, services,
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: new AbortController().signal, isCurrent: () => true },
    allowsResponse: () => true,
  })
  t.after(() => app.close())
  const { port } = await app.listen()
  return (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/api/jarvis/${path}`, {
    headers: { 'x-console-token': token, 'content-type': 'application/json' },
    method: body === undefined ? 'GET' : 'PUT',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000),
  })
}

test('Console saves valid QQ settings, rejects malformed writes and lists extension manifests over HTTP', async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  const extensionRegistry = registryFixture()
  const request = await startConsole(t, createStandaloneJarvisSettingsServices({ store, extensionRegistry }))

  const invalid = await request('settings', {
    expectedVersion: 0, settings: { ...customSettings, qqKernel: { ...customQqKernel, groupCooldownMs: -1 } },
  })
  assert.equal(invalid.status, 400)
  assert.deepEqual(await invalid.json(), { error: 'invalid_request' })
  assert.equal((await store.load()).version, 0)

  const write = await request('settings', { expectedVersion: 0, settings: customSettings })
  assert.equal(write.status, 200)
  const snapshot = { schema: 1, version: 1, updatedAt: timestamp, ...customSettings }
  assert.deepEqual(await write.json(), { ok: true, settings: snapshot })
  assert.deepEqual(await store.load(), snapshot)

  const extensions = await request('extensions')
  assert.equal(extensions.status, 200)
  assert.deepEqual(await extensions.json(), { available: true, extensions: extensionRegistry.listManifests() })
})

test('Console returns an unavailable extension list when there is no registry', async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  const request = await startConsole(t, createStandaloneJarvisSettingsServices({ store }))
  const response = await request('extensions')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { available: false, extensions: [] })
})
