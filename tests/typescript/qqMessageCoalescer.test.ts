import assert from 'node:assert/strict'
import test from 'node:test'

import type { KernelMessageAttachment } from '../../src/contracts/agentKernel.js'
import { MAX_QQ_TURN_IMAGES, type QqIncomingTurnInput } from '../../src/contracts/qqKernelChannel.js'
import {
  createQqMicroInteractionPolicy,
  isShortWakeSetupMessage,
} from '../../src/modules/qqChannel/domain/qqMicroInteractionPolicy.js'
import {
  createQqMessageCoalescer,
  mergeQqIncomingBatch,
} from '../../src/modules/qqChannel/infrastructure/qqMessageCoalescer.js'

function makeIncoming(overrides: Partial<QqIncomingTurnInput> = {}): QqIncomingTurnInput {
  return {
    conversationKind: 'group',
    conversationId: 'group-1',
    senderId: 'user-1',
    senderName: 'Alice',
    text: '',
    occurredAt: 1_000,
    sendReply: async () => ({ state: 'sent', messageId: 'sent-1' }),
    ...overrides,
  }
}

function makeImage(name: string): KernelMessageAttachment {
  return { kind: 'image', mime: 'image/png', name, base64: `data-${name}` }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('qqMicroInteractionPolicy enforces default cooldowns and isolates groups and users', () => {
  const policy = createQqMicroInteractionPolicy()
  const t0 = 1_000_000

  assert.equal(policy.canReact('g1', t0), true)
  policy.recordReact('g1', t0)
  assert.equal(policy.canReact('g1', t0 + 89_999), false)
  assert.equal(policy.canReact('g2', t0 + 1_000), true)
  assert.equal(policy.canReact('g1', t0 + 90_000), true)

  assert.deepEqual(policy.canRespondToNudge('g1', 'u1', t0), { allowed: true })
  policy.recordNudgeResponse('g1', 'u1', t0)
  assert.deepEqual(policy.canRespondToNudge('g1', 'u2', t0 + 10_000), {
    allowed: false,
    reason: 'group_cooldown',
  })
  assert.deepEqual(policy.canRespondToNudge('g1', 'u1', t0 + 30_000), {
    allowed: false,
    reason: 'user_cooldown',
  })
  assert.deepEqual(policy.canRespondToNudge('g1', 'u2', t0 + 30_000), { allowed: true })
  assert.deepEqual(policy.canRespondToNudge('g1', 'u1', t0 + 60_000), { allowed: true })
  assert.deepEqual(policy.canRespondToNudge('g2', 'u1', t0 + 1_000), { allowed: true })

  assert.equal(policy.canPokeBack('g1', t0), true)
  policy.recordPokeBack('g1', t0)
  assert.equal(policy.canPokeBack('g1', t0 + 119_999), false)
  assert.equal(policy.canPokeBack('g2', t0 + 1_000), true)
  assert.equal(policy.canPokeBack('g1', t0 + 120_000), true)
})

test('qqMicroInteractionPolicy evicts LRU entries and handles clock skew backwards', () => {
  const policy = createQqMicroInteractionPolicy({
    reactionGroupCooldownMs: 60_000,
    nudgeGroupCooldownMs: 30_000,
    nudgeUserCooldownMs: 60_000,
    pokeBackGroupCooldownMs: 60_000,
    maxEntries: 2,
  })
  const t0 = 10_000

  policy.recordReact('g1', t0)
  policy.recordReact('g2', t0 + 100)
  // Touch g1 so g2 becomes the least-recently-used key.
  assert.equal(policy.canReact('g1', t0 + 200), false)
  policy.recordReact('g3', t0 + 300)

  assert.equal(policy.canReact('g2', t0 + 400), true)
  assert.equal(policy.canReact('g1', t0 + 400), false)
  assert.equal(policy.canReact('g3', t0 + 400), false)

  // Key separator prevents collisions between groupKey and senderId boundaries.
  policy.recordNudgeResponse('a:b', 'c', t0)
  assert.deepEqual(policy.canRespondToNudge('a', 'b:c', t0 + 100), { allowed: true })

  // Backward clock skew clears stale future timestamp instead of locking cooldown.
  policy.recordPokeBack('g1', 50_000)
  assert.equal(policy.canPokeBack('g1', 49_000), true)
})

test('isShortWakeSetupMessage identifies bare wakes and short setups without matching substantive asks', () => {
  const aliases = ['希洛', 'shiloh']

  for (const text of [
    '希洛',
    '@希洛',
    '@希洛！',
    '希洛？',
    'shiloh',
    '@Shiloh,',
    '在吗',
    '希洛在吗',
    '希洛在不在',
    '希洛等下',
    '希洛等一下',
    '希洛听我说',
    '希洛看下',
    '希洛看看',
    '希洛来了吗',
    '希洛干嘛呢',
    '希洛帮我看个东西',
    '在吗希洛？',
    'shiloh, hi',
  ]) {
    assert.equal(isShortWakeSetupMessage(text, aliases), true, `expected true for: ${text}`)
  }

  for (const text of [
    '',
    '   ',
    '？？？',
    'shilohbot',
    '希洛几点了',
    '希洛今天天气',
    '希洛帮我查天气',
    '希洛写首诗',
    '希洛1+1等于几',
    '希洛报错了',
    '希洛帮我看看这个报错怎么修',
    '你好，我想问一下明天上海天气怎么样',
    '希洛在吗？帮我查天气',
  ]) {
    assert.equal(isShortWakeSetupMessage(text, aliases), false, `expected false for: ${text}`)
  }
})

test('qqMessageCoalescer merges bare wake call, follow-up text, and image into one flush', async () => {
  const flushes: string[][] = []
  const coalescer = createQqMessageCoalescer<{ id: string; text: string; windowMs: number }, string>({
    wakeWindowMs: 80,
    normalWindowMs: 40,
    maxTotalWaitMs: 300,
    getKey: item => item.id,
    getWindowMs: item => item.windowMs,
    getTextLength: item => item.text.length,
    onFlush: async batch => {
      flushes.push(batch.map(item => item.text))
      return batch.map(item => item.text).join('|')
    },
    cancelledResult: 'CANCELLED',
  })

  try {
    const p1 = coalescer.enqueue({ id: 'g1:u1', text: '希洛', windowMs: 80 })
    await delay(15)
    const p2 = coalescer.enqueue({ id: 'g1:u1', text: '帮我看看这个', windowMs: 40 })
    await delay(15)
    const p3 = coalescer.enqueue({ id: 'g1:u1', text: '[image]', windowMs: 40 })

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.equal(flushes.length, 1)
    assert.deepEqual(flushes[0], ['希洛', '帮我看看这个', '[image]'])
    assert.deepEqual(r1, { result: '希洛|帮我看看这个|[image]', leader: true, batchSize: 3 })
    assert.deepEqual(r2, { result: '希洛|帮我看看这个|[image]', leader: false, batchSize: 3 })
    assert.deepEqual(r3, { result: '希洛|帮我看看这个|[image]', leader: false, batchSize: 3 })
  } finally {
    coalescer.close()
  }
})

test('qqMessageCoalescer keeps different senders isolated and supports immediate windowMs=0', async () => {
  const flushes: string[][] = []
  const coalescer = createQqMessageCoalescer<{ key: string; text: string; windowMs: number }, string>({
    getKey: item => item.key,
    getWindowMs: item => item.windowMs,
    onFlush: async batch => {
      const texts = batch.map(item => item.text)
      flushes.push(texts)
      return texts.join('+')
    },
    cancelledResult: 'CANCELLED',
  })

  try {
    const immediate = await coalescer.enqueue({ key: 'g1:u0', text: 'now', windowMs: 0 })
    assert.deepEqual(immediate, { result: 'now', leader: true, batchSize: 1 })

    const pA = coalescer.enqueue({ key: 'g1:uA', text: 'A1', windowMs: 35 })
    const pB = coalescer.enqueue({ key: 'g1:uB', text: 'B1', windowMs: 35 })
    const [rA, rB] = await Promise.all([pA, pB])

    assert.deepEqual(rA, { result: 'A1', leader: true, batchSize: 1 })
    assert.deepEqual(rB, { result: 'B1', leader: true, batchSize: 1 })
    assert.equal(flushes.length, 3)
  } finally {
    coalescer.close()
  }
})

test('qqMessageCoalescer splits cleanly when canMerge returns false', async () => {
  const flushes: string[][] = []
  const coalescer = createQqMessageCoalescer<{ key: string; text: string; kind: 'chat' | 'cmd' }, string>({
    getKey: item => item.key,
    getWindowMs: () => 60,
    canMerge: (existing, incoming) => existing.every(item => item.kind === incoming.kind),
    onFlush: async batch => {
      const texts = batch.map(item => item.text)
      flushes.push(texts)
      return texts.join(',')
    },
    cancelledResult: 'CANCELLED',
  })

  try {
    const p1 = coalescer.enqueue({ key: 'g1:u1', text: 'hi', kind: 'chat' })
    await delay(10)
    const p2 = coalescer.enqueue({ key: 'g1:u1', text: '#status', kind: 'cmd' })

    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(flushes, [['hi'], ['#status']])
    assert.deepEqual(r1, { result: 'hi', leader: true, batchSize: 1 })
    assert.deepEqual(r2, { result: '#status', leader: true, batchSize: 1 })
  } finally {
    coalescer.close()
  }
})

test('qqMessageCoalescer flushes immediately at maxBatchMessages and caps wait at maxTotalWaitMs', async () => {
  const batchSizes: number[] = []
  const coalescer = createQqMessageCoalescer<{ key: string; text: string; windowMs: number }, number>({
    maxBatchMessages: 3,
    maxCombinedChars: 500,
    maxTotalWaitMs: 65,
    getKey: item => item.key,
    getWindowMs: item => item.windowMs,
    getTextLength: item => item.text.length,
    onFlush: async batch => {
      batchSizes.push(batch.length)
      return batch.length
    },
    cancelledResult: -1,
  })

  try {
    const startBatch = Date.now()
    const b1 = coalescer.enqueue({ key: 'k1', text: '1', windowMs: 200 })
    const b2 = coalescer.enqueue({ key: 'k1', text: '2', windowMs: 200 })
    const b3 = coalescer.enqueue({ key: 'k1', text: '3', windowMs: 200 })
    const results = await Promise.all([b1, b2, b3])
    assert.equal(Date.now() - startBatch < 100, true)
    assert.deepEqual(results.map(r => r.batchSize), [3, 3, 3])
    assert.deepEqual(results.map(r => r.leader), [true, false, false])

    const startCap = Date.now()
    const c1 = coalescer.enqueue({ key: 'k2', text: 'a', windowMs: 45 })
    await delay(25)
    const c2 = coalescer.enqueue({ key: 'k2', text: 'b', windowMs: 45 })
    await delay(25)
    const c3 = coalescer.enqueue({ key: 'k2', text: 'c', windowMs: 45 })
    await delay(25)
    const c4 = coalescer.enqueue({ key: 'k2', text: 'd', windowMs: 45 })

    const capResults = await Promise.all([c1, c2, c3, c4])
    const elapsed = Date.now() - startCap
    assert.equal(elapsed < 160, true)
    // First batch must flush due to maxTotalWaitMs before continuously resetting forever.
    assert.equal(capResults[0].batchSize >= 2, true)
    assert.equal(batchSizes.length >= 2, true)
  } finally {
    coalescer.close()
  }
})

test('qqMessageCoalescer drops recalled items and cancels entire batch when none remain current', async () => {
  const current = new Map<string, boolean>()
  const flushes: string[][] = []
  const coalescer = createQqMessageCoalescer<{ key: string; id: string }, string>({
    getKey: item => item.key,
    getWindowMs: () => 40,
    isItemCurrent: item => current.get(item.id) !== false,
    onFlush: async batch => {
      const ids = batch.map(item => item.id)
      flushes.push(ids)
      return ids.join(',')
    },
    cancelledResult: 'CANCELLED',
  })

  try {
    current.set('m1', true)
    current.set('m2', true)
    const p1 = coalescer.enqueue({ key: 'g1:u1', id: 'm1' })
    const p2 = coalescer.enqueue({ key: 'g1:u1', id: 'm2' })
    // Recall the first message mid-window so m2 becomes the leader.
    current.set('m1', false)

    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(flushes, [['m2']])
    assert.deepEqual(r1, { result: 'CANCELLED', leader: false, batchSize: 0 })
    assert.deepEqual(r2, { result: 'm2', leader: true, batchSize: 1 })

    current.set('m3', true)
    const p3 = coalescer.enqueue({ key: 'g1:u2', id: 'm3' })
    current.set('m3', false)
    const r3 = await p3
    assert.deepEqual(r3, { result: 'CANCELLED', leader: false, batchSize: 0 })
    assert.equal(flushes.length, 1)
  } finally {
    coalescer.close()
  }
})

test('qqMessageCoalescer close resolves pending waiters with cancelledResult without calling onFlush', async () => {
  let flushCount = 0
  const coalescer = createQqMessageCoalescer<{ key: string; text: string }, string>({
    getKey: item => item.key,
    getWindowMs: () => 5_000,
    onFlush: async () => {
      flushCount += 1
      return 'FLUSHED'
    },
    cancelledResult: 'CLOSED',
  })

  const p1 = coalescer.enqueue({ key: 'g1:u1', text: 'pending-1' })
  const p2 = coalescer.enqueue({ key: 'g1:u1', text: 'pending-2' })
  coalescer.close()

  const [r1, r2, afterClose] = await Promise.all([
    p1,
    p2,
    coalescer.enqueue({ key: 'g1:u1', text: 'after-close' }),
  ])
  assert.equal(flushCount, 0)
  assert.deepEqual(r1, { result: 'CLOSED', leader: false, batchSize: 0 })
  assert.deepEqual(r2, { result: 'CLOSED', leader: false, batchSize: 0 })
  assert.deepEqual(afterClose, { result: 'CLOSED', leader: false, batchSize: 0 })
})

test('mergeQqIncomingBatch merges fields and caps sequentially loaded images at MAX_QQ_TURN_IMAGES', async () => {
  const calls: string[] = []
  const batch: readonly QqIncomingTurnInput[] = [
    makeIncoming({
      platformMessageId: 'msg-1',
      text: '希洛',
      mentionedBot: true,
      mentionedUserIds: ['u-bot', 'u-a'],
      replyToMessageId: 'reply-first',
      quotedMessage: { messageId: 'reply-first', text: 'earlier quote' },
      attachments: [{ kind: 'file', name: 'a.txt' }],
      occurredAt: 1_000,
      loadTurnImages: async () => {
        calls.push('loader-1')
        return [makeImage('img-1')]
      },
    }),
    makeIncoming({
      platformMessageId: 'msg-2',
      text: '   ',
      repliedToBot: true,
      mentionedUserIds: ['u-a', 'u-b'],
      replyToMessageId: 'reply-second',
      quotedMessage: { messageId: 'reply-second', text: 'later quote' },
      attachments: [{ kind: 'file', name: 'b.txt' }],
      occurredAt: 1_500,
      loadTurnImages: async () => {
        calls.push('loader-2')
        return [makeImage('img-2'), makeImage('img-3')]
      },
    }),
    makeIncoming({
      platformMessageId: 'msg-3',
      text: '看这张图',
      occurredAt: 2_000,
      loadTurnImages: async () => {
        calls.push('loader-3')
        return [makeImage('img-4')]
      },
    }),
  ]

  const { merged, mergedMessageIds } = mergeQqIncomingBatch(batch)
  assert.deepEqual(mergedMessageIds, ['msg-1', 'msg-2', 'msg-3'])
  assert.equal(merged.text, '希洛\n看这张图')
  assert.equal(merged.mentionedBot, true)
  assert.equal(merged.repliedToBot, true)
  assert.deepEqual(merged.mentionedUserIds, ['u-bot', 'u-a', 'u-b'])
  assert.equal(merged.platformMessageId, 'msg-3')
  assert.equal(merged.occurredAt, 2_000)
  assert.equal(merged.replyToMessageId, 'reply-first')
  assert.deepEqual(merged.quotedMessage, { messageId: 'reply-first', text: 'earlier quote' })
  assert.deepEqual(merged.attachments, [{ kind: 'file', name: 'a.txt' }, { kind: 'file', name: 'b.txt' }])

  const images = await merged.loadTurnImages?.()
  assert.equal(images?.length, MAX_QQ_TURN_IMAGES)
  assert.deepEqual(images?.map(image => image.name), ['img-1', 'img-2'])
  // loader-3 must never run once MAX_QQ_TURN_IMAGES is already reached.
  assert.deepEqual(calls, ['loader-1', 'loader-2'])
})
