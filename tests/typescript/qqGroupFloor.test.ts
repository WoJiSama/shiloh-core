import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createGroupFloorTracker,
  DEFAULT_AMBIENT_WINDOW_MS,
  DEFAULT_HOURLY_AMBIENT_LIMIT,
  detectAmbientGroupSignal,
  detectExplicitOtherTarget,
  evaluateActiveFloorCandidate,
  shouldQuoteGroupReply,
} from '../../plugins/channel-qq/modules/qqChannel/domain/qqGroupFloor.js'

test('GroupFloorTracker 追踪活跃话轮、插话计数、摘要截断与 clearGroup', () => {
  const tracker = createGroupFloorTracker()
  const t0 = 1_000_000

  assert.equal(tracker.getSnapshot('g1', t0), null)

  tracker.recordUserMessage({
    groupKey: 'g1',
    senderId: 'u-alice',
    senderName: 'Alice',
    messageId: 'm1',
    occurredAt: t0,
  })
  // 尚未回复前无活跃话轮
  assert.equal(tracker.getSnapshot('g1', t0), null)

  const longReply = `${'你好呀 '.repeat(40)}结尾`
  tracker.recordBotReply({
    groupKey: 'g1',
    interlocutorId: 'u-alice',
    interlocutorName: 'Alice',
    replyMessageId: 'b1',
    replyTextExcerpt: `  ${longReply.replaceAll(' ', '\n  ')}  `,
    repliedAt: t0 + 1_000,
  })

  const afterReply = tracker.getSnapshot('g1', t0 + 2_000)
  assert.ok(afterReply)
  assert.equal(afterReply.lastInterlocutorId, 'u-alice')
  assert.equal(afterReply.lastReplyMessageId, 'b1')
  assert.equal(afterReply.interveningOtherCount, 0)
  assert.equal(afterReply.interveningSameCount, 0)
  assert.equal(afterReply.totalInterveningMessages, 0)
  assert.ok(afterReply.lastBotTextExcerpt.length <= 120)
  assert.ok(!afterReply.lastBotTextExcerpt.includes('\n'))
  assert.deepEqual(afterReply.recentSpeakerNames, ['Alice'])

  // 他人插话 + 原说话人补充
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-bob', senderName: 'Bob', occurredAt: t0 + 5_000 })
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-alice', senderName: 'Alice', occurredAt: t0 + 6_000 })
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-carol', senderName: 'Carol', occurredAt: t0 + 7_000 })

  const afterChatter = tracker.getSnapshot('g1', t0 + 8_000)
  assert.ok(afterChatter)
  assert.equal(afterChatter.interveningOtherCount, 2)
  assert.equal(afterChatter.interveningSameCount, 1)
  assert.equal(afterChatter.totalInterveningMessages, 3)
  assert.deepEqual(afterChatter.recentSpeakerNames, ['Carol', 'Alice', 'Bob'])

  // 再次回复会清零计数，并清除未提供的 replyMessageId
  tracker.recordBotReply({
    groupKey: 'g1',
    interlocutorId: 'u-bob',
    interlocutorName: 'Bob',
    replyTextExcerpt: '收到',
    repliedAt: t0 + 10_000,
  })
  const reset = tracker.getSnapshot('g1', t0 + 11_000)
  assert.ok(reset)
  assert.equal(reset.lastInterlocutorId, 'u-bob')
  assert.equal(reset.lastReplyMessageId, undefined)
  assert.equal(reset.interveningOtherCount, 0)
  assert.equal(reset.interveningSameCount, 0)
  assert.equal(reset.totalInterveningMessages, 0)

  // 过期返回 null
  assert.equal(tracker.getSnapshot('g1', t0 + 10_000 + 150_001), null)
  // 未来时间戳（时钟回拨）返回 null
  assert.equal(tracker.getSnapshot('g1', t0 + 9_000), null)

  tracker.clearGroup('g1')
  assert.equal(tracker.getSnapshot('g1', t0 + 11_000), null)
})

test('GroupFloorTracker 摘要截断不拆裂 UTF-16 代理对', () => {
  const tracker = createGroupFloorTracker()
  const emojis = '😀'.repeat(70) // 140 UTF-16 code units
  tracker.recordBotReply({
    groupKey: 'g-emoji',
    interlocutorId: 'u1',
    interlocutorName: 'Alice',
    replyTextExcerpt: `a${emojis}`,
    repliedAt: 1_000,
  })
  const snap = tracker.getSnapshot('g-emoji', 1_500)
  assert.ok(snap)
  assert.ok(snap.lastBotTextExcerpt.length <= 120)
  const last = snap.lastBotTextExcerpt.charCodeAt(snap.lastBotTextExcerpt.length - 1)
  assert.ok(!(last >= 0xd800 && last <= 0xdbff), '末尾不应残留孤立高代理项')
})

test('GroupFloorTracker 执行群组 LRU、说话人上限与 TTL 清理', () => {
  const tracker = createGroupFloorTracker({
    maxGroups: 2,
    maxSpeakersPerGroup: 2,
    speakerTtlMs: 10_000,
    floorWindowMs: 60_000,
  })

  tracker.recordBotReply({ groupKey: 'g1', interlocutorId: 'u1', interlocutorName: 'A', replyTextExcerpt: '1', repliedAt: 1_000 })
  tracker.recordBotReply({ groupKey: 'g2', interlocutorId: 'u1', interlocutorName: 'A', replyTextExcerpt: '2', repliedAt: 1_100 })
  // 访问 g1，使其成为最近使用，淘汰目标变为 g2
  assert.ok(tracker.getSnapshot('g1', 1_200))
  tracker.recordBotReply({ groupKey: 'g3', interlocutorId: 'u1', interlocutorName: 'A', replyTextExcerpt: '3', repliedAt: 1_300 })

  assert.ok(tracker.getSnapshot('g1', 1_400))
  assert.equal(tracker.getSnapshot('g2', 1_400), null)
  assert.ok(tracker.getSnapshot('g3', 1_400))

  // 说话人数量上限 + TTL
  tracker.recordUserMessage({ groupKey: 'g3', senderId: 's1', senderName: 'One', occurredAt: 2_000 })
  tracker.recordUserMessage({ groupKey: 'g3', senderId: 's2', senderName: 'Two', occurredAt: 3_000 })
  tracker.recordUserMessage({ groupKey: 'g3', senderId: 's3', senderName: 'Three', occurredAt: 4_000 })

  const snapFresh = tracker.getSnapshot('g3', 5_000)
  assert.ok(snapFresh)
  assert.deepEqual(snapFresh.recentSpeakerNames, ['Three', 'Two'])

  const snapPartialTtl = tracker.getSnapshot('g3', 13_500)
  assert.ok(snapPartialTtl)
  assert.deepEqual(snapPartialTtl.recentSpeakerNames, ['Three'])
})

test('detectExplicitOtherTarget 硬拦截 @他人、回复他人和直呼群友', () => {
  const speakers = [
    { senderId: 'u-alice', senderName: 'Alice' },
    { senderId: 'u-zhangsan', senderName: '张三' },
    { senderId: 'u-zhangsanfeng', senderName: '张三丰' },
    { senderId: 'u-alias', senderName: '希洛' },
    { senderId: 'u-single', senderName: '甲' },
    { senderId: 'u-bob', senderName: 'Bob' },
  ]

  // Rule 1: @他人 且未 @bot
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '你看这个',
      senderId: 'u-bob',
      botAccountId: 'bot-1',
      mentionedBot: false,
      mentionedUserIds: ['u-alice'],
    }),
    { directedElsewhere: true, reason: 'mentions_other_member' },
  )
  // 同时 @bot 时放行
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '帮我转告',
      senderId: 'u-bob',
      botAccountId: 'bot-1',
      mentionedBot: true,
      mentionedUserIds: ['bot-1', 'u-alice'],
    }),
    { directedElsewhere: false },
  )
  // 仅 @bot 放行
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '你好',
      senderId: 'u-bob',
      botAccountId: 'bot-1',
      mentionedUserIds: ['bot-1'],
    }),
    { directedElsewhere: false },
  )

  // Rule 2: 回复他人消息
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '同意',
      senderId: 'u-bob',
      replyToMessageId: 'msg-99',
      repliedToBot: false,
    }),
    { directedElsewhere: true, reason: 'replies_to_other_member' },
  )
  // 回复 bot 放行
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '同意',
      senderId: 'u-bob',
      replyToMessageId: 'msg-bot',
      repliedToBot: true,
    }),
    { directedElsewhere: false },
  )

  // Rule 3: 英文名边界检查
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: 'alice, what do you think?',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: true, reason: 'addresses_other_speaker_name', targetName: 'Alice' },
  )
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: 'Alice',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: true, reason: 'addresses_other_speaker_name', targetName: 'Alice' },
  )
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: 'Aliceson is here',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: false },
  )
  // 自己叫自己名不拦截
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: 'Bob 我刚到了',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: false },
  )

  // Rule 3: 中文名需要分隔符或称呼续接词，且长名优先
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '张三丰刚才说的对',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: true, reason: 'addresses_other_speaker_name', targetName: '张三丰' },
  )
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '张三，你看看',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: true, reason: 'addresses_other_speaker_name', targetName: '张三' },
  )
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '张三你觉得呢',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: true, reason: 'addresses_other_speaker_name', targetName: '张三' },
  )
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '张三店里的面好吃',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: false },
  )
  // 单字名忽略
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '甲，来一下',
      senderId: 'u-bob',
      recentSpeakers: speakers,
    }),
    { directedElsewhere: false },
  )
  // 与唤醒词别名撞名保护
  assert.deepEqual(
    detectExplicitOtherTarget({
      text: '希洛，帮我查一下',
      senderId: 'u-bob',
      recentSpeakers: speakers,
      wakeAliases: ['希洛', 'shiloh'],
    }),
    { directedElsewhere: false },
  )
})

test('evaluateActiveFloorCandidate 区分同人追问、即时接话、话轮打断与无话轮', () => {
  const tracker = createGroupFloorTracker()
  const t0 = 10_000

  // 无快照
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: null,
      text: '然后呢',
      senderId: 'u-alice',
      now: t0,
    }),
    { eligible: false, directedElsewhere: false, reason: 'no_active_floor' },
  )

  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-alice', senderName: 'Alice', occurredAt: t0 })
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-bob', senderName: 'Bob', occurredAt: t0 + 100 })
  tracker.recordBotReply({
    groupKey: 'g1',
    interlocutorId: 'u-alice',
    interlocutorName: 'Alice',
    replyTextExcerpt: '推荐你试试重启一下',
    repliedAt: t0 + 1_000,
  })

  // 他人在 45s 内且无人插话、>=2 可见字符 -> immediate_group_followup
  const snap0 = tracker.getSnapshot('g1', t0 + 20_000)
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap0,
      text: '我也遇到过',
      senderId: 'u-carol',
      now: t0 + 20_000,
    }),
    { eligible: true, kind: 'immediate_group_followup', interveningMessages: 0, secondsSinceBotReply: 19 },
  )
  // 只有 1 个可见字符 -> floor_interrupted
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap0,
      text: ' 嗯 ',
      senderId: 'u-carol',
      now: t0 + 20_000,
    }),
    { eligible: false, directedElsewhere: false, reason: 'floor_interrupted' },
  )
  // 超过 immediateWindowMs (45s) -> floor_interrupted
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap0,
      text: '我也遇到过',
      senderId: 'u-carol',
      now: t0 + 50_000,
    }),
    { eligible: false, directedElsewhere: false, reason: 'floor_interrupted' },
  )
  // 显式指向他人优先于活跃话轮
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap0,
      text: 'Bob，你刚说什么',
      senderId: 'u-alice',
      now: t0 + 20_000,
    }),
    { eligible: false, directedElsewhere: true, reason: 'addresses_other_speaker_name', targetName: 'Bob' },
  )

  // 两人插话后：同一说话人仍在 maxInterveningSameSpeaker(2) 内 -> 仍 eligible
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-bob', senderName: 'Bob', occurredAt: t0 + 25_000 })
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-carol', senderName: 'Carol', occurredAt: t0 + 26_000 })
  const snap2 = tracker.getSnapshot('g1', t0 + 30_000)
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap2,
      text: '我重启完了还是不行',
      senderId: 'u-alice',
      now: t0 + 30_000,
    }),
    { eligible: true, kind: 'same_interlocutor_followup', interveningMessages: 2, secondsSinceBotReply: 29 },
  )
  // 他人此时不能接话
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap2,
      text: '我觉得也是',
      senderId: 'u-dave',
      now: t0 + 30_000,
    }),
    { eligible: false, directedElsewhere: false, reason: 'floor_interrupted' },
  )

  // 第三人插话超过上限 -> 同一说话人也视为打断
  tracker.recordUserMessage({ groupKey: 'g1', senderId: 'u-dave', senderName: 'Dave', occurredAt: t0 + 31_000 })
  const snap3 = tracker.getSnapshot('g1', t0 + 32_000)
  assert.deepEqual(
    evaluateActiveFloorCandidate({
      snapshot: snap3,
      text: '那怎么办',
      senderId: 'u-alice',
      now: t0 + 32_000,
    }),
    { eligible: false, directedElsewhere: false, reason: 'floor_interrupted' },
  )
})

test('detectAmbientGroupSignal 正确分类求助、社交高光与低信号发言', () => {
  // help_or_question
  assert.equal(detectAmbientGroupSignal({ text: '这个脚本报错了咋办' }), 'help_or_question')
  assert.equal(detectAmbientGroupSignal({ text: '有人知道怎么配置吗' }), 'help_or_question')
  assert.equal(detectAmbientGroupSignal({ text: '看看 https://example.com' }), 'help_or_question')
  assert.equal(detectAmbientGroupSignal({ text: '今天天气为什么这么冷？' }), 'help_or_question')

  // social_moment
  assert.equal(detectAmbientGroupSignal({ text: '哈哈哈哈笑死我了' }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '这也太离谱了吧' }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '太nb了' }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '6666' }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '终于拿到offer了！' }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '我中奖啦' }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '看这张梗图', hasImage: true }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '', hasImage: true }), 'social_moment')

  // 低信号和边界误报必须返回 none
  assert.equal(detectAmbientGroupSignal({ text: '在吗？' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: '？？？？' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: '大家今天到得很早' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: '嗯' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: '好的' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: 'check my inbox' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: '单号123666456' }), 'none')
  assert.equal(detectAmbientGroupSignal({ text: '长'.repeat(40), hasImage: true }), 'social_moment')
  assert.equal(detectAmbientGroupSignal({ text: '长'.repeat(41), hasImage: true }), 'none')
})

test('shouldQuoteGroupReply 智能引用规则', () => {
  // 私聊或无消息 ID 不引用
  assert.equal(shouldQuoteGroupReply({ isGroup: false, interveningMessages: 5, elapsedSinceTriggerMs: 60_000, hasPlatformMessageId: true }), false)
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 5, elapsedSinceTriggerMs: 60_000, hasPlatformMessageId: false }), false)

  // 群聊紧接且无人插话、未超时、无竞争 -> 不引用（避免死板）
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 0, elapsedSinceTriggerMs: 5_000, hasPlatformMessageId: true }), false)
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 0, elapsedSinceTriggerMs: 25_000, hasPlatformMessageId: true }), false)

  // 有插话、超时、或存在竞争 -> 需要引用
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 1, elapsedSinceTriggerMs: 2_000, hasPlatformMessageId: true }), true)
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 0, elapsedSinceTriggerMs: 25_001, hasPlatformMessageId: true }), true)
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 0, elapsedSinceTriggerMs: 2_000, isContended: true, hasPlatformMessageId: true }), true)
  assert.equal(shouldQuoteGroupReply({ isGroup: true, interveningMessages: 0, elapsedSinceTriggerMs: 10_001, hasPlatformMessageId: true, maxUnquotedElapsedMs: 10_000 }), true)
})

test('GroupFloorTracker 追踪环境插话节奏、滑动 60 分钟窗口、直接互动重置与时钟回拨防御', () => {
  assert.equal(DEFAULT_HOURLY_AMBIENT_LIMIT, 8)
  assert.equal(DEFAULT_AMBIENT_WINDOW_MS, 60 * 60_000)

  const tracker = createGroupFloorTracker()
  const t0 = 10_000_000

  // 初始未记录群聊
  assert.deepEqual(tracker.getAmbientRhythm('g-rhythm', t0), {
    consecutiveUnansweredAmbient: 0,
    ambientRepliesInLastHour: 0,
    hourlyAmbientLimit: 8,
    hourlyLimitReached: false,
  })
  // 显式 hourlyLimit: 0 表示禁用环境文字插话（立达上限）
  assert.deepEqual(tracker.getAmbientRhythm('g-rhythm', t0, { hourlyLimit: 0 }), {
    consecutiveUnansweredAmbient: 0,
    ambientRepliesInLastHour: 0,
    hourlyAmbientLimit: 0,
    hourlyLimitReached: true,
  })

  // 第一次环境插话
  tracker.recordBotReply({
    groupKey: 'g-rhythm',
    interlocutorId: 'u1',
    interlocutorName: 'Alice',
    replyTextExcerpt: '试试看重启',
    repliedAt: t0,
    wasAmbient: true,
  })
  assert.deepEqual(tracker.getAmbientRhythm('g-rhythm', t0 + 12_500, { hourlyLimit: 2 }), {
    secondsSinceLastAmbientReply: 12,
    consecutiveUnansweredAmbient: 1,
    ambientRepliesInLastHour: 1,
    hourlyAmbientLimit: 2,
    hourlyLimitReached: false,
  })

  // 未直接 @ 机器人的普通消息不会重置 consecutiveUnansweredAmbient
  tracker.recordUserMessage({
    groupKey: 'g-rhythm',
    senderId: 'u2',
    senderName: 'Bob',
    occurredAt: t0 + 20_000,
    addressedBot: false,
  })
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 20_000).consecutiveUnansweredAmbient, 1)

  // 第二次环境插话 -> 触发小时上限 (2/2)
  tracker.recordBotReply({
    groupKey: 'g-rhythm',
    interlocutorId: 'u2',
    interlocutorName: 'Bob',
    replyTextExcerpt: '检查一下配置',
    repliedAt: t0 + 30_000,
    wasAmbient: true,
  })
  assert.deepEqual(tracker.getAmbientRhythm('g-rhythm', t0 + 40_000, { hourlyLimit: 2 }), {
    secondsSinceLastAmbientReply: 10,
    consecutiveUnansweredAmbient: 2,
    ambientRepliesInLastHour: 2,
    hourlyAmbientLimit: 2,
    hourlyLimitReached: true,
  })

  // recordUserMessage({ addressedBot: true }) 重置连续未回应计数，但保留小时内发送次数
  tracker.recordUserMessage({
    groupKey: 'g-rhythm',
    senderId: 'u1',
    senderName: 'Alice',
    occurredAt: t0 + 50_000,
    addressedBot: true,
  })
  assert.deepEqual(tracker.getAmbientRhythm('g-rhythm', t0 + 50_000, { hourlyLimit: 2 }), {
    secondsSinceLastAmbientReply: 20,
    consecutiveUnansweredAmbient: 0,
    ambientRepliesInLastHour: 2,
    hourlyAmbientLimit: 2,
    hourlyLimitReached: true,
  })

  // 再来一次环境插话后，用 recordDirectEngagement 重置
  tracker.recordBotReply({
    groupKey: 'g-rhythm',
    interlocutorId: 'u1',
    interlocutorName: 'Alice',
    replyTextExcerpt: '好的',
    repliedAt: t0 + 60_000,
    wasAmbient: true,
  })
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 65_000).consecutiveUnansweredAmbient, 1)
  tracker.recordDirectEngagement('g-rhythm')
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 65_000).consecutiveUnansweredAmbient, 0)
  // 空 groupKey 安全无操作
  tracker.recordDirectEngagement('')

  // 非环境回复 (wasAmbient 缺省或 false) 重置 consecutiveUnansweredAmbient，不计入小时环境次数
  tracker.recordBotReply({
    groupKey: 'g-rhythm',
    interlocutorId: 'u1',
    interlocutorName: 'Alice',
    replyTextExcerpt: '马上帮你查',
    repliedAt: t0 + 70_000,
    wasAmbient: true,
  })
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 71_000).consecutiveUnansweredAmbient, 1)
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 71_000).ambientRepliesInLastHour, 4)
  tracker.recordBotReply({
    groupKey: 'g-rhythm',
    interlocutorId: 'u1',
    interlocutorName: 'Alice',
    replyTextExcerpt: '查到了',
    repliedAt: t0 + 75_000,
  })
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 76_000).consecutiveUnansweredAmbient, 0)
  assert.equal(tracker.getAmbientRhythm('g-rhythm', t0 + 76_000).ambientRepliesInLastHour, 4)

  // 滑动窗口裁剪：t0 在刚好 60 分钟后过期，仅剩 t0+30s、t0+60s、t0+70s
  assert.equal(
    tracker.getAmbientRhythm('g-rhythm', t0 + DEFAULT_AMBIENT_WINDOW_MS).ambientRepliesInLastHour,
    3,
  )
  // 全部超过 60 分钟后归零
  assert.equal(
    tracker.getAmbientRhythm('g-rhythm', t0 + 70_000 + DEFAULT_AMBIENT_WINDOW_MS).ambientRepliesInLastHour,
    0,
  )

  // 时钟回拨防御：future timestamp 被裁剪，secondsSinceLastAmbientReply 为 undefined
  tracker.recordBotReply({
    groupKey: 'g-clock',
    interlocutorId: 'u1',
    interlocutorName: 'Alice',
    replyTextExcerpt: 'hi',
    repliedAt: t0 + 100_000,
    wasAmbient: true,
  })
  const backwards = tracker.getAmbientRhythm('g-clock', t0 + 90_000)
  assert.equal(backwards.secondsSinceLastAmbientReply, undefined)
  assert.equal(backwards.ambientRepliesInLastHour, 0)
  assert.equal(backwards.consecutiveUnansweredAmbient, 1)

  // 超过 64 条环境时间戳时保持有界
  for (let i = 0; i < 80; i += 1) {
    tracker.recordBotReply({
      groupKey: 'g-cap',
      interlocutorId: 'u1',
      interlocutorName: 'Alice',
      replyTextExcerpt: `r-${i}`,
      repliedAt: t0 + i * 1_000,
      wasAmbient: true,
    })
  }
  assert.equal(tracker.getAmbientRhythm('g-cap', t0 + 80_000).ambientRepliesInLastHour, 64)
})
