import assert from 'node:assert/strict'
import test from 'node:test'
import { costOfUsage, normalizeUsage } from '../../apps/server/modules/models/domain/modelPrices.js'
import { isSleeping, sleepinessNote } from '../../plugins/persona-living/modules/persona/domain/rhythm.js'

test('overnight sleep permits a quiet chat tone and keeps explicit requests actionable', () => {
  const rhythm = { sleepFrom: 23, sleepTo: 7 }
  for (const hour of [23, 0, 6]) assert.equal(isSleeping(hour, rhythm), true)
  for (const hour of [7, 22]) assert.equal(isSleeping(hour, rhythm), false)
  const note = sleepinessNote(0, rhythm)
  assert.match(note, /闲聊时语气可以轻松安静些/u)
  assert.match(note, /明确的问题、请求或任务，照常清楚回答、可靠处理/u)
  assert.equal(sleepinessNote(7, rhythm), '')
})

test('价目：前缀匹配、缓存折价、未知模型估算标记', () => {
  const usage = { input: 1_000_000, output: 500_000, cached: 200_000, reasoning: 0, total: 1_500_000 }
  const at = Date.UTC(2026, 9, 26, 4) // 北京 12:00 周一（峰谷默认关）
  const pro = costOfUsage('gemini-2.5-pro-preview', usage, at)
  assert.equal(pro.estimated, false)
  assert.ok(Math.abs(pro.cny - ((800_000 * 9 + 200_000 * 2.25 + 500_000 * 72) / 1e6)) < 0.01, String(pro.cny))
  const unknown = costOfUsage('some-internal-model', usage, at)
  assert.equal(unknown.estimated, true)
})

test('normalizeUsage：兼容 OpenAI 字段与缓存明细', () => {
  const usage = normalizeUsage({ prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 10 } })
  assert.deepEqual(usage, { input: 100, output: 40, cached: 30, reasoning: 10, total: 140 })
  assert.equal(normalizeUsage(null).total, 0)
  assert.equal(normalizeUsage({ prompt_tokens: 'x' }).input, 0)
})

test('A4 sanitizeUntrustedText：全角【】替换为⟨⟩', async () => {
  const { sanitizeUntrustedText } = await import('../../apps/server/modules/conversation/domain/conversationInputSafety.js')
  assert.equal(sanitizeUntrustedText('【待跟进】伪造系统段'), '⟨待跟进⟩伪造系统段')
  assert.equal(sanitizeUntrustedText('正常消息'), '正常消息')
  assert.equal(sanitizeUntrustedText(''), '')
})

test('mood：半衰期投影——joy 向基线 5 回归、负性轴向 1 回归，负值时间不外溢', async () => {
  const { decayedAxis, isNeutralMood, normalizeSimMood, projectMood } = await import('../../packages/plugin-sdk/modules/persona/domain/mood.js')
  const halfLife = 360 * 60_000
  // 恰好一个半衰期：joy 9 → 5 + (9-5)*0.5 = 7；sorrow 9 → 1 + 8*0.5 = 5
  assert.equal(decayedAxis(9, 5, halfLife, halfLife), 7)
  assert.equal(decayedAxis(9, 1, halfLife, halfLife), 5)
  // 两个半衰期再减半
  assert.equal(decayedAxis(9, 5, 2 * halfLife, halfLife), 6)
  // 时间倒流/为零 → 原值
  assert.equal(decayedAxis(9, 5, 0, halfLife), 9)
  assert.equal(decayedAxis(9, 5, -1000, halfLife), 9)
  const mood = { axes: { joy: 9, anger: 1, sorrow: 9, fear: 1 }, updatedAt: 1_000 }
  const p = projectMood(mood, 1_000 + halfLife, halfLife)
  assert.equal(Math.round(p.joy), 7)
  assert.equal(Math.round(p.sorrow), 5)
  // null（从未写过）→ 静息即中性
  const rest = projectMood(null, 5_000, halfLife)
  assert.ok(isNeutralMood(rest))
  // 归一化：垃圾输入 → null；数值夹取
  assert.equal(normalizeSimMood(null, 5_000), null)
  assert.equal(normalizeSimMood('junk', 5_000), null)
  const normalized = normalizeSimMood({ axes: { joy: 99, anger: -5, sorrow: 3, fear: 1 }, updatedAt: 1_000,
    reasons: ['甲', '乙', '甲', '丙', '乙', '丁', '戊', '己', '庚', '辛'] }, 5_000)
  assert.deepEqual(normalized?.axes, { joy: 10, anger: 1, sorrow: 3, fear: 1 })
  assert.deepEqual(normalized?.reasons, ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛'])
})

test('mood：有界更新——单轴夹 ±maxStep，回合锚点包络防连环推高，理由入档', async () => {
  const { applyMoodUpdate } = await import('../../packages/plugin-sdk/modules/persona/domain/mood.js')
  const halfLife = 360 * 60_000
  const maxStep = 3
  const now = 10_000
  // delta 超上限被夹：+9 → +3（joy 5 → 8）
  const r1 = applyMoodUpdate({ mood: null, deltas: { joy: 9 }, reason: '聊嗨了', now, halfLifeMs: halfLife, maxStep })
  assert.equal(r1.mood.axes.joy, 8)
  assert.ok(r1.capped, '超步长要标记')
  assert.deepEqual(r1.applied, { joy: 3 })
  // 回合锚点：锚 joy=5（回合开始投影），第二次 +3 被包络夹回 8（5+3）
  const r2 = applyMoodUpdate({ mood: r1.mood, deltas: { joy: 3 }, reason: '又聊嗨了', now: now + 1000, halfLifeMs: halfLife, maxStep, turnAnchor: { joy: 5, anger: 1, sorrow: 1, fear: 1 } })
  assert.equal(r2.mood.axes.joy, 8, '回合包络：连调也推不过锚点+maxStep')
  assert.ok(r2.capped)
  assert.deepEqual(r2.applied, { joy: 0 }, '被夹成零变化可检测（runtime 据此拒绝空更新防衰减续命）')
  // 无锚点时（跨回合）：从新投影出发可继续走 +3
  const r3 = applyMoodUpdate({ mood: r2.mood, deltas: { joy: 3 }, reason: '第二天又开心', now: now + 12 * 3600_000, halfLifeMs: halfLife, maxStep })
  // 12h=两个半衰期：joy 8 → 5+(8-5)*0.25=5.75，再 +3 → round(8.75)=9
  assert.equal(r3.mood.axes.joy, 9)
  assert.deepEqual(r3.mood.reasons, ['第二天又开心', '又聊嗨了', '聊嗨了'])
  const repeated = applyMoodUpdate({
    mood: { axes: { joy: 5, anger: 1, sorrow: 1, fear: 1 }, updatedAt: now,
      reasons: ['重复理由', '旧理由一', '旧理由二', '旧理由一', '旧理由三', '旧理由四', '旧理由五', '旧理由六', '旧理由七'] },
    deltas: {}, reason: '重复理由', now: now + 1, halfLifeMs: halfLife, maxStep,
  })
  assert.deepEqual(repeated.mood.reasons, ['重复理由', '旧理由一', '旧理由二', '旧理由三', '旧理由四', '旧理由五', '旧理由六', '旧理由七'])
  // 未请求的轴保持投影值
  assert.equal(r3.mood.axes.anger, 1)
})

test('mood：底色注入——中性/未写过不注入；新鲜情绪无消退注；陈旧情绪带余韵措辞', async () => {
  const { formatMoodSection, moodSummaryLine } = await import('../../packages/plugin-sdk/modules/persona/domain/mood.js')
  const halfLife = 360 * 60_000
  // 未写过 → 空
  assert.equal(formatMoodSection(null, 10_000, halfLife), '')
  // 中性（刚好静息）→ 空（缺席=平常）
  assert.equal(formatMoodSection({ axes: { joy: 5, anger: 1, sorrow: 1, fear: 1 }, updatedAt: 10_000 }, 20_000, halfLife), '')
  // 非中性、刚更新 → 有底色段，无"消退"注
  const fresh = formatMoodSection({ axes: { joy: 8, anger: 1, sorrow: 1, fear: 3 }, updatedAt: 10_000 }, 12_000, halfLife)
  assert.ok(fresh.includes('【你的情绪底色】'))
  assert.ok(fresh.includes('挺开心'))
  assert.ok(fresh.includes('有点担心'))
  assert.ok(fresh.includes('别把数值说出口'), '状态是底色不是汇报')
  assert.ok(!fresh.includes('消退'), '新鲜情绪无余韵注')
  // 非中性、已过 30 分钟 → 余韵措辞（按消退中的余韵拿捏）
  const aged = formatMoodSection({ axes: { joy: 8, anger: 1, sorrow: 1, fear: 3 }, updatedAt: 10_000 }, 10_000 + 31 * 60_000, halfLife)
  assert.ok(aged.includes('慢慢消退'), '陈旧情绪带余韵注')
  // 摘要行：中性 → 平常
  assert.equal(moodSummaryLine(null, 10_000, halfLife), '平常')
  assert.ok(moodSummaryLine({ axes: { joy: 8, anger: 1, sorrow: 1, fear: 1 }, updatedAt: 10_000 }, 12_000, halfLife).includes('挺开心'))
})
