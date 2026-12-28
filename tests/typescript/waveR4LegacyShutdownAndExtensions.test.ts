import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import type { AgentTool } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { adaptLegacyAgentToolsToExtension } from '../../packages/plugin-sdk/modules/extensions/infrastructure/capabilityExtensionRegistry.js'
import {
  createQqExtensionRegistryFromLegacyTools, resolveQqExtensionScopePolicy,
} from '../../apps/server/modules/extensions/infrastructure/qqExtensionBridge.js'
import { mountQqVerticalExtensions, QQ_VERTICAL_MANIFESTS } from '../../plugins/qq-verticals/modules/extensions/infrastructure/qqVerticalCatalog.js'
import { detectAmbientGroupSignal } from '../../plugins/channel-qq/modules/qqChannel/domain/qqGroupFloor.js'
import { DEFAULT_QQ_KERNEL_SETTINGS } from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'

const groupScope = { agentId: 'agent', trustDomain: 'public', scopeKind: 'group', scopeId: '12345' } satisfies UnifiedScopeKey
const mediaManifest = QQ_VERTICAL_MANIFESTS.find(manifest => manifest.id === 'qq-media-relay')!

function legacyTool(name: string, effect?: AgentTool['effect']): AgentTool {
  return {
    name, description: name, parameters: { type: 'object', properties: {}, required: [] },
    ...(effect === undefined ? {} : { effect }),
    async execute() { return { status: 'succeeded', content: '' } },
  }
}

function buildLegacyContext(): never {
  throw new Error('Tool metadata and scope tests do not execute legacy tools')
}

test('legacy adaptation promotes writes and preserves confirmation tiers over lower overrides', () => {
  const tools = [
    legacyTool('bilibiliRelayTool'),
    legacyTool('publishTool'),
    legacyTool('unnamedEffectTool', 'write' as unknown as AgentTool['effect']),
    legacyTool('lookupTool', { optional: ['sendImage'] }),
    legacyTool('readMediaRelayTool', 'read'),
  ]
  const extension = adaptLegacyAgentToolsToExtension({
    manifest: mediaManifest, tools, buildLegacyContext,
    riskTierOverrides: { bilibiliRelayTool: 'L0_READ', publishTool: 'L2_CONFIRM_REQUIRED' },
    readOnlyOverrides: { bilibiliRelayTool: true, publishTool: true },
  })
  assert.deepEqual(extension.tools.map(({ riskTier, readOnly }) => [riskTier, readOnly]), [
    ['L1_SAFE_WRITE', false], ['L2_CONFIRM_REQUIRED', false], ['L1_SAFE_WRITE', false],
    ['L1_SAFE_WRITE', false], ['L0_READ', true],
  ])

  const confirmation = adaptLegacyAgentToolsToExtension({
    manifest: { ...mediaManifest, defaultRiskTier: 'L2_CONFIRM_REQUIRED' },
    tools: [legacyTool('kickTool')], buildLegacyContext,
    riskTierOverrides: { kickTool: 'L0_READ' }, readOnlyOverrides: { kickTool: true },
  })
  assert.equal(confirmation.tools[0]?.riskTier, 'L2_CONFIRM_REQUIRED')
  assert.equal(confirmation.tools[0]?.readOnly, false)
})

test('the QQ media pack separates outbound tools from pure searches', () => {
  const reads = ['imageSearchTool', 'videoSearchTool', 'bilibiliSearchTool', 'pixivSearchTool', 'emojiSearchTool']
  const writes = [
    'bilibiliRelayTool', 'douyinRelayTool', 'imageRelayTool', 'sendImageTool',
    'sendLocalEmojiTool', 'localEmojiTool', 'musicTool', 'videoShareTool',
  ]
  const registry = createQqExtensionRegistryFromLegacyTools({
    tools: [
      ...[...reads, ...writes].map(name => legacyTool(name)),
      legacyTool('searchMusicTool', 'sendMusic'),
      legacyTool('voiceTool', { required: ['sendAudio'] }),
    ],
    buildLegacyContext,
  })
  const media = registry.get('qq-media-relay')
  assert.ok(media)
  const flags = new Map(media.tools.map(({ name, riskTier, readOnly }) => [name, [riskTier, readOnly]]))
  for (const name of reads) assert.deepEqual(flags.get(name), ['L0_READ', true], name)
  for (const name of [...writes, 'searchMusicTool', 'voiceTool']) assert.deepEqual(flags.get(name), ['L1_SAFE_WRITE', false], name)
})

test('QQ group-only packs require group scope even with default enablement or an explicit opt-in', () => {
  const groupOnly = ['qq-games', 'qq-group-admin', 'qq-group-governance']
  const settings = { ...DEFAULT_QQ_KERNEL_SETTINGS, defaultGroupExtensions: groupOnly }
  const registry = createQqExtensionRegistryFromLegacyTools({
    tools: [legacyTool('turtleSoupTool'), legacyTool('kickTool'), legacyTool('imageSearchTool')], buildLegacyContext,
  })
  mountQqVerticalExtensions(registry, { 'qq-group-governance': [] })
  const groupPolicy = resolveQqExtensionScopePolicy(settings, groupScope)
  const group = registry.resolveTools({ platform: 'qq', scope: groupScope, policy: groupPolicy })
  for (const id of groupOnly) assert.ok(group.activeExtensionIds.includes(id), id)

  const privateScope = { ...groupScope, scopeKind: 'private' } as const
  const nonGroupScopes: UnifiedScopeKey[] = [
    privateScope,
    { ...privateScope, trustDomain: 'owner' },
    { ...groupScope, scopeKind: 'owner', trustDomain: 'owner' },
  ]
  for (const scope of nonGroupScopes) {
    const policy = resolveQqExtensionScopePolicy(settings, scope)
    assert.deepEqual(policy.disabledExtensions, groupOnly)
    const result = registry.resolveTools({ platform: 'qq', scope, policy })
    assert.deepEqual(result.activeExtensionIds, ['qq-media-relay'])
  }
  const optIn = registry.resolveTools({ platform: 'qq', scope: privateScope, policy: { enabledExtensions: groupOnly } })
  assert.deepEqual(optIn.activeExtensionIds, ['qq-media-relay'])
})

test('bare media links avoid ambient cues while other URLs and accompanying questions still qualify', () => {
  for (const url of [
    'https://b23.tv/abc123?from=share', 'https://www.bilibili.com/video/BV1xx', 'https://v.douyin.com/abc',
    'https://www.iesdouyin.com/share/video/6666', 'https://www.xiaohongshu.com/explore/abc', 'https://xhslink.com/abc',
    'https://www.youtube.com/watch?v=abc', 'https://youtu.be/abc', 'https://www.pixiv.net/artworks/123',
  ]) assert.equal(detectAmbientGroupSignal({ text: url }), 'none', url)
  for (const text of [
    'https://docs.example.com/guide', 'https://b23.tv.example.com/abc',
    'https://b23.tv/abc123 这个视频里报错怎么解决？', '这个 b23.tv 链接为什么打不开？',
  ]) assert.equal(detectAmbientGroupSignal({ text }), 'help_or_question', text)
})

test('standalone runtime has no dependency on the retired autonomy or simulation modules', async () => {
  const source = await readFile('apps/server/core/agentRuntime.ts', 'utf8')
  assert.doesNotMatch(source, /createSimulationRuntime|createAgentPersonalRuntime|createAgentCognition/u)
})
