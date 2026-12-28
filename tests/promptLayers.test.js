import test from "node:test"
import { readPluginSources, readSource } from "./helpers/pluginSources.js"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  CHAT_PROMPT_LAYERS,
  FULL_PROMPT_LAYERS,
  applyPromptLayerProfile,
  resolvePromptLayerProfile
} from "../dist/backend/modules/conversation/domain/promptLayers.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("casual chat without any task signal gets the chat-only layer set", () => {
  const profile = resolvePromptLayerProfile({
    responseKind: "chat",
    modelIntent: "",
    requiredToolNames: [],
    hasImages: false,
    hasVideos: false
  })
  assert.equal(profile.profile, "chat")
  assert.equal(profile.reason, "casual")
  assert.deepEqual(profile.layers, CHAT_PROMPT_LAYERS)
  for (const layer of ["workflow", "knowledge", "personProfile", "narrativeWriting", "globalStyle"]) {
    assert.ok(!CHAT_PROMPT_LAYERS.includes(layer), `闲聊不应带 ${layer}`)
  }
})

test("task signals promote the full layer set", () => {
  for (const overrides of [
    { modelIntent: "search" },
    { modelIntent: "image_edit" },
    { responseKind: "knowledge" },
    { requiredToolNames: ["bananaTool"] },
    { hasImages: true },
    { hasVideos: true }
  ]) {
    const profile = resolvePromptLayerProfile({ responseKind: "chat", ...overrides })
    assert.equal(profile.profile, "task", JSON.stringify(overrides))
    assert.deepEqual(profile.layers, FULL_PROMPT_LAYERS)
  }
  // chat/noise 意图不视为任务信号
  assert.equal(resolvePromptLayerProfile({ modelIntent: "chat" }).profile, "chat")
  assert.equal(resolvePromptLayerProfile({ modelIntent: "noise" }).profile, "chat")
})

test("apply keeps declared order and reports omitted layers", () => {
  const profile = resolvePromptLayerProfile({})
  const result = applyPromptLayerProfile(profile, {
    identityBindings: "A",
    emotion: "B",
    knowledge: "C",
    personProfile: "D"
  })
  assert.equal(result.prompt, "A\nB")
  assert.deepEqual(result.omitted, ["knowledge", "personProfile"])
})

test("handleTool resolves the layer profile before assembling prompts", () => {
  const src = readSource("apps/server/modules/tools/infrastructure/chatTurn.ts") // 主链路已迁 lib(P 重构)
  // 层拼装已迁入 apps/server/modules/conversation/infrastructure/turnPromptComposer.ts;主链路改为调用 composeTurnPromptLayers
  const composerSrc = readSource("apps/server/modules/conversation/infrastructure/turnPromptComposer.ts")
  const intentPos = src.indexOf("modelIntentDecision = await intentPromise")
  const profilePos = src.indexOf("session.promptLayerProfile = resolvePromptLayerProfile")
  const composePos = src.indexOf("await composeTurnPromptLayers({")
  assert.ok(intentPos > 0 && profilePos > intentPos && composePos > profilePos, "意图判定必须先于分层画像，分层画像先于组装")
  assert.ok(composerSrc.includes("applyPromptLayerProfile(profile, layerMap)"), "组装器内按画像裁剪层")
  // Ordinary chat skips the brief while ambiguous chat reuses it; the compiled
  // turn tests exercise both paths instead of matching source formatting.
  assert.ok(!src.includes("runShadowIntent"), "影子意图已随 P4 转正移除，不再有并行模型调用")
})

test("model image intent outranks conflicting regex routing", () => {
  // 图像路由条件已迁入 apps/server/modules/conversation/application/routeDecision.ts(规则表)
  const routeSrc = readSource("apps/server/modules/conversation/application/routeDecision.ts")
  assert.ok(
    routeSrc.includes("ctx.images?.length && (isImageAnalysisRequest(ctx.intentText) || ctx.modelIntent === \"image_analysis\")"),
    "识图路由：模型意图路径也要求有图，正则路径并入同一条件"
  )
  assert.ok(
    routeSrc.includes("ctx.images?.length && (isImageCompositionEditRequest(ctx.intentText) || ctx.modelIntent === \"image_edit\")"),
    "改图路由同上"
  )
  assert.ok(
    routeSrc.includes("!(ctx.modelIntent === \"image_edit\" || ctx.modelIntent === \"image_analysis\")"),
    "高置信改图/识图时生图正则不得抢路由(原 modelImageIntentConflictsGeneration 的内联等价)"
  )
  assert.ok(
    routeSrc.includes("ctx.session?.recentImageContinuation?.image && ctx.modelIntent !== \"image_analysis\""),
    "成图续改不得抢走识图意图"
  )
})


test('member and recall context survives a missing model decision even without an enabled tool', () => {
 for (const input of [{needsMemberContext:true},{needsMemoryContext:true}]) {
  const profile=resolvePromptLayerProfile(input)
  assert.equal(profile.profile,'task')
  assert.ok(profile.layers.includes('memberLookup'))
  assert.ok(profile.layers.includes('groupKnowledge'))
  assert.ok(profile.layers.includes('memory'))
 }
})
