import assert from 'node:assert/strict'
import test from 'node:test'

import type { GenericLifeInterest, LifeInterestKind, PersonaExtension, PersonaExtensionContext, PersonaPromptContribution } from '../../src/contracts/personaExtension.js'
import type { LifeThread } from '../../src/modules/simulation/domain/lifeThread.js'
import { formatGenericLifeInterestsPrompt, mergeLifeInterestUpdate, normalizeGenericLifeInterests } from '../../src/modules/persona/domain/genericLifeInterests.js'
import { assemblePersonaContributions, shouldAllowPersonaExtension } from '../../src/modules/persona/domain/personaArbiter.js'
import {
  createGroupCulturePersonaExtension,
  createLifeInterestsPersonaExtension,
  createMoodPersonaExtension,
  createQzonePersonaExtension,
  createRhythmPersonaExtension,
} from '../../src/modules/persona/infrastructure/builtinPersonaExtensions.js'
import { createPersonaExtensionPipeline } from '../../src/modules/persona/infrastructure/personaExtensionPipeline.js'

const NOW = Date.UTC(2026, 11, 2, 18)
const MINUTE_MS = 60_000
const BUILTIN_IDS = ['mood', 'rhythm', 'life_interests', 'group_culture', 'qzone']
const PUBLIC_GROUP = { agentId: 'agent', scopeId: 'group-1', scopeKind: 'group', trustDomain: 'public' } as const

function context(overrides: Partial<PersonaExtensionContext> = {}): PersonaExtensionContext {
  return {
    platform: 'qq',
    scope: PUBLIC_GROUP,
    trustDomain: 'public',
    mode: 'public_addressed',
    intent: 'casual_chat',
    taskFirst: false,
    senderId: 'member-1',
    senderName: '群友',
    userText: '最近有什么有意思的订阅？',
    now: NOW,
    latestIncomingAt: NOW - 45 * MINUTE_MS,
    ...overrides,
  }
}

function interest(kind: LifeInterestKind, title: string, overrides: Partial<GenericLifeInterest> = {}): GenericLifeInterest {
  return { id: kind, kind, title, sourceId: kind, status: 'active', addedAt: 1, lastSyncAt: 2, notes: [], ...overrides }
}

function builtins(reads: string[]): PersonaExtension[] {
  return [
    createMoodPersonaExtension({
      getMood: ctx => {
        reads.push('mood')
        return { axes: { joy: 9, anger: 1, sorrow: 1, fear: 1 }, updatedAt: ctx.now - 35 * MINUTE_MS }
      },
    }),
    createRhythmPersonaExtension({
      getRhythm: async () => {
        reads.push('rhythm')
        return { sleepFrom: 23, sleepTo: 7 }
      },
    }),
    createLifeInterestsPersonaExtension({
      getInterests: () => {
        reads.push('life_interests')
        return [interest('rss', '园艺周刊', { notes: ['本期有阳台种植笔记'] })]
      },
      getCommonTopicHints: () => ['阳台园艺'],
    }),
    createGroupCulturePersonaExtension({
      getGroupMemes: () => {
        reads.push('group_culture')
        return ['早八战士']
      },
    }),
    createQzonePersonaExtension({
      getSocialSummary: () => {
        reads.push('qzone')
        return '最近分享过一张傍晚的云。'
      },
    }),
  ]
}

function contribution(extensionId: string, priority: number, content: string): PersonaPromptContribution {
  return { extensionId, kind: 'custom', priority, content }
}

function customExtension(
  id: string,
  priority: number,
  collectPrompt: PersonaExtension['collectPrompt'] = () => contribution(id, priority, id),
): PersonaExtension {
  return { id, kind: 'custom', description: id, priority, collectPrompt }
}

test('the task-first rule suppresses all five built-ins before any provider is read', async () => {
  const reads: string[] = []
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: builtins(reads) })
  for (const intent of ['explicit_task', 'device_control', 'owner_command'] as const) {
    const result = await pipeline.compose(context({ intent, taskFirst: true }))
    assert.equal(result.promptBlock, '', intent)
    assert.deepEqual(result.applied, [], intent)
    assert.deepEqual(result.suppressedIds, BUILTIN_IDS, intent)
    assert.deepEqual(result.audit.map(({ extensionId, outcome, reason }) => [extensionId, outcome, reason]),
      BUILTIN_IDS.map(id => [id, 'suppressed_task_first', 'task_first_iron_rule']), intent)
  }
  assert.deepEqual(reads, [])
})

test('all five built-ins contribute in priority order in casual public QQ chat', async () => {
  const reads: string[] = []
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: builtins(reads).reverse() })
  const result = await pipeline.compose(context())
  assert.deepEqual(result.applied.map(item => item.extensionId), BUILTIN_IDS)
  assert.deepEqual(result.audit.map(item => item.outcome), BUILTIN_IDS.map(() => 'applied'))
  assert.deepEqual(result.suppressedIds, [])
  assert.deepEqual(reads, BUILTIN_IDS)
  assert.equal(result.promptBlock, result.applied.map(item => item.content).join('\n\n'))
  assert.match(result.promptBlock, /心情轻快.*余韵/u)
  assert.match(result.promptBlock, /深夜时段/u)
  assert.match(result.promptBlock, /45 分钟前/u)
  assert.match(result.promptBlock, /园艺周刊.*RSS订阅/u)
  assert.match(result.promptBlock, /阳台园艺/u)
  assert.match(result.promptBlock, /早八战士/u)
  assert.match(result.promptBlock, /傍晚的云/u)
})

test('owner Web chat suppresses public group culture and QQ social context', async () => {
  const reads: string[] = []
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: builtins(reads) })
  const result = await pipeline.compose(context({
    platform: 'web',
    mode: 'owner_direct',
    trustDomain: 'owner',
    scope: { agentId: 'agent', scopeId: 'owner-1', scopeKind: 'owner', trustDomain: 'owner' },
  }))
  assert.deepEqual(result.applied.map(item => item.extensionId), ['mood', 'rhythm', 'life_interests'])
  assert.deepEqual(reads, ['mood', 'rhythm', 'life_interests'])
  assert.deepEqual(result.suppressedIds, ['group_culture', 'qzone'])
  assert.deepEqual(result.audit.slice(3), [
    { extensionId: 'group_culture', kind: 'group_culture', outcome: 'suppressed_scope', reason: 'trust_domain_not_allowed:owner' },
    { extensionId: 'qzone', kind: 'social_aura', outcome: 'suppressed_scope', reason: 'platform_not_allowed:web' },
  ])
  assert.doesNotMatch(result.promptBlock, /早八战士|傍晚的云|45 分钟前/u)
})

test('group culture requires a group scope and both social extensions require casual intent', async () => {
  const reads: string[] = []
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: builtins(reads) })
  const channel = await pipeline.compose(context({ scope: { ...PUBLIC_GROUP, scopeKind: 'channel' } }))
  assert.equal(channel.audit.find(item => item.extensionId === 'group_culture')?.outcome, 'empty')
  assert.equal(channel.audit.find(item => item.extensionId === 'qzone')?.outcome, 'applied')
  assert.ok(!reads.includes('group_culture'))

  reads.length = 0
  const question = await pipeline.compose(context({ intent: 'question' }))
  assert.deepEqual(reads, ['mood', 'life_interests'])
  assert.doesNotMatch(question.promptBlock, /深夜时段|早八战士|傍晚的云/u)
})

test('missing, neutral, and fully decayed mood produce no prompt text', async () => {
  const moods = [
    null,
    { axes: { joy: 6, anger: 2, sorrow: 1, fear: 2 }, updatedAt: NOW },
    { axes: { joy: 9, anger: 8, sorrow: 5, fear: 4 }, updatedAt: NOW - 10 * MINUTE_MS },
  ]
  for (const mood of moods) {
    const extension = createMoodPersonaExtension({ getMood: () => mood, halfLifeMs: MINUTE_MS })
    const result = await createPersonaExtensionPipeline({ initialExtensions: [extension] }).compose(context())
    assert.deepEqual(result, {
      promptBlock: '', applied: [], suppressedIds: [], audit: [{ extensionId: 'mood', kind: 'mood', outcome: 'empty' }],
    })
  }
})

test('rhythm uses the supplied timezone and stale threshold in public groups', async () => {
  const extension = createRhythmPersonaExtension({
    getRhythm: () => ({ sleepFrom: 23, sleepTo: 7 }), timezoneOffsetHours: 0, staleThresholdMs: 40 * MINUTE_MS,
  })
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: [extension] })
  const recent = await pipeline.compose(context({ latestIncomingAt: NOW - 39 * MINUTE_MS }))
  assert.equal(recent.promptBlock, '')
  const stale = await pipeline.compose(context())
  assert.match(stale.promptBlock, /45 分钟前/u)
  assert.doesNotMatch(stale.promptBlock, /深夜时段/u)
})

test('normalization accepts eight interest kinds and migrates legacy anime without rewriting game IDs', () => {
  const legacyAnime: LifeThread = {
    id: 'anime', kind: 'anime', title: '星空物语', sourceId: '1234', status: 'active',
    addedAt: 1, lastSyncAt: 2, lastEpisode: 7, notes: ['这一集在山间取景'],
  }
  const legacyGame: LifeThread = { ...legacyAnime, id: 'game', kind: 'game', title: '方块世界', sourceId: '5678' }
  const raw = [
    null,
    legacyAnime,
    legacyGame,
    interest('rss', '园艺周刊', { sourceUrl: 'https://example.org/feed.xml' }),
    interest('rss', '重复订阅'),
    interest('github', '日历项目'),
    interest('steam', '谜题包'),
    interest('book', '海边的书'),
    interest('music', '音'.repeat(80), {
      notes: [' ', '长'.repeat(180), '同一条', '同一条', ...Array.from({ length: 14 }, (_, index) => `笔记 ${index}`)],
    }),
    interest('custom', '陶艺'),
    interest('custom', '多余的一项', { id: 'extra' }),
  ]
  const interests = normalizeGenericLifeInterests(raw)
  assert.deepEqual(interests.map(item => item.kind), ['anime', 'game', 'rss', 'github', 'steam', 'book', 'music', 'custom'])
  assert.equal(interests[0]?.progressLabel, '看到第 7 集')
  assert.equal(interests[0]?.sourceUrl, 'https://www.bilibili.com/bangumi/play/ss1234')
  assert.deepEqual(interests[0]?.notes, legacyAnime.notes)
  assert.equal(interests[1]?.sourceId, legacyGame.sourceId)
  assert.equal(interests[1]?.sourceUrl, undefined)
  assert.equal(interests[1]?.progressLabel, undefined)
  assert.equal(interests[2]?.title, '园艺周刊')
  assert.equal(interests[6]?.title.length, 60)
  assert.equal(interests[6]?.notes.length, 12)
  assert.equal(interests[6]?.notes[0]?.length, 160)
  assert.deepEqual(interests[6]?.notes.slice(1, 3), ['同一条', '笔记 0'])
  assert.equal(normalizeGenericLifeInterests(raw, 2).length, 2)
  assert.equal(normalizeGenericLifeInterests([{ ...legacyAnime, sourceId: 1234 }])[0]?.sourceUrl, interests[0]?.sourceUrl)

  const prompt = formatGenericLifeInterestsPrompt(interests, { maxActive: 8 })
  for (const label of ['番剧', '游戏', 'RSS订阅', 'GitHub项目', 'Steam', '阅读', '音乐', '兴趣']) {
    assert.ok(prompt.includes(`（${label}`), label)
  }
  assert.match(prompt, /绝不编造未见的更新/u)
  assert.match(prompt, /专注于用户当前的任务/u)
  assert.match(prompt, /https:\/\/example\.org\/feed\.xml/u)
  assert.doesNotMatch(prompt, /bangumi\/play\/ss5678/u)
})

test('the interests prompt limits active entries and omits invalid source URLs', () => {
  const active = [
    interest('rss', '有效订阅', { sourceUrl: 'http://example.org/feed' }),
    interest('custom', '手工', { sourceUrl: 'javascript:example' }),
    interest('github', '日历工具', { sourceUrl: 'https:///example.org/repo' }),
  ]
  const inactive = [interest('music', '暂停听', { status: 'paused' }), interest('book', '已弃读', { status: 'dropped' })]
  const prompt = formatGenericLifeInterestsPrompt([...inactive, ...active], { maxActive: 2 })
  assert.match(prompt, /http:\/\/example\.org\/feed/u)
  assert.match(prompt, /手工/u)
  assert.doesNotMatch(prompt, /暂停听|已弃读|日历工具|javascript/u)
  assert.doesNotMatch(formatGenericLifeInterestsPrompt(active), /example\.org\/repo/u)
  assert.equal(formatGenericLifeInterestsPrompt(inactive, { commonTopicHints: ['读书'] }), '')
})

test('merging an update prepends distinct notes, bounds history, and advances sync metadata', () => {
  const oldNotes = ['共同笔记', '旧笔记', ...Array.from({ length: 12 }, (_, index) => `以前的笔记 ${index}`)]
  const initial = interest('book', '海边的书', { progressLabel: '第 1 章', notes: oldNotes })
  const updated = mergeLifeInterestUpdate(initial, {
    newNotes: ['  新笔记  ', '', '共同笔记', '新笔记', '长'.repeat(180)], progressLabel: '  第 2 章 ', now: NOW,
  })
  assert.deepEqual(updated.notes.slice(0, 4), ['新笔记', '共同笔记', '长'.repeat(160), '旧笔记'])
  assert.equal(updated.notes.length, 12)
  assert.equal(updated.lastSyncAt, NOW)
  assert.equal(updated.progressLabel, '第 2 章')
  assert.equal(initial.notes, oldNotes)
  assert.equal(mergeLifeInterestUpdate(updated, { newNotes: [], now: NOW + 1 }).progressLabel, '第 2 章')
})

test('an extension can opt into task-first turns and remains subject to allowlists', () => {
  const extension = { ...customExtension('essential', 10), allowedDuringTaskFirst: true, allowedPlatforms: ['qq'], allowedTrustDomains: ['public'] as const }
  assert.deepEqual(shouldAllowPersonaExtension(extension, context({ taskFirst: true })), { allowed: true })
  assert.deepEqual(shouldAllowPersonaExtension(extension, context({ taskFirst: true, platform: 'web' })), {
    allowed: false, outcome: 'suppressed_scope', reason: 'platform_not_allowed:web',
  })
})

test('assembly breaks priority ties by ID and budgets separators and whole contributions', () => {
  const contributions = [
    contribution('zeta', 10, 'long'),
    contribution('empty', 1, ' \n '),
    contribution('beta', 20, 'C'),
    contribution('alpha', 10, ' AB '),
  ]
  const result = assemblePersonaContributions(contributions, { maxTotalChars: 5 })
  assert.deepEqual(result, {
    promptBlock: 'AB\n\nC', applied: [contribution('alpha', 10, 'AB'), contribution('beta', 20, 'C')], trimmedIds: ['zeta'],
  })
  assert.deepEqual(assemblePersonaContributions([contribution('large', 1, 'x'.repeat(2_401))]).trimmedIds, ['large'])
})

test('the registry validates IDs and returns sorted snapshots', () => {
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: [customExtension('zeta', 20), customExtension('middle', 10)] })
  assert.throws(() => pipeline.register(customExtension('  ', 0)), /non-empty/u)
  assert.throws(() => pipeline.register(customExtension('zeta', 0)), /Duplicate.*zeta/u)
  const snapshot = pipeline.listExtensions()
  pipeline.register(customExtension('alpha', 20))
  assert.deepEqual(snapshot.map(item => item.id), ['middle', 'zeta'])
  assert.deepEqual(pipeline.listExtensions().map(item => item.id), ['middle', 'alpha', 'zeta'])
  assert.equal(pipeline.unregister('middle'), true)
  assert.equal(pipeline.unregister('middle'), false)
  assert.deepEqual(pipeline.listExtensions().map(item => item.id), ['alpha', 'zeta'])
})

test('collection errors and budget trimming leave successful extensions intact', async () => {
  const pipeline = createPersonaExtensionPipeline({
    initialExtensions: [
      customExtension('keep', 10, () => contribution('keep', 10, ' keep ')),
      customExtension('throws', 20, () => { throw new Error('reader failed') }),
      customExtension('blank', 30, () => contribution('blank', 30, '  ')),
      customExtension('trim', 40),
    ],
    maxTotalChars: 6,
  })
  const result = await pipeline.compose(context())
  assert.equal(result.promptBlock, 'keep')
  assert.deepEqual(result.applied, [contribution('keep', 10, 'keep')])
  assert.deepEqual(result.audit, [
    { extensionId: 'keep', kind: 'custom', outcome: 'applied' },
    { extensionId: 'throws', kind: 'custom', outcome: 'failed', reason: 'reader failed' },
    { extensionId: 'blank', kind: 'custom', outcome: 'empty' },
    { extensionId: 'trim', kind: 'custom', outcome: 'budget_trimmed' },
  ])
})

test('collectors run concurrently and a timeout isolates an unsettled collector', async () => {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  const pipeline = createPersonaExtensionPipeline({
    initialExtensions: [
      customExtension('waits', 10, async () => {
        await ready
        return contribution('waits', 10, 'first')
      }),
      customExtension('releases', 20, () => {
        release()
        return contribution('releases', 20, 'second')
      }),
      customExtension('hangs', 30, () => new Promise<never>(() => {})),
    ],
    extensionTimeoutMs: 15,
  })
  const result = await pipeline.compose(context())
  assert.equal(result.promptBlock, 'first\n\nsecond')
  assert.equal(result.audit[2]?.outcome, 'failed')
  assert.match(result.audit[2]?.reason ?? '', /timed out/u)
})
