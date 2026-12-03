import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { createConfigRepository } from "../dist/backend/modules/config/infrastructure/configRepository.js"
import * as providers from "../dist/backend/modules/config/domain/aiProviderConfig.js"

function makeTmpProject() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "guoba-provider-roundtrip-"))
  const configDir = path.join(cwd, "plugins/shiloh-plugin/config")
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, "message.yaml"), [
    "pluginSettings:",
    "  imageGenerationAiConfig:",
    "    providers:",
    "      - name: krill",
    "        apiUrl: https://api.krill-ai.net/v1",
    "        model: gpt-image-2",
    "        apiKey: nb-key",
    "        priority: 4",
    "        autoResolve: true",
    "      - name: grok",
    "        apiUrl: https://www.souimagery.fun/v1/images/generations",
    "        model: grok-imagine",
    "        apiKey: sk-key",
    "        priority: 2",
    "        autoResolve: false"
  ].join("\n"))
  return cwd
}

async function withTmpProject(fn) {
  const cwd = makeTmpProject()
  try {
    const writer = createConfigRepository({ file: path.join(cwd, "plugins/shiloh-plugin/config/message.yaml") })
    return await fn({ writer, providers })
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

test("有效载荷:两行都保留,优先级与 autoResolve 原样落盘", async t => {
  await withTmpProject(async ({ writer, providers }) => {
    const payload = providers.normalizeAiProviderUpdates({
      "imageGenerationAiConfig.providers": [
        { name: "krill", apiUrl: "https://api.krill-ai.net/v1", autoResolve: true, model: "gpt-image-2", apiKey: "nb-key", priority: 4 },
        { name: "grok", apiUrl: "https://www.souimagery.fun/v1/images/generations", autoResolve: false, model: "grok-imagine", apiKey: "sk-key", priority: 2 }
      ]
    })
    writer.updateFlat(payload)
    const cfg = writer.read().settings.imageGenerationAiConfig
    assert.equal(cfg.providers.length, 2)
    assert.deepEqual(cfg.providers.map(item => item.priority).sort(), [2, 4])
    assert.equal(cfg.providers.find(item => item.name === "krill").autoResolve, true)
    assert.equal(cfg.providers.find(item => item.name === "grok").autoResolve, false)
    // 扁平字段同步到最高优先级(grok, priority 2)
    assert.equal(cfg.imageGenerationPriority, 2)
    assert.equal(cfg.imageGenerationApiModel, "grok-imagine")
  })
})

test("空载荷不再抹掉已保存渠道:undefined / 空数组 / 全空行一律保留原状", async t => {
  for (const emptyValue of [undefined, [], [{}], [{ name: "" }]]) {
    await withTmpProject(async ({ writer, providers }) => {
      const payload = providers.normalizeAiProviderUpdates({
        "imageGenerationAiConfig.providers": emptyValue,
        "chatAiConfig.chatReasoningEffort": "low"
      })
      writer.updateFlat(payload)
      const cfg = writer.read().settings.imageGenerationAiConfig
      assert.equal(cfg.providers?.length, 2, `载荷 ${JSON.stringify(emptyValue)} 不应清空渠道`)
      assert.equal(cfg.providers[0].priority, 4)
      assert.equal(writer.read().settings.chatAiConfig.chatReasoningEffort, "low", "其余字段正常写入")
    })
  }
})

test("applyFlatUpdates 直接防御:undefined/null 值不落盘", async t => {
  await withTmpProject(async ({ writer }) => {
    writer.updateFlat({ "imageGenerationAiConfig.providers": undefined, "imageGenerationAiConfig.name": null })
    const cfg = writer.read().settings.imageGenerationAiConfig
    assert.equal(cfg.providers.length, 2)
    assert.equal(cfg.name, undefined)
  })
})

test("面板默认值迁移:legacy 扁平单渠道转 providers 后 priority 不丢", async t => {
  await withTmpProject(async ({ writer, providers }) => {
    const settings = writer.read().settings
    // 模拟 imageEditAiConfig 只有扁平字段(服务器现状),读面板时迁移
    settings.imageEditAiConfig = {
      imageEditApiUrl: "https://www.souimagery.fun/v1/images/generations",
      imageEditApiModel: "grok-imagine-image-quality",
      imageEditApiKey: "sk-key",
      imageEditPriority: 3
    }
    const migrated = providers.withAiProviderPanelDefaults(settings)
    const rows = migrated.imageEditAiConfig.providers
    assert.equal(rows.length, 1)
    assert.equal(rows[0].priority, 3, "扁平字段里的优先级迁移时不重置为 1")
  })
})
