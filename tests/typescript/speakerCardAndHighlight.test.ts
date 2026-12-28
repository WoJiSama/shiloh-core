import assert from 'node:assert/strict'
import test from 'node:test'

import type {
  LongTermMemoryEntry,
  MemoryRedactionRule,
  UnifiedScopeKey,
} from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { buildSpeakerCard } from '../../packages/core/kernel/modules/memory/domain/speakerCard.js'
import {
  createGroupHighlightDetector,
  isGroupHypeReaction,
} from '../../plugins/channel-qq/modules/qqChannel/domain/groupHighlightDetector.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'owner', scopeId: 'owner' }
const groupA: UnifiedScopeKey = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'group-a' }
const groupB: UnifiedScopeKey = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'group-b' }

let entryCounter = 0

function makeEntry(overrides: Partial<LongTermMemoryEntry> & { scope?: UnifiedScopeKey } = {}): LongTermMemoryEntry {
  const scope = overrides.scope ?? groupA
  const scopeKey = overrides.scopeKey ?? serializeUnifiedScopeKey(scope)
  const id = overrides.id ?? `mem-${++entryCounter}`
  return {
    id,
    scopeKey,
    scope,
    kind: overrides.kind ?? 'person_fact',
    subjectId: overrides.subjectId === undefined ? 'alice' : overrides.subjectId,
    content: overrides.content ?? '喜欢喝冰美式',
    epistemic: overrides.epistemic ?? 'observed',
    portable: overrides.portable ?? false,
    status: overrides.status ?? 'active',
    confidence: overrides.confidence ?? 0.8,
    importance: overrides.importance ?? 0.7,
    provenance: overrides.provenance ?? {
      sourceScopeKey: scopeKey,
      authorId: 'alice',
      occurredAt: 1_000,
    },
    supersedesId: overrides.supersedesId ?? null,
    tags: overrides.tags ?? [],
    embedding: overrides.embedding ?? null,
    embeddingModel: overrides.embeddingModel ?? null,
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    lastAccessedAt: overrides.lastAccessedAt ?? null,
    expiresAt: overrides.expiresAt ?? null,
    version: overrides.version ?? 1,
  }
}

test('buildSpeakerCard enforces strict cross-domain and cross-scope isolation', () => {
  const entries = [
    makeEntry({ id: 'owner-secret', scope: ownerScope, content: '主人私密备注：住址在上海', portable: true }),
    makeEntry({ id: 'other-group', scope: groupB, content: '群B的便携记忆', portable: true }),
    makeEntry({ id: 'other-agent', scope: { ...groupA, agentId: 'other-bot' }, content: '别的bot的记忆' }),
    makeEntry({ id: 'group-public', scope: groupA, content: '平时爱打羽毛球' }),
  ]

  const publicCard = buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: '阿狸',
    entries,
    now: 2_000,
  })
  assert.ok(publicCard)
  assert.deepEqual(publicCard.memoryIds, ['group-public'])
  assert.equal(publicCard.text, '关于 阿狸：平时爱打羽毛球')
  assert.equal(publicCard.text.includes('私密'), false)
  assert.equal(publicCard.text.includes('群B'), false)

  const ownerCard = buildSpeakerCard({
    viewerScope: ownerScope,
    senderId: 'alice',
    senderName: '阿狸',
    entries,
    now: 2_000,
  })
  assert.ok(ownerCard)
  assert.equal(ownerCard.memoryIds.includes('owner-secret'), true)
  assert.equal(ownerCard.memoryIds.includes('other-agent'), false)
})

test('buildSpeakerCard excludes redacted, tombstoned, expired, non-active, wrong-subject and wrong-kind entries', () => {
  const groupAKey = serializeUnifiedScopeKey(groupA)
  const entries = [
    makeEntry({ id: 'erased-by-tombstone', content: '已擦除旧事实', createdAt: 900, provenance: { sourceScopeKey: groupAKey, occurredAt: 500 } }),
    makeEntry({ id: 'expired', content: '过期事实', expiresAt: 2_000 }),
    makeEntry({ id: 'archived', content: '归档事实', status: 'archived' }),
    makeEntry({ id: 'redacted-status', content: '已脱敏事实', status: 'redacted' }),
    makeEntry({ id: 'other-subject', subjectId: 'bob', content: '别人的事实' }),
    makeEntry({ id: 'wrong-kind', kind: 'episode', content: '一起聊过天气' }),
    makeEntry({ id: 'self-note', kind: 'self_note', content: '我的笔记' }),
    makeEntry({ id: 'blank', content: '  \n\t\u0000  ' }),
    makeEntry({ id: 'kept', kind: 'preference', content: '喜欢猫', createdAt: 1_500, provenance: { sourceScopeKey: groupAKey, occurredAt: 1_500 } }),
  ]

  const redactions: MemoryRedactionRule[] = [
    {
      agentId: 'shiloh',
      subjectId: 'alice',
      scopeKey: groupAKey,
      disabled: false,
      erasedBeforeAt: 1_000,
      updatedAt: 1_200,
    },
  ]

  const card = buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: 'Alice',
    entries,
    redactions,
    now: 2_000,
  })
  assert.ok(card)
  assert.deepEqual(card.memoryIds, ['kept'])
  assert.equal(card.text, '关于 Alice：喜欢猫')

  const disabledCard = buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: 'Alice',
    entries,
    redactions: [{
      agentId: 'shiloh',
      subjectId: 'alice',
      scopeKey: groupAKey,
      disabled: true,
      erasedBeforeAt: 0,
      updatedAt: 1_900,
    }],
    now: 2_000,
  })
  assert.equal(disabledCard, null)
})

test('buildSpeakerCard ranks by epistemic trust, blended score and recency, and deduplicates near-identical content', () => {
  const entries = [
    makeEntry({ id: 'inferred-high', epistemic: 'inferred', importance: 1, confidence: 1, content: '可能喜欢熬夜' }),
    makeEntry({ id: 'reported', epistemic: 'reported', importance: 0.9, confidence: 0.9, content: '自称是前端工程师' }),
    makeEntry({ id: 'observed-old', epistemic: 'observed', importance: 0.6, confidence: 0.6, updatedAt: 1_000, content: '经常分享猫咪照片' }),
    makeEntry({ id: 'observed-new', epistemic: 'observed', importance: 0.6, confidence: 0.6, updatedAt: 2_000, content: '打字习惯用表情' }),
    makeEntry({ id: 'confirmed-dup', epistemic: 'confirmed', importance: 0.3, confidence: 0.3, content: '喜欢喝冰美式！' }),
    makeEntry({ id: 'confirmed-top', epistemic: 'confirmed', importance: 0.9, confidence: 0.9, content: '喜欢喝冰美式' }),
    makeEntry({ id: 'confirmed-near-dup', epistemic: 'confirmed', importance: 0.85, confidence: 0.8, content: '平时喜欢喝冰美式' }),
  ]

  const card = buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: '阿狸\n\t',
    entries,
    now: 3_000,
    maxItems: 4,
  })
  assert.ok(card)
  assert.deepEqual(card.memoryIds, ['confirmed-top', 'observed-new', 'observed-old', 'reported'])
  assert.equal(card.text, '关于 阿狸：喜欢喝冰美式；打字习惯用表情；经常分享猫咪照片；自称是前端工程师')
})

test('buildSpeakerCard enforces maxItems, maxChars and returns null for empty or invalid input', () => {
  assert.equal(buildSpeakerCard({ viewerScope: groupA, senderId: '', senderName: 'A', entries: [], now: 1 }), null)
  assert.equal(buildSpeakerCard({ viewerScope: groupA, senderId: 'alice', senderName: 'A', entries: [], now: 1 }), null)
  assert.equal(buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: 'A',
    entries: [makeEntry()],
    now: 2_000,
    maxItems: 0,
  }), null)

  const longEntries = [
    makeEntry({ id: 'e1', content: '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸' }),
    makeEntry({ id: 'e2', content: '喜欢在周末去爬山和看日落风景' }),
    makeEntry({ id: 'e3', content: '养了一只叫汤圆的橘猫' }),
    makeEntry({ id: 'e4', content: '正在学习弹木吉他' }),
  ]
  const capped = buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: '小张',
    entries: longEntries,
    now: 2_000,
    maxChars: 20,
  })
  assert.ok(capped)
  assert.equal(capped.memoryIds.length, 1)
  assert.ok(capped.text.length <= 20)
  assert.ok(capped.text.endsWith('…'))

  const defaultMax = buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: '小张',
    entries: longEntries,
    now: 2_000,
  })
  assert.ok(defaultMax)
  assert.equal(defaultMax.memoryIds.length, 3)

  assert.equal(buildSpeakerCard({
    viewerScope: groupA,
    senderId: 'alice',
    senderName: '很长的名字超过了限制',
    entries: longEntries,
    now: 2_000,
    maxChars: 8,
  }), null)
})

test('isGroupHypeReaction matches meme/laugh reactions and avoids ordinary words', () => {
  for (const text of ['哈哈哈', '笑死我了', '绷不住了', '蚌埠住了', '草草', '典', '太典了', '神回', '名场面', '截图留念', '牛逼', '卧槽', '离谱', '逆天', '好家伙', '笑抽', '乐死了', 'XSWL', '6666']) {
    assert.equal(isGroupHypeReaction(text), true, `expected reaction: ${text}`)
  }
  for (const text of ['', '   ', '今天天气不错', '查一下字典', '参加毕业典礼', '这是典型问题', '哈哈', 'myxswlcode']) {
    assert.equal(isGroupHypeReaction(text), false, `expected non-reaction: ${text}`)
  }
})

test('groupHighlightDetector ignores single-sender spam and bot reactions', () => {
  const detector = createGroupHighlightDetector()
  const t0 = 1_000_000

  for (let i = 0; i < 5; i++) {
    assert.equal(detector.observeMessage({
      groupKey: 'g1',
      senderId: 'spammer',
      senderName: '复读机',
      text: '哈哈哈笑死',
      occurredAt: t0 + i * 1_000,
    }), null)
  }

  // One more human and a bot still only equals 2 unique humans.
  assert.equal(detector.observeMessage({
    groupKey: 'g1',
    senderId: 'u2',
    senderName: 'Bob',
    text: '绷不住',
    occurredAt: t0 + 6_000,
  }), null)
  assert.equal(detector.observeMessage({
    groupKey: 'g1',
    senderId: 'bot',
    senderName: '希洛',
    text: '哈哈哈我也笑死了',
    occurredAt: t0 + 7_000,
    isBot: true,
  }), null)

  // Third unique human triggers!
  const trigger = detector.observeMessage({
    groupKey: 'g1',
    senderId: 'u3',
    senderName: 'Carol',
    text: '名场面',
    occurredAt: t0 + 8_000,
  })
  assert.ok(trigger)
  assert.equal(trigger.reactorCount, 3)
  assert.deepEqual(trigger.reactorIds, ['spammer', 'u2', 'u3'])
})

test('groupHighlightDetector triggers with preceding context, respects window and cooldown', () => {
  const detector = createGroupHighlightDetector({
    windowMs: 60_000,
    cooldownMs: 15 * 60_000,
    contextBufferSize: 4,
  })
  const t0 = 5_000_000

  // Old reaction outside window should expire.
  assert.equal(detector.observeMessage({
    groupKey: 'g1',
    senderId: 'old',
    senderName: 'Old',
    text: '哈哈哈',
    occurredAt: t0 - 61_000,
  }), null)
  // Preceding setup line.
  assert.equal(detector.observeMessage({
    groupKey: 'g1',
    senderId: 'setup',
    senderName: 'Setup',
    messageId: 'm0',
    text: '刚才我把咖啡倒进键盘里了',
    occurredAt: t0,
  }), null)
  assert.equal(detector.observeMessage({
    groupKey: 'g1',
    senderId: 'u1',
    senderName: 'Alice',
    messageId: 'm1',
    text: '笑死',
    occurredAt: t0 + 5_000,
  }), null)
  assert.equal(detector.observeMessage({
    groupKey: 'g1',
    senderId: 'u2',
    senderName: 'Bob',
    messageId: 'm2',
    text: '草草',
    occurredAt: t0 + 10_000,
  }), null)

  const trigger = detector.observeMessage({
    groupKey: 'g1',
    senderId: 'u3',
    senderName: 'Carol',
    messageId: 'm3',
    text: '截屏',
    occurredAt: t0 + 15_000,
  })
  assert.ok(trigger)
  assert.equal(trigger.groupKey, 'g1')
  assert.equal(trigger.triggeredAt, t0 + 15_000)
  assert.deepEqual(trigger.reactorIds, ['u1', 'u2', 'u3'])
  assert.equal(trigger.reactorCount, 3)
  assert.deepEqual(trigger.recentWindow.map(m => m.messageId), ['m0', 'm1', 'm2', 'm3'])

  // Cooldown prevents immediate re-trigger.
  for (const [id, offset] of [['u4', 20_000], ['u5', 21_000], ['u6', 22_000]] as const) {
    assert.equal(detector.observeMessage({
      groupKey: 'g1',
      senderId: id,
      senderName: id,
      text: '哈哈哈',
      occurredAt: t0 + offset,
    }), null)
  }

  // After cooldown elapses, a fresh burst triggers again.
  const afterCooldown = t0 + 15_000 + 15 * 60_000
  assert.equal(detector.observeMessage({ groupKey: 'g1', senderId: 'u7', senderName: 'u7', text: '牛逼', occurredAt: afterCooldown }), null)
  assert.equal(detector.observeMessage({ groupKey: 'g1', senderId: 'u8', senderName: 'u8', text: '逆天', occurredAt: afterCooldown + 1_000 }), null)
  const second = detector.observeMessage({ groupKey: 'g1', senderId: 'u9', senderName: 'u9', text: '666', occurredAt: afterCooldown + 2_000 })
  assert.ok(second)
  assert.deepEqual(second.reactorIds, ['u7', 'u8', 'u9'])
})

test('groupHighlightDetector enforces LRU group eviction at maxGroups', () => {
  const detector = createGroupHighlightDetector({ maxGroups: 2, minUniqueReactors: 2, minReactionMessages: 2 })
  const t0 = 2_000_000

  // Seed g1 and g2 with 1 reaction each.
  detector.observeMessage({ groupKey: 'g1', senderId: 'a', senderName: 'a', text: '笑死', occurredAt: t0 })
  detector.observeMessage({ groupKey: 'g2', senderId: 'a', senderName: 'a', text: '笑死', occurredAt: t0 + 100 })

  // Touch g1 so g2 becomes the least-recently-used group.
  detector.observeMessage({ groupKey: 'g1', senderId: 'x', senderName: 'x', text: '普通消息', occurredAt: t0 + 200 })

  // Adding g3 should evict g2, not g1.
  detector.observeMessage({ groupKey: 'g3', senderId: 'a', senderName: 'a', text: '笑死', occurredAt: t0 + 300 })

  // g2 lost its prior reaction, so 1 new reaction does NOT trigger.
  assert.equal(detector.observeMessage({
    groupKey: 'g2',
    senderId: 'b',
    senderName: 'b',
    text: '哈哈哈',
    occurredAt: t0 + 400,
  }), null)

  // g1 was evicted only after g2 (when g2 was re-inserted above), so test retention directly in a clean sequence:
  const detector2 = createGroupHighlightDetector({ maxGroups: 2, minUniqueReactors: 2, minReactionMessages: 2 })
  detector2.observeMessage({ groupKey: 'g1', senderId: 'a', senderName: 'a', text: '笑死', occurredAt: t0 })
  detector2.observeMessage({ groupKey: 'g2', senderId: 'a', senderName: 'a', text: '笑死', occurredAt: t0 + 100 })
  detector2.observeMessage({ groupKey: 'g1', senderId: 'x', senderName: 'x', text: '普通消息', occurredAt: t0 + 200 })
  detector2.observeMessage({ groupKey: 'g3', senderId: 'a', senderName: 'a', text: '笑死', occurredAt: t0 + 300 })
  const retained = detector2.observeMessage({
    groupKey: 'g1',
    senderId: 'b',
    senderName: 'b',
    text: '哈哈哈',
    occurredAt: t0 + 400,
  })
  assert.ok(retained)
  assert.equal(retained.groupKey, 'g1')
})
