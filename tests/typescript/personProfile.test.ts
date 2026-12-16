import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePersonProfilePatches, buildPersonProfileExtractPrompt, formatPersonProfile } from '../../src/modules/simulation/domain/personProfile.js'
import { crossGroupHint, effectiveAffinityScore, formatAffinitySection } from '../../src/modules/simulation/domain/simMemory.js'

test('解析提取输出：严格 JSON 数组，容忍包裹与脏数据', () => {
  const raw = '```json\n[{"userId":"10001","name":"小鱼","interests":["明日方舟","猫"],"taboos":["别叫我全名"]},{"userId":"bad","name":"x"},{"userId":"10002","interests":[]},{"name":"无id"}]\n```'
  const patches = parsePersonProfilePatches(raw)
  assert.equal(patches.length, 1, '只留有实际内容且 id 合法的')
  const [patch] = patches
  assert.equal(patch?.userId, '10001')
  assert.equal(patch?.name, '小鱼')
  assert.deepEqual(patch?.interests, ['明日方舟', '猫'])
  assert.deepEqual(patch?.taboos, ['别叫我全名'])
  assert.deepEqual(parsePersonProfilePatches('不是JSON'), [])
  assert.deepEqual(parsePersonProfilePatches('{"userId":"1"}'), [], '对象而非数组不收')
})

test('提取提示词：明确排除情境性内容（隐私红线）', () => {
  const { system } = buildPersonProfileExtractPrompt([{ name: 'a', text: 'b' }])
  assert.match(system, /身份级/)
  assert.match(system, /不收/)
  assert.match(system, /情感倾诉/)
  assert.match(system, /角色扮演/)
  assert.match(system, /宁缺毋滥/)
})

test('注入格式：空档案空串，完整档案一行紧凑', () => {
  assert.equal(formatPersonProfile(undefined, '某人'), '')
  assert.equal(formatPersonProfile({ interests: [], taboos: [] }, '某人'), '')
  const line = formatPersonProfile({ name: '小鱼', interests: ['明日方舟', '猫'], taboos: ['别叫全名'] }, '小鱼(10001)')
  assert.match(line, /称呼「小鱼」/)
  assert.match(line, /明日方舟、猫/)
  assert.match(line, /雷点：别叫全名/)
})

test('好感分层：有效分=群60%+全局40%；跨群熟秘标注阈值', () => {
  // 群 50 全局 80 → 有效 62（别群熟人在这群也有底子）
  assert.equal(effectiveAffinityScore(50, 80), 62)
  // 群 80 全局 50 → 有效 68（本群热络占主导但不到满额）
  assert.equal(effectiveAffinityScore(80, 50), 68)
  // 无全局数据 → 群分原样
  assert.equal(effectiveAffinityScore(75, undefined), 75)
  // 跨群标注：全局高出 ≥10 分才提示
  assert.match(crossGroupHint(50, 80), /别的群/)
  assert.equal(crossGroupHint(50, 58), '')
  assert.equal(crossGroupHint(80, 50), '')
  // 注入段：排序按有效分，显示有效分与标注
  const affinity = {
    '1001': { score: 50, updatedAt: 0, today: '', todayDelta: 0, reasons: [] },
    '1002': { score: 55, updatedAt: 0, today: '', todayDelta: 0, reasons: [] }
  }
  const section = formatAffinitySection(affinity, [], id => `友${id}`, 8, undefined, { '1001': 80 })
  assert.ok(section.includes('好感 62'), '1001 有效分 62')
  assert.ok(section.includes('在别的群和你更熟'), '跨群标注')
  assert.ok(section.indexOf('友1001') < section.indexOf('友1002'), '排序按有效分（1001=62 > 1002=55）')
})

test('档案扩展字段：traits/facts 解析、注入与提示词', () => {
  const patches = parsePersonProfilePatches('[{"userId":"10001","traits":["爱玩梗","技术宅"],"facts":["养了两只猫"]}]')
  assert.equal(patches.length, 1)
  assert.deepEqual(patches[0]?.traits, ['爱玩梗', '技术宅'])
  assert.deepEqual(patches[0]?.facts, ['养了两只猫'])
  const line = formatPersonProfile({ name: '小鱼', interests: ['明日方舟'], taboos: [], traits: ['爱玩梗'], facts: ['养了两只猫'] }, '小鱼')
  assert.match(line, /爱玩梗/)
  assert.match(line, /养了两只猫/)
  const { system } = buildPersonProfileExtractPrompt([])
  assert.match(system, /traits/)
  assert.match(system, /facts/)
})
