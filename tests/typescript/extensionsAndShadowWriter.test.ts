import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KernelToolContext, KernelToolDefinition } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { CapabilityExtensionManifest } from '../../packages/plugin-sdk/contracts/capabilityExtension.js'
import type { PersonMemoryDraft, PersonMemoryScene } from '../../packages/core/contracts/personMemory.js'
import type { ActionRiskTier, TrustDomain, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  adaptLegacyAgentToolsToExtension,
  createCapabilityExtensionRegistry,
} from '../../packages/plugin-sdk/modules/extensions/infrastructure/capabilityExtensionRegistry.js'
import {
  mountQqVerticalExtensions,
  QQ_VERTICAL_MANIFESTS,
} from '../../plugins/qq-verticals/modules/extensions/infrastructure/qqVerticalCatalog.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { createUnifiedStorageShadowWriter } from '../../packages/core/storage-sqlite/storage/infrastructure/unifiedStorageShadowWriter.js'

const agentId = 'agent-1'
const ownerId = 'owner-1'
const groupA = { kind: 'group', id: 'group-a' } as const
const groupB = { kind: 'group', id: 'group-b' } as const
const ownerDm = { kind: 'private', id: 'owner-conversation', peerId: ownerId } as const
const publicScope = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: groupA.id } as const
const ownerScope = { agentId, trustDomain: 'owner', scopeKind: 'private', scopeId: ownerDm.id } as const
const qqPublic = { platform: 'qq', scope: publicScope }

function manifest(id: string): CapabilityExtensionManifest {
  return { id, name: id, version: '1.0.0', description: 'Test extension', category: 'system', defaultRiskTier: 'L0_READ' }
}

function kernelTool(name: string, riskTier: ActionRiskTier = 'L0_READ'): KernelToolDefinition {
  return {
    name, description: 'Test tool', parameters: { type: 'object' }, riskTier,
    async execute() { return { status: 'succeeded', content: 'done' } },
  }
}

test('registry resolves tools in extension and tool name order and releases names on unmount', () => {
  const registry = createCapabilityExtensionRegistry([
    { manifest: manifest('second-pack'), tools: [kernelTool('a_tool')] },
    { manifest: manifest('first-pack'), tools: [kernelTool('z_tool'), kernelTool('b_tool')] },
  ])
  assert.deepEqual(registry.listManifests().map(item => item.id), ['first-pack', 'second-pack'])
  assert.deepEqual(registry.resolveTools(qqPublic).tools.map(tool => tool.name), ['b_tool', 'z_tool', 'a_tool'])
  assert.throws(() => registry.mount({ manifest: manifest('second-pack'), tools: [] }), /Duplicate extension id/)

  const retryPack = manifest('retry-pack')
  const tool = kernelTool('unused_tool')
  assert.throws(() => registry.mount({ manifest: retryPack, tools: [tool, tool] }), /Duplicate extension tool name/)
  assert.throws(() => registry.mount({ manifest: retryPack, tools: [tool, kernelTool('z_tool')] }), /Duplicate extension tool name/)
  assert.equal(registry.get(retryPack.id), null)
  assert.equal(registry.unmount('first-pack'), true)
  assert.equal(registry.unmount('first-pack'), false)
  registry.mount({ manifest: retryPack, tools: [tool, kernelTool('z_tool')] })
  assert.deepEqual(registry.get(retryPack.id)?.tools.map(item => item.name), ['unused_tool', 'z_tool'])
})

test('registry rejects invalid manifests and tool names before reserving a pack', () => {
  const registry = createCapabilityExtensionRegistry()
  const invalidFields = {
    id: 'Invalid Id', name: ' ', version: '', description: '\n', category: 'unknown', defaultRiskTier: 'L3',
    allowedPlatforms: 'not-qq', allowedTrustDomains: ['unknown'], enabledByDefault: 'false',
  }
  for (const [field, value] of Object.entries(invalidFields)) {
    const invalid = { ...manifest('valid-pack'), [field]: value }
    assert.throws(() => registry.mount({ manifest: invalid, tools: [] }), new RegExp(field))
  }
  for (const name of ['', 'invalid tool', 'a'.repeat(65)]) {
    assert.throws(() => registry.mount({ manifest: manifest('valid-pack'), tools: [kernelTool(name)] }), /Invalid extension tool name/)
  }
  assert.deepEqual(registry.listManifests(), [])
})

test('scope limits and explicit disables take precedence over opt-ins', () => {
  const allowedPlatforms = ['qq']
  const allowedTrustDomains: TrustDomain[] = ['owner']
  const deviceManifest = { ...manifest('owner-device'), allowedPlatforms, allowedTrustDomains, enabledByDefault: false }
  const deviceTool = { ...kernelTool('device_action') }
  const registry = createCapabilityExtensionRegistry([
    { manifest: manifest('public-tools'), tools: [kernelTool('visible_tool'), kernelTool('hidden_tool')] },
    { manifest: deviceManifest, tools: [deviceTool] },
  ])

  // Mutating caller-owned definitions must leave the registered names and scope limits intact.
  deviceTool.name = 'visible_tool'
  allowedPlatforms.push('web')
  allowedTrustDomains.push('public')

  const ownerTurn = { platform: 'qq', scope: ownerScope }
  assert.deepEqual(registry.resolveTools(ownerTurn).skippedExtensions, [{ id: 'owner-device', reason: 'opt_in_required' }])
  const policy = { enabledExtensions: ['owner-device'], disabledTools: ['hidden_tool'] }
  assert.deepEqual(registry.resolveTools({ ...ownerTurn, policy }).tools.map(tool => tool.name), ['device_action', 'visible_tool'])
  assert.deepEqual(registry.resolveTools({ ...qqPublic, policy }).skippedExtensions, [{ id: 'owner-device', reason: 'trust_domain_not_allowed' }])
  assert.deepEqual(registry.resolveTools({ ...ownerTurn, platform: 'web', policy }).skippedExtensions, [{ id: 'owner-device', reason: 'platform_not_allowed' }])

  const result = registry.resolveTools({ ...qqPublic, policy: { ...policy, disabledExtensions: ['owner-device'] } })
  assert.deepEqual(result.skippedExtensions, [{ id: 'owner-device', reason: 'disabled_by_policy' }])
  assert.deepEqual(result.tools.map(tool => tool.name), ['visible_tool'])
})

test('QQ catalog scopes all seven packs by platform, trust domain and opt-in', () => {
  const registry = createCapabilityExtensionRegistry()
  const bindings = Object.fromEntries(QQ_VERTICAL_MANIFESTS.map(item => [item.id, [kernelTool(item.id, item.defaultRiskTier)]]))
  const ids = mountQqVerticalExtensions(registry, bindings)
  assert.deepEqual(ids, ['qq-dice', 'qq-games', 'qq-media-relay', 'qq-torrent-magnet', 'qq-group-admin', 'qq-group-governance', 'qq-social-qzone'])
  assert.equal(registry.get('qq-group-governance')?.manifest.defaultRiskTier, 'L1_SAFE_WRITE')

  const allEnabled = { enabledExtensions: ids }
  for (const platform of ['web', 'device', 'dingtalk']) {
    const result = registry.resolveTools({ platform, scope: ownerScope, policy: allEnabled })
    assert.deepEqual(result.tools, [])
    assert.deepEqual(result.activeExtensionIds, [])
    assert.deepEqual(result.skippedExtensions, [...ids].sort().map(id => ({ id, reason: 'platform_not_allowed' })))
  }

  const groupResult = registry.resolveTools(qqPublic)
  assert.deepEqual(groupResult.activeExtensionIds, ['qq-dice', 'qq-games', 'qq-media-relay'])
  assert.deepEqual(groupResult.tools.map(tool => tool.name), groupResult.activeExtensionIds)
  assert.deepEqual(groupResult.skippedExtensions.map(item => item.id), ['qq-group-admin', 'qq-group-governance', 'qq-social-qzone', 'qq-torrent-magnet'])
  assert.ok(groupResult.skippedExtensions.every(item => item.reason === 'opt_in_required'))

  const optedIn = registry.resolveTools({ ...qqPublic, policy: { enabledExtensions: ['qq-group-admin', 'qq-group-governance', 'qq-social-qzone'] } })
  assert.ok(optedIn.activeExtensionIds.includes('qq-group-governance'))
  assert.deepEqual(optedIn.tools.filter(tool => tool.riskTier === 'L2_CONFIRM_REQUIRED').map(tool => tool.name), [
    'qq-group-admin', 'qq-social-qzone',
  ])
  assert.deepEqual(optedIn.skippedExtensions, [{ id: 'qq-torrent-magnet', reason: 'opt_in_required' }])
  assert.deepEqual(registry.resolveTools({ platform: 'qq', scope: ownerScope, policy: allEnabled }).activeExtensionIds, [
    'qq-dice', 'qq-media-relay', 'qq-social-qzone', 'qq-torrent-magnet',
  ])
})

test('a rejected QQ catalog mount rolls back the packs it just mounted', () => {
  const registry = createCapabilityExtensionRegistry([{ manifest: manifest('other-pack'), tools: [kernelTool('taken')] }])
  const dice = [kernelTool('roll')]
  assert.throws(() => mountQqVerticalExtensions(registry, { 'qq-dice': dice, 'qq-games': [kernelTool('taken')] }), /Duplicate/)
  assert.deepEqual(registry.listManifests().map(item => item.id), ['other-pack'])
  assert.deepEqual(mountQqVerticalExtensions(registry, { 'qq-dice': dice }), ['qq-dice'])
})

test('legacy adapter forwards arguments, scoped context and the execution result', async () => {
  const input = { sides: 6 }
  const outcome = { status: 'unknown', content: 'Roll delivery was unconfirmed' } as const
  const signal = new AbortController().signal
  const actor = { platform: 'qq', namespace: 'test', id: 'member-1' }
  const context: AgentToolContext = {
    binding: {
      source: 'configured', id: 'binding-1', revision: '1', personaId: 'persona-1', connectionId: 'connection-1', agentId,
      target: { account: { ...actor, id: 'account-1' }, kind: 'group', id: groupA.id },
    },
    actor: { kind: 'user', user: actor },
    signal,
    isCurrent: () => true,
  }
  const kernelContext: KernelToolContext = {
    turnId: 'turn-1', platform: 'qq', scope: publicScope, senderId: actor.id, senderName: 'Member',
    trustDomain: 'public', taskFirst: true, signal, isCurrent: context.isCurrent, async ensureCurrent() {},
  }
  const legacyTool: AgentTool = {
    name: 'legacy_roll', description: 'Roll a die', timeoutMs: 1500,
    parameters: { type: 'object', properties: {}, required: [] },
    inputSchema: { type: 'object', properties: { sides: { type: 'integer' } } },
    async execute(args, legacyContext) {
      assert.equal(this, legacyTool)
      assert.equal(args, input)
      assert.equal(legacyContext, context)
      return outcome
    },
  }
  const extension = adaptLegacyAgentToolsToExtension({
    manifest: { ...manifest('legacy-dice'), defaultRiskTier: 'L1_SAFE_WRITE' },
    tools: [legacyTool, { ...legacyTool, name: 'legacy_help' }],
    buildLegacyContext(received) {
      assert.equal(received, kernelContext)
      return context
    },
    riskTierOverrides: { legacy_roll: 'L2_CONFIRM_REQUIRED' },
  })
  const [help, roll] = createCapabilityExtensionRegistry([extension]).resolveTools(qqPublic).tools
  assert.ok(help && roll)
  assert.equal(help.riskTier, 'L1_SAFE_WRITE')
  assert.equal(roll.riskTier, 'L2_CONFIRM_REQUIRED')
  assert.equal(roll.timeoutMs, legacyTool.timeoutMs)
  assert.equal(roll.parameters, legacyTool.inputSchema)
  assert.equal(await roll.execute(input, kernelContext), outcome)
})

const workingMessage = {
  scene: groupA, senderId: ownerId, senderName: 'Owner', role: 'user', text: 'Keep the original', platformMessageId: 'message-1',
} as const

function personFact(id: string, scene: PersonMemoryScene, at: number): Omit<PersonMemoryDraft, 'identity'> & { id: string } {
  return {
    id, subjectId: ownerId, text: `Fact from ${scene.id}`, category: 'fact', evidenceKind: 'self',
    source: { scene, authorId: ownerId, messageId: `source-${id}`, at, excerpt: 'I said this' },
  }
}

test('SQLite mirror replays messages, recalls, person facts, redactions and commitments with exact parity', async t => {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  let now = 1000
  const writer = createUnifiedStorageShadowWriter({ storage, agentId, ownerUserIds: [ownerId], now: () => now })
  const mirrored = { mirrored: true }

  const [message, recall] = await Promise.all([
    writer.mirrorWorkingMessage({ ...workingMessage, id: 'working-original', createdAt: 900, replyToMessageId: 'earlier' }),
    writer.mirrorMessageRecall({ scene: groupA, platformMessageId: 'message-1' }),
  ])
  assert.deepEqual(message, mirrored)
  assert.deepEqual(recall, mirrored)
  assert.deepEqual(await writer.mirrorWorkingMessage({ ...workingMessage, id: 'working-replay', text: 'Duplicate' }), mirrored)
  assert.deepEqual(await storage.working.listRecentMessages(publicScope), [])
  const [original] = await storage.working.listRecentMessages(publicScope, { includeRecalled: true })
  assert.equal(original?.id, 'working-original')
  assert.equal(original.text, workingMessage.text)
  assert.equal(original.replyToMessageId, 'earlier')
  assert.equal(original.createdAt, 900)
  assert.equal(original.recalledAt, 1000)
  assert.deepEqual(await writer.mirrorWorkingMessage({ ...workingMessage, scene: ownerDm }), mirrored)
  const [privateMessage] = await storage.working.listRecentMessages(ownerScope)
  assert.equal(privateMessage?.platformMessageId, 'message-1')
  assert.equal(privateMessage.createdAt, 1000)
  assert.equal(privateMessage.recalledAt, null)

  assert.deepEqual(await writer.mirrorPersonFact(personFact('fact-owner', ownerDm, 990)), mirrored)
  assert.deepEqual(await writer.mirrorPersonFact(personFact('fact-a', groupA, 990)), mirrored)
  assert.deepEqual(await writer.mirrorPersonFact(personFact('fact-b', groupB, 990)), mirrored)
  assert.equal((await storage.longTerm.getEntry('fact-owner'))?.scope.trustDomain, 'owner')
  assert.equal((await storage.longTerm.getEntry('fact-a'))?.scope.trustDomain, 'public')
  const visible = await storage.longTerm.listEntries({ viewerScope: publicScope, includePortableCrossScope: true })
  assert.deepEqual(visible.map(item => item.id), ['fact-a'])

  assert.deepEqual(await writer.mirrorUserRedaction({ subjectId: ownerId, scene: groupA, disable: true, forget: true }), mirrored)
  assert.equal((await storage.longTerm.getEntry('fact-a'))?.status, 'redacted')
  assert.equal((await storage.longTerm.getEntry('fact-a'))?.content, '')
  now = 1200
  assert.deepEqual(await writer.mirrorPersonFact(personFact('later-a', groupA, 1100)), { mirrored: false, skippedReason: 'redacted' })
  assert.deepEqual(await writer.mirrorPersonFact(personFact('later-b', groupB, 1100)), mirrored)
  assert.equal((await storage.longTerm.getEntry('later-b'))?.createdAt, 1200)

  const reminder = {
    id: 'reminder-1', idempotencyKey: 'remind-once', target: groupA, createdBy: ownerId, content: 'Water the plants', scheduleAt: 2000,
  }
  assert.deepEqual(await writer.mirrorReminder(reminder), mirrored)
  assert.deepEqual(await writer.mirrorReminder({ ...reminder, id: 'reminder-replay' }), mirrored)
  assert.deepEqual(await writer.mirrorDelegatedNote({ id: 'note-1', target: ownerDm, createdBy: ownerId, content: 'Plan dinner' }), mirrored)
  assert.equal((await storage.commitments.get('reminder-1'))?.scheduleAt, 2000)
  assert.equal(await storage.commitments.get('reminder-replay'), null)
  const note = await storage.commitments.get('note-1')
  assert.equal(note?.kind, 'delegated_note')
  assert.deepEqual(note.target, ownerScope)
  assert.equal(note.createdAt, 1200)
  assert.equal(note.scheduleAt, Number.MAX_SAFE_INTEGER)

  const parity = await writer.verifyParity({ workingMessages: 2, longTermActiveEntries: 3, pendingCommitments: 2 })
  assert.deepEqual(parity, {
    deltas: { workingMessages: 0, longTermActiveEntries: 0, pendingCommitments: 0 },
    circuitOpen: false, healthy: true, counters: { mirrored: 12, skipped: 1, errors: 0 },
  })
  const drift = await writer.verifyParity({ workingMessages: 3, longTermActiveEntries: 2 })
  assert.deepEqual(drift.deltas, { workingMessages: -1, longTermActiveEntries: 1 })
  assert.equal(drift.healthy, false)
})

test('concurrent shadow events trip the circuit at the failure threshold and reset restores writes', async t => {
  const sqlite = createSqliteUnifiedStorage()
  t.after(() => sqlite.close())
  const failure = new Error('Shadow storage temporarily unavailable')
  let failWrites = true
  let failHealth = false
  let appendCalls = 0
  const storage: UnifiedStoragePort = {
    ...sqlite,
    working: {
      ...sqlite.working,
      async appendMessage(input) {
        appendCalls++
        if (failWrites) throw failure
        return sqlite.working.appendMessage(input)
      },
    },
    async health() {
      if (failHealth) throw failure
      return sqlite.health()
    },
  }
  const errors: { op: string; error: unknown }[] = []
  const writer = createUnifiedStorageShadowWriter({
    storage, agentId, maxConsecutiveErrors: 2,
    onError(op, error) {
      errors.push({ op, error })
      if (errors.length === 1) throw new Error('Synchronous observer failure')
      return Promise.reject(new Error('Asynchronous observer failure'))
    },
  })
  const storageError = { mirrored: false, skippedReason: 'storage_error' }
  const circuitOpen = { mirrored: false, skippedReason: 'circuit_open' }

  assert.deepEqual(await writer.mirrorWorkingMessage(workingMessage), storageError)
  assert.equal(writer.getStats().consecutiveErrors, 1)
  failWrites = false
  assert.deepEqual(await writer.mirrorWorkingMessage(workingMessage), { mirrored: true })
  assert.equal(writer.getStats().consecutiveErrors, 0)

  failWrites = true
  assert.deepEqual(await Promise.all([
    writer.mirrorWorkingMessage(workingMessage),
    writer.mirrorWorkingMessage(workingMessage),
    writer.mirrorWorkingMessage(workingMessage),
  ]), [storageError, storageError, circuitOpen])
  assert.deepEqual(await writer.mirrorMessageRecall({ scene: groupA, platformMessageId: 'message-1' }), circuitOpen)
  assert.equal(appendCalls, 4)
  assert.deepEqual(errors, Array.from({ length: 3 }, () => ({ op: 'mirrorWorkingMessage', error: failure })))
  assert.deepEqual(writer.getStats(), { circuitOpen: true, consecutiveErrors: 2, counters: { mirrored: 1, skipped: 2, errors: 3 } })
  const openParity = await writer.verifyParity({ workingMessages: 1 })
  assert.deepEqual(openParity.deltas, { workingMessages: 0 })
  assert.equal(openParity.healthy, false)
  assert.equal(openParity.circuitOpen, true)

  writer.resetCircuit()
  failWrites = false
  assert.deepEqual(await writer.mirrorWorkingMessage({ ...workingMessage, platformMessageId: 'message-2' }), { mirrored: true })
  const recovered = await writer.verifyParity({ workingMessages: 2 })
  assert.equal(recovered.healthy, true)
  assert.equal(recovered.circuitOpen, false)
  assert.deepEqual(recovered.counters, { mirrored: 2, skipped: 2, errors: 3 })

  failHealth = true
  const unavailable = await writer.verifyParity({ workingMessages: 2 })
  assert.deepEqual(unavailable.deltas, {})
  assert.equal(unavailable.healthy, false)
  assert.deepEqual(errors.at(-1), { op: 'verifyParity', error: failure })
  assert.deepEqual(writer.getStats(), { circuitOpen: false, consecutiveErrors: 0, counters: recovered.counters })
})
