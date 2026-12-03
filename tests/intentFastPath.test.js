import test from "node:test"
import { readPluginSources, readSource } from "./helpers/pluginSources.js"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { shouldSkipIntentModel, shouldSampleSkippedIntent } from "../dist/backend/modules/conversation/domain/intentFastPath.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("plain casual chatter skips the intent model", () => {
  assert.equal(shouldSkipIntentModel({ text: "哈哈哈今天好累哦" }), true)
  assert.equal(shouldSkipIntentModel({ text: "刚吃完饭，好撑" }), true)
})

test("any tool signal keeps the classifier in the path", () => {
  assert.equal(shouldSkipIntentModel({ text: "帮我画一张猫猫的图" }), false, "显式工具意图")
  assert.equal(shouldSkipIntentModel({ text: "帮我搜一下今天的新闻" }), false, "显式搜索")
  assert.equal(shouldSkipIntentModel({ text: "现在几点了" }), false, "实时信息")
  assert.equal(shouldSkipIntentModel({ text: "随便聊聊", toolCandidates: ["searchInformationTool"] }), false, "正则工具候选")
  assert.equal(shouldSkipIntentModel({ text: "看看这张图", hasImages: true }), false, "带图")
  assert.equal(shouldSkipIntentModel({ text: "看看这个视频", hasVideos: true }), false, "带视频")
})

test("non-casual text keeps the classifier in the path", () => {
  assert.equal(shouldSkipIntentModel({ text: "为什么天空是蓝色的" }), false, "疑问句")
  assert.equal(shouldSkipIntentModel({ text: "这个报错是怎么回事啊，我配置了好久都没搞定，一直红灯" }), false, "超长文本")
  assert.equal(shouldSkipIntentModel({ text: "" }), false, "空文本走原逻辑")
})

test("skipped turns sample shadow verification at a bounded rate", () => {
  assert.equal(shouldSampleSkippedIntent(0), false, "0% 永不抽样")
  assert.equal(shouldSampleSkippedIntent(1), true, "100% 必抽样")
  assert.equal(shouldSampleSkippedIntent("not-a-number"), false, "非法值按 0 处理不抛错")
  assert.equal(shouldSampleSkippedIntent(0.1, () => 0.09), true)
  assert.equal(shouldSampleSkippedIntent(0.1, () => 0.1), false)
  assert.equal(shouldSampleSkippedIntent(-1, () => 0), false)
  assert.equal(shouldSampleSkippedIntent(2, () => 0.99), true)
})

test("handleTool keeps the fast path and its prompt layer budget", () => {
  const src = readSource("src/modules/tools/infrastructure/chatTurn.ts") // 主链路已迁 lib(P 重构)
  // 闲聊快路的层裁剪已迁入 src/modules/conversation/infrastructure/turnPromptComposer.ts(提示词组装重构)
  const composerSrc = readSource("src/modules/conversation/infrastructure/turnPromptComposer.ts")
  assert.ok(src.includes("let skipIntentModel = shouldSkipIntentModel({"), "快路判定接入")
  assert.ok(src.includes('turnTrace.setIntent("chat", null, "fast_path_skip")'), "快路来源写入 trace")
  // Optional shadow evaluation is verified behaviorally in intentShadow.test.js;
  // its background result must never become the primary turn decision.
  // 闲聊快路径的层计算裁剪(在 composer 内按回合画像判定)
  assert.ok(composerSrc.includes("const chatFastPath = profile?.profile === \"chat\""), "层计算按画像裁剪")
  assert.ok(composerSrc.includes("!knowledgeSearcher || !rawMessageText || chatFastPath"), "知识库检索跳过")
  assert.ok(composerSrc.includes("chatFastPath || !globalStyleLearnerManager\n    ? null\n    : globalStyleLearnerManager.buildRelevantPrompt"), "语义风格检索跳过")
})
