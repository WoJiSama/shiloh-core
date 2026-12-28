import test from 'node:test'
import assert from 'node:assert/strict'
import {
  looksFormalOrStructuredReply,
  naturalQqReplyDelayMs,
  planQqReplyDelivery,
  resolveQqEmojiReactionId,
  softenQqMarkdown,
} from '../../plugins/channel-qq/modules/qqChannel/domain/qqReplyFormatter.js'

test('natural pacing increases for longer replies, local late night and depleted energy', () => {
  const at = Date.UTC(2026, 11, 24, 16)
  const daytime = naturalQqReplyDelayMs('哈', at, 0, 100)
  const night = naturalQqReplyDelayMs('哈', at, 8, 100)
  const depleted = naturalQqReplyDelayMs('哈', at, 8, 0)
  assert.ok(naturalQqReplyDelayMs('哈', at, 0, 100, '有点长的消息') > daytime)
  assert.ok(daytime >= 1_200 && night > daytime && depleted > night)
  assert.ok(naturalQqReplyDelayMs('一起吃面'.repeat(100), at, 8, 0) > depleted)
  assert.equal(naturalQqReplyDelayMs('一起吃面'.repeat(100), at, 8, 0), 4_800)
})

test('looksFormalOrStructuredReply detects code fences, tables, display math, approvals, numbered tutorials, and formal cues', () => {
  assert.equal(looksFormalOrStructuredReply('看下这个：\n```ts\nconst x = 1\n```'), true)
  assert.equal(looksFormalOrStructuredReply('~~~py\nprint(1)\n~~~'), true)
  assert.equal(looksFormalOrStructuredReply('| 名称 | 状态 |\n| --- | --- |\n| api | ok |'), true)
  assert.equal(looksFormalOrStructuredReply('结果如下：\n$$E = mc^2$$'), true)
  assert.equal(looksFormalOrStructuredReply('结果如下：\n\\[a^2 + b^2 = c^2\\]'), true)
  assert.equal(looksFormalOrStructuredReply('[待确认操作 #12] 将重启服务\n回复「批准 12」执行'), true)
  assert.equal(looksFormalOrStructuredReply('1. 安装依赖\n2. 修改配置\n3. 启动服务'), true)

  const longTroubleshooting = `这个报错通常发生在接口启动阶段，${'需要逐项检查环境变量和依赖版本是否匹配。'.repeat(7)}`
  assert.equal(looksFormalOrStructuredReply(longTroubleshooting), true)
  assert.equal(looksFormalOrStructuredReply('排查步骤：\n- 查看日志\n- 检查端口', '为什么报错了'), true)

  assert.equal(looksFormalOrStructuredReply('笑死，这接口刚才又报错了，不过重启完就好了。'), false)
  assert.equal(looksFormalOrStructuredReply('1. 先喝水\n2. 早点睡'), false)
  assert.equal(looksFormalOrStructuredReply('今天晚饭吃啥呀，我想吃面条。'), false)
})

test('softenQqMarkdown strips headings, bold/italic, rules, excess blank lines, and casual short bullet prefixes', () => {
  const input = [
    '## 今日小结',
    '',
    '今天**真的**很累，还有__一点点__困。',
    '',
    '***',
    '',
    '',
    '- 喝了杯冰美式',
    '- 改完两个小问题',
    '- 准备早点睡啦',
  ].join('\n')

  assert.equal(
    softenQqMarkdown(input),
    [
      '今日小结',
      '',
      '今天真的很累，还有一点点困。',
      '',
      '喝了杯冰美式',
      '改完两个小问题',
      '准备早点睡啦',
    ].join('\n'),
  )
})

test('softenQqMarkdown protects fenced code blocks, inline code, LaTeX, identifiers, URLs, and math expressions', () => {
  const input = [
    '检查 `foo__bar__baz` 和 foo_bar_baz 以及 __init__ 的区别。',
    '链接在 **https://example.com/path__with__underscores/foo_bar** 这里，数学 2 ** 3 ** 4 和 2*3*4 别动。',
    '行内公式 \\(a * b + f_1\\) 以及块公式：',
    '$$x ** 2 + __y__$$',
    '\\[c * d\\]',
    '```python',
    '# **保留** 注释',
    'def __init__(self):',
    '    return 2 ** 3',
    '```',
  ].join('\n')

  const output = softenQqMarkdown(input)
  assert.ok(output.includes('`foo__bar__baz`'))
  assert.ok(output.includes('foo_bar_baz'))
  assert.ok(output.includes('__init__'))
  assert.ok(output.includes('https://example.com/path__with__underscores/foo_bar'))
  assert.ok(!output.includes('**https://example.com/path__with__underscores/foo_bar**'))
  assert.ok(output.includes('2 ** 3 ** 4'))
  assert.ok(output.includes('2*3*4'))
  assert.ok(output.includes('\\(a * b + f_1\\)'))
  assert.ok(output.includes('$$x ** 2 + __y__$$'))
  assert.ok(output.includes('\\[c * d\\]'))
  assert.ok(output.includes('```python\n# **保留** 注释\ndef __init__(self):\n    return 2 ** 3\n```'))
})

test('softenQqMarkdown keeps formal markdown intact when preserveFormalLayout is true and leaves long/4+ bullets alone', () => {
  const formal = '## 报告\n\n**关键结论**：服务正常。\n\n---\n\n- 第一条\n- 第二条'
  assert.equal(softenQqMarkdown(formal, { preserveFormalLayout: true }), formal)

  const fourBullets = '- 第一项\n- 第二项\n- 第三项\n- 第四项'
  assert.equal(softenQqMarkdown(fourBullets), fourBullets)

  const longBullet = '- 这是一条非常非常长而且明显已经超过了三十六个字符限制的项目说明内容哦真的挺长的\n- 短项目'
  assert.equal(softenQqMarkdown(longBullet), longBullet)
})

test('planQqReplyDelivery returns empty for blank text and single beat for disabled, capped, formal, code, or approval replies', () => {
  assert.deepEqual(planQqReplyDelivery({ text: '   \n\n  ' }), { mode: 'empty', beats: [] })

  const casualTwoPara = '笑死，这也能撞上。\n\n不过你这样折腾确实挺累的。'
  assert.deepEqual(planQqReplyDelivery({ text: casualTwoPara, enabled: false }), {
    mode: 'single',
    beats: [{ text: casualTwoPara, delayBeforeMs: 0 }],
  })
  assert.deepEqual(planQqReplyDelivery({ text: casualTwoPara, maxBeats: 1 }), {
    mode: 'single',
    beats: [{ text: casualTwoPara, delayBeforeMs: 0 }],
  })

  const taskReply = '## 处理结果\n\n**已完成**重启。'
  assert.deepEqual(planQqReplyDelivery({ text: taskReply, isFormalOrTask: true }), {
    mode: 'single',
    beats: [{ text: taskReply, delayBeforeMs: 0 }],
  })

  const approvalReply = '[待确认操作 #3] 删除缓存\n\n回复「批准 3」执行'
  assert.deepEqual(planQqReplyDelivery({ text: approvalReply, hasPendingApproval: true }), {
    mode: 'single',
    beats: [{ text: approvalReply, delayBeforeMs: 0 }],
  })

  const codeReply = '看下这段：\n\n```js\nconsole.log(1)\n```'
  assert.deepEqual(planQqReplyDelivery({ text: codeReply }), {
    mode: 'single',
    beats: [{ text: codeReply, delayBeforeMs: 0 }],
  })
})

test('planQqReplyDelivery splits casual multi-paragraph replies with realistic typing cadence', () => {
  const plan = planQqReplyDelivery({
    text: '笑死，这都能碰上。\n\n不过他一直这么找方向，也确实挺累人的。\n\n晚点你记得歇会儿。',
  })

  assert.equal(plan.mode, 'multi_beat')
  assert.equal(plan.beats.length, 3)
  assert.deepEqual(plan.beats.map(beat => beat.text), [
    '笑死，这都能碰上。',
    '不过他一直这么找方向，也确实挺累人的。',
    '晚点你记得歇会儿。',
  ])
  assert.equal(plan.beats[0]?.delayBeforeMs, 0)
  assert.equal(plan.beats[1]?.delayBeforeMs, Math.min(1350, Math.max(520, 380 + Array.from('不过他一直这么找方向，也确实挺累人的。').length * 28)))
  assert.equal(plan.beats[2]?.delayBeforeMs, Math.min(1350, Math.max(520, 380 + Array.from('晚点你记得歇会儿。').length * 28)))

  // Respects maxBeats cap without awkward merging.
  const capped = planQqReplyDelivery({
    text: '第一句完了。\n\n第二句完了。\n\n第三句完了。',
    maxBeats: 2,
  })
  assert.equal(capped.mode, 'single')

  // Incomplete trailing punctuation blocks splitting.
  const incomplete = planQqReplyDelivery({
    text: '我觉得主要是，\n\n他还没有想清楚方向。',
  })
  assert.equal(incomplete.mode, 'single')
})

test('planQqReplyDelivery clamps typing delay between 520ms and 1350ms', () => {
  const shortPlan = planQqReplyDelivery({ text: '好呀。\n\n行。' })
  assert.equal(shortPlan.mode, 'multi_beat')
  assert.equal(shortPlan.beats[0]?.delayBeforeMs, 0)
  assert.equal(shortPlan.beats[1]?.delayBeforeMs, 520)

  const longFollow = '不过话说回来今天下午这个情况确实挺让人头疼的我们明天再接着看应该会更清楚。'
  const longPlan = planQqReplyDelivery({ text: `笑死，我懂你。\n\n${longFollow}` })
  assert.equal(longPlan.mode, 'multi_beat')
  assert.equal(longPlan.beats[1]?.delayBeforeMs, 1350)
})

test('planQqReplyDelivery splits natural single-paragraph casual replies without breaking URLs, decimals, or quotes', () => {
  const plan = planQqReplyDelivery({
    text: '刚才看了一眼日志差点给我看笑了。那个服务其实早就自己恢复了，只是你这边页面没刷新而已。',
  })
  assert.equal(plan.mode, 'multi_beat')
  assert.deepEqual(plan.beats.map(beat => beat.text), [
    '刚才看了一眼日志差点给我看笑了。',
    '那个服务其实早就自己恢复了，只是你这边页面没刷新而已。',
  ])
  assert.equal(plan.beats[0]?.delayBeforeMs, 0)
  assert.ok((plan.beats[1]?.delayBeforeMs ?? 0) >= 520)

  const withUrl = planQqReplyDelivery({
    text: '你看看 https://example.com/search?q=hello!world 这篇写得挺清楚的，不过稍微有点长。',
  })
  assert.equal(withUrl.mode, 'single')

  const withDecimal = planQqReplyDelivery({
    text: '这个版本从 2.14 升到 3.15 以后其实稳定多了，至少昨天跑了一整天没掉线。',
  })
  assert.equal(withDecimal.mode, 'single')

  const withQuote = planQqReplyDelivery({
    text: '他刚才信誓旦旦跟我说“今天肯定能弄完！真的没问题！”结果到现在连影子都没见着。',
  })
  assert.equal(withQuote.mode, 'single')

  const tooShort = planQqReplyDelivery({ text: '刚吃完饭。外面好热。' })
  assert.equal(tooShort.mode, 'single')
})

test('resolveQqEmojiReactionId maps aliases and whitelisted IDs while rejecting unknown or hallucinated cues', () => {
  assert.equal(resolveQqEmojiReactionId('laugh'), '182')
  assert.equal(resolveQqEmojiReactionId('LOL'), '182')
  assert.equal(resolveQqEmojiReactionId('笑死'), '182')
  assert.equal(resolveQqEmojiReactionId('thumbs up'), '76')
  assert.equal(resolveQqEmojiReactionId('thumbs-up'), '76')
  assert.equal(resolveQqEmojiReactionId('点赞'), '76')
  assert.equal(resolveQqEmojiReactionId('爱心'), '66')
  assert.equal(resolveQqEmojiReactionId('狗头'), '277')
  assert.equal(resolveQqEmojiReactionId('惊喜'), '180')
  assert.equal(resolveQqEmojiReactionId('泪目'), '5')
  assert.equal(resolveQqEmojiReactionId('鼓掌'), '99')
  assert.equal(resolveQqEmojiReactionId('OK'), '124')
  assert.equal(resolveQqEmojiReactionId('抱抱'), '49')
  assert.equal(resolveQqEmojiReactionId('擦汗'), '97')
  assert.equal(resolveQqEmojiReactionId('比心'), '319')
  assert.equal(resolveQqEmojiReactionId('庆祝'), '320')
  assert.equal(resolveQqEmojiReactionId('思考'), '314')

  assert.equal(resolveQqEmojiReactionId(' 76 '), '76')
  assert.equal(resolveQqEmojiReactionId('182'), '182')

  assert.equal(resolveQqEmojiReactionId(undefined), undefined)
  assert.equal(resolveQqEmojiReactionId(''), undefined)
  assert.equal(resolveQqEmojiReactionId('   '), undefined)
  assert.equal(resolveQqEmojiReactionId('999999'), undefined)
  assert.equal(resolveQqEmojiReactionId('076'), undefined)
  assert.equal(resolveQqEmojiReactionId('1'), undefined)
  assert.equal(resolveQqEmojiReactionId('hallucinated_mood'), undefined)
})
