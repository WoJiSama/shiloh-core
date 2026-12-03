import test from "node:test"
import assert from "node:assert/strict"
import {
  DICE_COMMAND_RULES,
  matchDiceCommand,
  normalizeDiceCommandText,
  stripDiceCommand
} from "../dist/backend/modules/dice/infrastructure/diceCommandPolicy.js"

function route(message) {
  return DICE_COMMAND_RULES.find(rule => new RegExp(rule.reg).test(message))?.fnc || null
}

test("dice commands accept ASCII or Chinese periods and optional argument spaces", () => {
  const cases = [
    [".ra力量", "seaCocCheck"],
    [".ra 力量", "seaCocCheck"],
    ["。ra力量", "seaCocCheck"],
    ["。ra 力量", "seaCocCheck"],
    [".rc敏捷", "check"],
    ["。sc1/1d6 60", "sanCheck"],
    ["。st力量60", "st"],
    [".pcnew 调查员", "pc"],
    [".nn希洛", "nn"],
    [".setcoc1", "setCoc"],
    [".r1d100", "roll"],
    ["。r 1d100", "roll"],
    [".rab斗殴60", "seaCocCheck"],
    [".rab#3 今天开团 60", "seaCocCheck"],
    [".ra#3 今天开团 60", "seaCocCheck"],
    [".rah#2 侦查 60", "seaCocCheck"],
    [".ra b 侦查 60", "seaCocCheck"],
    [".rah侦查60", "seaCocCheck"],
    [".ra+1力量", "numberedCheck"],
    ["。ra-1 力量", "numberedCheck"],
    [".helpra", "help"],
    [".boton", "botControl"],
    [".replyoff", "replyControl"],
    [".send内容", "sendToMaster"],
    [".find克苏鲁", "findEntry"],
    [".setd20", "setDiceOption"],
    ["。setdnd", "setDiceOption"],
    [".snon", "sn"],
    [".lognew团录", "logNew"],
    [".log off 至死方休", "logStop"],
    [".log end 至死方休", "logEnd"],
    [".log结束并导出", "logEnd"],
    [".ri+3", "initiativeRoll"],
    [".initlist", "initiative"],
    [".rsr甲 乙", "rsr"],
    [".ww10", "ww"],
    [".dx10c8", "dx"],
    [".ek1d100", "ek"],
    [".bp1理由", "bonusRoll"],
    [".pp2理由", "penaltyRoll"],
    [".rav斗殴60", "opposed"],
    [".rb斗殴60", "bonusCheck"],
    [".rp斗殴60", "penaltyCheck"],
    [".rh侦查60", "hiddenCheck"],
    [".en侦查60", "enCheck"],
    [".coc5", "coc"],
    [".dnd5", "dnd"],
    [".cast1", "dndUtility"],
    [".namednd5", "nameDnd"],
    [".db120 100", "db"],
    [".nnAlice", "nn"],
    [".骰规则导入", "manageDiceRules"],
    ["。骰规则 启用 fate-lite", "manageDiceRules"]
  ]

  for (const [message, expected] of cases) {
    assert.equal(route(message), expected, message)
  }
})

test("dice command routing keeps short commands from consuming unrelated text", () => {
  for (const message of [".rabc", ".random", ".science", ".string", "普通。ra力量", "第二个方案"]) {
    assert.equal(route(message), null, message)
  }
  assert.equal(route(".ra"), "seaCocCheck")
  assert.equal(route(".setcoc1"), "setCoc")
})

test("dice command parsing normalizes the Chinese period before extracting arguments", () => {
  assert.equal(normalizeDiceCommandText("。ra力量"), ".ra力量")
  assert.equal(stripDiceCommand("。ra 力量", "(ra|rc)"), "力量")
  assert.equal(stripDiceCommand(".nn希洛", "nn"), "希洛")

  const sea = matchDiceCommand("。rab斗殴60", "(rab|rap|rahb|rahp|rah|ra)(\\d+)?#?(b|p)?\\s*([\\s\\S]*)")
  assert.deepEqual(sea?.slice(1), ["rab", undefined, undefined, "斗殴60"])

  const numbered = matchDiceCommand("。ra+1力量", "(?:ra|rc)([+\\-]?\\d+)\\s*([\\s\\S]*)")
  assert.deepEqual(numbered?.slice(1), ["+1", "力量"])
})

test("whitespace between the period and the command head routes identically", () => {
  assert.equal(route(". r10#d100"), "roll", "实拍形态：点后带空格")
  assert.equal(route(".  r 1d100"), "roll")
  assert.equal(route("。 r10#d100"), "roll")
  assert.equal(route(". ra 侦查60"), "seaCocCheck")
  assert.equal(route(". rabc"), null, "前缀空白不放松拉丁紧贴边界")

  assert.equal(normalizeDiceCommandText(". r10#d100"), ".r10#d100")
  assert.equal(stripDiceCommand(". r10#d100", "(?:r(?![A-Za-z])|roll)"), "10#d100")

  const rollArgs = matchDiceCommand(". r10#d100", "(?:r(?![A-Za-z])|roll)\\s*([\\s\\S]*)")
  assert.equal(rollArgs?.[1], "10#d100", "roll 处理器按紧贴形态解析参数")
})

test("all dice routing rules compile as JavaScript regular expressions", () => {
  for (const rule of DICE_COMMAND_RULES) assert.doesNotThrow(() => new RegExp(rule.reg), rule.reg)
})

test(".dice 一级菜单与 .dice import 二级教程路由", () => {
  assert.equal(route(".dice"), "diceHubMenu")
  assert.equal(route(".骰娘"), "showHelp", "中文入口保持完整帮助")
  assert.equal(route(".dice import"), "diceImportHub")
  assert.equal(route(".dice import js"), "diceImportHub")
  assert.equal(route(".dice 导入 yaml"), "diceImportHub")
  assert.equal(route(".dice import yml"), "diceImportHub")
  assert.equal(route(".dice rule 列表"), "manageDiceRules", "rule 子命令不受影响")
  assert.equal(route(".dice help"), "showHelp", "help 仍进完整帮助")
  assert.equal(route(".diceimport"), null, "紧贴前缀不误吞")
})

test(".骰娘 开/关/状态 路由到按群开关", () => {
  assert.equal(route(".骰娘 开"), "groupControl")
  assert.equal(route(".骰娘关"), "groupControl")
  assert.equal(route(".骰娘 关闭"), "groupControl")
  assert.equal(route(".骰娘状态"), "groupControl")
  assert.equal(route(".dice on"), "groupControl")
  assert.equal(route(".dice off"), "groupControl")
  assert.equal(route(".dice status"), "groupControl")
  assert.equal(route(".骰娘 帮助"), "showHelp", "帮助不进开关")
  assert.equal(route(".骰娘 开心"), null, "开心等日常词不误吞")
})

test(".骰娘 跑团AI 开/关/状态 路由到跑团AI开关", () => {
  assert.equal(route(".骰娘 跑团AI 开"), "logAiControl")
  assert.equal(route(".骰娘跑团ai关"), "logAiControl", "大小写不敏感")
  assert.equal(route(".骰娘 跑团AI 状态"), "logAiControl")
  assert.equal(route(".dice 跑团AI off"), "logAiControl")
  assert.equal(route(".骰娘 跑团AI 开启"), "logAiControl")
  assert.equal(route(".骰娘 跑团"), null, "裸「跑团」不误吞")
})

test(".dice import 文档与示例文件在仓库内真实存在", async () => {
  const { resolveDiceDocPath } = await import("../dist/backend/modules/dice/infrastructure/diceCommandPolicy.js")
  const { existsSync } = await import("node:fs")
  for (const name of ["JS规则包教程.md", "骰娘自定义规则接入指南.md", "examples/bishou-zhixin.cjs"]) {
    assert.ok(existsSync(resolveDiceDocPath(name)), name)
  }
})
