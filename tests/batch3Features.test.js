// 第三批功能单测:注意力漂移(钩子检测+提示+格式化) / 记忆纠错闭环
// apps 模块依赖 Yunzai 全局类,按家规在测试体内垫桩后动态 import
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { detectAttentionHook, updateGroupTopic, resetGroupContextStateForTests } from "../dist/backend/modules/conversation/application/groupContextState.js"

beforeEach(() => resetGroupContextStateForTests())

// ── 注意力漂移 ──

test("detectAttentionHook:新词+爆发命中,旧词/单次提及不命中", () => {
  updateGroupTopic({ groupId: "g1", text: "聊聊新梗的事" })
  updateGroupTopic({ groupId: "g1", text: "新梗真的假的" })
  const hook = detectAttentionHook({ groupId: "g1" })
  assert.ok(hook && hook.count >= 2, `新词爆发应命中:${JSON.stringify(hook)}`)

  // 首现超出窗口(老话题)不命中:拨 now 到窗口之后
  updateGroupTopic({ groupId: "g2", text: "旧话题聊过很多次" })
  updateGroupTopic({ groupId: "g2", text: "旧话题继续" })
  assert.equal(detectAttentionHook({ groupId: "g2", windowMs: 60_000, now: Date.now() + 120_000 }), null)

  // 只提过一次的不算爆发
  updateGroupTopic({ groupId: "g3", text: "提一次的词" })
  assert.equal(detectAttentionHook({ groupId: "g3", minCount: 2 }), null)
})

test("formatAttentionHint:三档措辞与空钩子", async () => {
  globalThis.plugin ||= class {}
  globalThis.logger ||= { info() {}, warn() {}, error() {}, mark() {} }
  const { formatAttentionHint } = await import("./helpers/runtime/timingGate.js")
  const hook = { word: "新梗", count: 3 }
  assert.ok(formatAttentionHint(hook, "subtle").includes("可以留意"))
  assert.ok(formatAttentionHint(hook, "normal").includes("更容易被它吸引"))
  assert.ok(formatAttentionHint(hook, "strong").includes("更倾向于插话"))
  assert.ok(formatAttentionHint(hook).includes("「新梗」"))
  assert.ok(formatAttentionHint(hook).includes("3 次"))
  assert.equal(formatAttentionHint(null, "normal"), "")
})

// ── 记忆纠错闭环 ──


test("resolveTalkValue:按群覆盖兼容数组(锅巴表单)与对象(手写 yaml)两种形态", async () => {
  globalThis.plugin ||= class {}
  globalThis.logger ||= { info() {}, warn() {}, error() {}, mark() {} }
  const { default: init } = await import("./helpers/runtime/smartDynamics.js").catch(() => ({}))
  const mod = await import("./helpers/runtime/smartDynamics.js")
  assert.equal(typeof mod.resolveTalkValue, "function", "smartDynamics 应导出 resolveTalkValue")
  const host = config => ({ config })
  // 数组形态
  const arrayHost = host({ smartTrigger: { talkValue: 0.07, groupTalkValues: [{ group: "111", value: 0.5 }] } })
  assert.ok(Math.abs(mod.resolveTalkValue(arrayHost, "111") - 0.5) < 1e-9, "数组形态按群覆盖生效")
  assert.equal(mod.resolveTalkValue(arrayHost, "222"), 0.07, "未覆盖群回落默认")
  // 对象形态(向后兼容)
  const mapHost = host({ smartTrigger: { talkValue: 0.07, groupTalkValues: { "111": 0.3 } } })
  assert.ok(Math.abs(mod.resolveTalkValue(mapHost, "111") - 0.3) < 1e-9, "对象形态向后兼容")
  // 钳上限
  const clampHost = host({ smartTrigger: { groupTalkValues: [{ group: "111", value: 5 }] } })
  assert.equal(mod.resolveTalkValue(clampHost, "111"), 1)
})
