import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"

const FIXTURE = `
// ==UserScript==
// @name         测试海豹扩展
// @author       tester
// @version      1.0.0
// ==/UserScript==
let ext = seal.ext.find('mini')
if (!ext) {
  ext = seal.ext.new('mini', 'tester', '1.0.0')
  seal.ext.register(ext)
}
ext.storageSet('counter', '41')
const cmd = seal.ext.newCmdItemInfo()
cmd.name = 'mini'
cmd.help = '.mini - 测试命令'
cmd.solve = (ctx, msg, cmdArgs) => {
  const [hope] = seal.vars.intGet(ctx, '希望')
  const next = hope + 1
  seal.vars.intSet(ctx, '希望', next)
  const roll = seal.format(ctx, '{d20}')
  seal.replyToSender(ctx, msg, 'roll=' + roll + ' hope=' + next + ' args=' + cmdArgs.args.join(',') + ' storage=' + ext.storageGet('counter'))
  return seal.ext.newCmdExecuteResult(true)
}
const cmdProxy = seal.ext.newCmdItemInfo()
cmdProxy.name = 'miniproxy'
cmdProxy.solve = (ctx, msg, cmdArgs) => {
  const proxied = seal.getCtxProxyFirst(ctx, cmdArgs)
  const [hope] = seal.vars.intGet(proxied, '希望')
  seal.replyToSender(ctx, msg, 'proxied hope=' + hope)
  return seal.ext.newCmdExecuteResult(true)
}
ext.cmdMap['mini'] = cmd
ext.cmdMap['miniproxy'] = cmdProxy
console.log('fixture loaded')
`

function tmpStatePath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "seal-ext-")), "state.json")
}

test("海豹扩展识别与元数据提取", async () => {
  const { looksLikeSealExtensionSource, extractUserScriptMeta } = await import("./helpers/runtime/SealExtRuntime.js")
  assert.equal(looksLikeSealExtensionSource(FIXTURE), true)
  assert.equal(looksLikeSealExtensionSource("module.exports = { commands: [] }"), false)
  const meta = extractUserScriptMeta(FIXTURE)
  assert.equal(meta.name, "测试海豹扩展")
  assert.equal(meta.author, "tester")
})

test("沙箱运行：命令注册、vars 读写、format 掷骰、storage 持久、代骰代理", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const statePath = tmpStatePath()
  const cardStore = { "g1:u1:希望": 5, "g1:u2:希望": 9 }  // 模拟 varsAdapter
  const runtime = new SealExtRuntime({
    packId: "mini",
    statePath,
    varsAdapter: {
      get: (group, userId, name) => {
        const raw = cardStore[`${group}:${userId}:${name}`]
        return raw === undefined ? [0, false] : [raw, true]
      },
      set: (group, userId, name, value) => {
        cardStore[`${group}:${userId}:${name}`] = value
        return true
      }
    }
  })
  const runResult = runtime.run(FIXTURE)
  assert.deepEqual(runResult.extensions, ["mini"])
  assert.deepEqual(runResult.commands.map(c => c.name).sort(), ["mini", "miniproxy"])
  assert.ok(runtime.logs.some(line => line.includes("fixture loaded")), "console.log 被捕获")
  assert.ok(JSON.parse(fs.readFileSync(statePath, "utf-8"))["mini:counter"] === "41", "storage 落盘")

  const dispatch = await runtime.dispatch("mini", {
    userId: "u1", userName: "阿明", groupId: "g1",
    args: ["+2", "检定"], rawArgs: "+2 检定"
  })
  assert.equal(dispatch.matched, true)
  assert.equal(dispatch.replies.length, 1)
  const text = dispatch.replies[0].text
  assert.match(text, /roll=\d+/)
  assert.match(text, /hope=6/)
  assert.match(text, /args=\+2,检定/)
  assert.match(text, /storage=41/)

  // 代骰代理：代理到 u2 后读取 u2 的希望值
  const proxy = await runtime.dispatch("miniproxy", {
    userId: "u1", userName: "阿明", groupId: "g1",
    at: [{ userId: "u2" }]
  })
  assert.match(proxy.replies[0].text, /proxied hope=9/)
  assert.ok(!proxy.error)
  fs.rmSync(path.dirname(statePath), { recursive: true, force: true })
})

test("沙箱安全：无 require/fs，脚本崩了不伤宿主", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const runtime = new SealExtRuntime({ packId: "evil", statePath: tmpStatePath() })
  assert.throws(() => runtime.run("require('fs')"), /require is not defined/)
  assert.throws(() => runtime.run("process.exit(1)"), /process is not defined/)
  const runtime2 = new SealExtRuntime({ packId: "crash", statePath: tmpStatePath() })
  const badCmd = seal => {}
  const runResult = runtime2.run(`
    let ext = seal.ext.new('crash', 'x', '1')
    seal.ext.register(ext)
    const cmd = seal.ext.newCmdItemInfo()
    cmd.name = 'boom'
    cmd.solve = () => { throw new Error('爆炸') }
    ext.cmdMap['boom'] = cmd
  `)
  assert.equal(runResult.commands.length, 1)
  const result = await runtime2.dispatch("boom", { userId: "u", groupId: "g" })
  assert.equal(result.matched, true)
  assert.match(result.error, /爆炸/)
})

test("群名片模板：变量渲染 + set_group_card 调用 + 无群权限静默", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const runtime = new SealExtRuntime({ packId: "cardtest", statePath: tmpStatePath() })
  const cardStore = { "g1:u1:希望": 3, "g1:u1:希望上限": 6 }
  runtime.varsAdapter = {
    get: (g, u, n) => { const raw = cardStore[`${g}:${u}:${n}`]; return raw === undefined ? [0, false] : [raw, true] },
    set: () => true
  }
  const calls = []
  const fakeBot = { sendApi: async (api, params) => { calls.push({ api, params }); return { retcode: 0 } } }
  const event = { group_id: 888, user_id: 111, bot: fakeBot }
  const ctx = runtime.makeContext({ event, userId: "u1", name: "阿明", groupId: "g1" })
  runtime.applyGroupCardByTemplate(ctx, "{$t玩家_RAW} 希望{希望}/{希望上限}")
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(calls.length, 1, "set_group_card 被调用")
  assert.equal(calls[0].api, "set_group_card")
  assert.equal(calls[0].params.group_id, 888)
  assert.equal(calls[0].params.card, "阿明 希望3/6")
  // 私聊上下文直接跳过
  const privateCtx = runtime.makeContext({ userId: "u1", groupId: "" })
  assert.equal(runtime.applyGroupCardByTemplate(privateCtx, "x"), false)
  assert.equal(calls.length, 1)
})

test("真实 Daggerheart 扩展可加载并注册全部命令", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const source = fs.readFileSync(new URL("../docs/dice-rules/examples/daggerheart-seal-ext.js", import.meta.url), "utf-8")
  const runtime = new SealExtRuntime({ packId: "daggerheart", statePath: tmpStatePath() })
  const runResult = runtime.run(source)
  const names = runResult.commands.map(c => c.name).sort()
  assert.deepEqual(names, ["cook", "dd", "ddr", "dh", "dhalias", "gm", "gmfearupdate", "test"])
  // 分发 .dd（无 .st 数据也能出结果）
  const dispatch = await runtime.dispatch("dd", { userId: "u1", userName: "阿明", groupId: "g1", args: [], rawArgs: "" })
  assert.equal(dispatch.matched, true)
  assert.ok(dispatch.replies.length >= 1)
  assert.match(dispatch.replies[0].text, /希望骰|恐惧骰/)
  // 固定 12/12 触发关键成功的属性更新路径（群名片 API 现已真实现，不再降级）
  const critical = await runtime.dispatch("test", { userId: "u1", userName: "阿明", groupId: "g1", args: ["12", "12"], rawArgs: "12 12" })
  assert.match(critical.replies[0].text, /关键成功|总点数/)
  assert.equal(runtime.unsupportedCalls.length, 0, "调用的 API 均已支持")
})

test("海豹约定:命令后跟 help/帮助 直接显示帮助,不进入 solve", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const statePath = tmpStatePath()
  const runtime = new SealExtRuntime({ packId: "helpconv", statePath })
  runtime.run(`
    let ext = seal.ext.find('helpconv')
    if (!ext) {
      ext = seal.ext.new('helpconv', 'tester', '1.0.0')
      seal.ext.register(ext)
    }
    const cmd = seal.ext.newCmdItemInfo()
    cmd.name = 'dd'
    cmd.help = '.dd [n/m] 检定 // 二元骰'
    cmd.solve = function (ctx, msg) { seal.replyToSender(ctx, msg, 'ROLLED'); return seal.ext.newCmdExecuteResult() }
    ext.cmdMap['dd'] = cmd
  `)
  const withHelp = await runtime.dispatch("dd", { args: ["help"], rawArgs: "help", userId: "u1", groupId: "g1" })
  assert.equal(withHelp.matched, true)
  assert.equal(withHelp.showHelp, true, ".dd help 应显示帮助")
  assert.deepEqual(withHelp.replies, [], "help 不进入 solve(无掷骰回复)")
  const withChinese = await runtime.dispatch("dd", { args: ["帮助"], rawArgs: "帮助", userId: "u1", groupId: "g1" })
  assert.equal(withChinese.showHelp, true, ".dd 帮助 同样显示帮助")
  // 正常参数仍进 solve
  const rolled = await runtime.dispatch("dd", { args: ["12/20"], rawArgs: "12/20", userId: "u1", groupId: "g1" })
  assert.equal(rolled.showHelp, false, "正常参数不触发帮助")
  assert.equal(rolled.matched, true)
  assert.ok(rolled.replies.some(reply => String(reply.text || "").includes("ROLLED")), "正常参数应进入 solve 掷骰")
})

test("名片模板记忆:.dd 应用后 .st 变更可按记忆重渲染", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const statePath = tmpStatePath()
  const runtime = new SealExtRuntime({ packId: "cardmem", statePath })
  runtime.run(`
    let ext = seal.ext.find('cardmem')
    if (!ext) { ext = seal.ext.new('cardmem', 't', '1'); seal.ext.register(ext) }
    const cmd = seal.ext.newCmdItemInfo()
    cmd.name = 'roll'
    cmd.solve = function (ctx, msg) {
      seal.vars.intSet(ctx, '希望', 2)
      seal.applyPlayerGroupCardByTemplate(ctx, '{$t玩家_RAW} 希望{希望}/{希望上限}')
      seal.replyToSender(ctx, msg, 'rolled')
      return seal.ext.newCmdExecuteResult()
    }
    ext.cmdMap['roll'] = cmd
  `)
  const calls = []
  const event = { group_id: 777, user_id: 42, bot: { sendApi: async (action, params) => { calls.push({ action, params }); return { status: "ok", retcode: 0 } } } }
  const rolled = await runtime.dispatch("roll", { event, userId: "42", userName: "测试员", groupId: "777", args: [], rawArgs: "" })
  assert.equal(rolled.matched, true)
  assert.equal(calls.length, 1, ".roll 应用名片发出 set_group_card")
  assert.match(calls[0].params.card, /希望2\/\{希望上限\}/)
  // .st 变更后按记忆重渲染:上限变为 6
  runtime.varsAdapter = { get: (g, u, n) => n === "希望" ? [2, true] : n === "希望上限" ? [6, true] : [0, false], set: () => true }
  const refreshed = runtime.refreshCardFromMemory(event, "42")
  assert.equal(refreshed, true, "记忆模板重渲染成功")
  assert.equal(calls.length, 2)
  assert.match(calls[1].params.card, /希望2\/6/, "新数值进入名片")
  // 无记忆用户返回 false
  assert.equal(runtime.refreshCardFromMemory(event, "999"), false)
})

test("setConfig 收割:newTemplate JSON 声明的规则键进 ruleRegistry", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const runtime = new SealExtRuntime({ packId: "setcfg", statePath: tmpStatePath() })
  runtime.run(`
    let ext = seal.ext.find('setcfg')
    if (!ext) { ext = seal.ext.new('setcfg', 't', '1'); seal.ext.register(ext) }
    seal.gameSystem.newTemplate(JSON.stringify({
      name: 'daggerheart',
      setConfig: {
        diceSides: 20,
        enableTip: '已切换至20面骰',
        keys: ['daggerheart', 'dh', '匕首心']
      }
    }))
  `)
  assert.equal(runtime.ruleRegistry.length, 1)
  assert.deepEqual(runtime.ruleRegistry[0].keys, ["daggerheart", "dh", "匕首心"])
  assert.equal(runtime.ruleRegistry[0].diceSides, 20)
  assert.equal(runtime.ruleRegistry[0].enableTip, "已切换至20面骰")
})

test("兼容性审计:API 使用提取与分类(支持/降级/未实现)", async () => {
  const { SealExtRuntime } = await import("./helpers/runtime/SealExtRuntime.js")
  const runtime = new SealExtRuntime({ packId: "audit", statePath: tmpStatePath() })
  const source = `
    seal.replyToSender(ctx, msg, 'hi')
    seal.vars.intGet(ctx, '希望')
    seal.vars.intSet(ctx, '希望', 5)
    seal.format(ctx, '{d20}')
    seal.ext.newCmdItemInfo()
    seal.replyToChannel(ctx, msg, 'ch')
    seal.deck.draw(ctx, '牌堆')
    seal.someFutureApi(ctx)
  `
  const audit = runtime.auditApiUsage(source)
  assert.equal(audit.total, 8)
  assert.ok(audit.supported.includes("seal.replyToSender"))
  assert.ok(audit.supported.includes("seal.vars.intGet"))
  assert.ok(audit.degraded.some(d => d.startsWith("seal.replyToChannel")))
  assert.ok(audit.degraded.some(d => d.startsWith("seal.deck")))
  assert.ok(audit.missing.includes("seal.someFutureApi"))
  // 匕首心实际用量全兼容
  const daggerSource = `
    seal.ext.newCmdExecuteResult(); seal.replyToSender(); seal.vars.intGet()
    seal.ext.newCmdItemInfo(); seal.format(); seal.vars.intSet()
    seal.getCtxProxyFirst(); seal.vars.strSet(); seal.gameSystem.newTemplate()
    seal.ext.register(); seal.ext.new(); seal.ext.find(); seal.applyPlayerGroupCardByTemplate()
  `
  const daggerAudit = runtime.auditApiUsage(daggerSource)
  assert.equal(daggerAudit.missing.length, 0, "匕首心包API全部已实现")
  assert.equal(daggerAudit.degraded.length, 0)
})
