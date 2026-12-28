import type {DiceEvent} from "../../../../../packages/core/contracts/dice.js"
export type GateEvent=DiceEvent
export interface GateConfig {enabled?:boolean;customRulesEnabled?:boolean}
export interface GateInput {manager?:{getConfig?():GateConfig;isObserver?(e:GateEvent|undefined):boolean;isReplyEnabled?(e:GateEvent|undefined,config:GateConfig):boolean;isGroupEnabled?(e:GateEvent|undefined):boolean}|undefined;e?:GateEvent|undefined;commandName?:string|undefined;fallbackBotId?:unknown;ruleManager?:{findInvocation?(groupId:string|number,text:string|undefined):unknown;matchesSealExtCommand?(groupId:string|number,text:string|undefined):boolean}}
import { getMentionTargetId } from "../../../../../plugins/channel-qq/modules/conversation/domain/mentionTargets.js"

function isGroupManagerRole(role = "") {
  return ["owner", "admin"].includes(String(role || "").toLowerCase())
}

function normalizeUserId(value:unknown) {
  const text = String(value ?? "").trim()
  return /^\d+$/.test(text) ? text : ""
}

/**
 * A command plugin receives only the normalized text in some adapters, so an
 * initial @ other member can otherwise be lost before the command regex runs.
 * Only leading mentions suppress command handling: `.st @member` remains a
 * valid dice command that targets a member.
 */
export function startsWithMentionOfOtherMember(e: GateEvent = {}, fallbackBotId?:unknown) {
  const botId = normalizeUserId(e?.bot?.uin || fallbackBotId)
  const isOtherMember = (value:unknown) => {
    const userId = normalizeUserId(value)
    return Boolean(userId && userId !== botId)
  }

  if (Array.isArray(e?.message)) {
    for (const segment of e.message) {
      if (segment?.type === "at") return isOtherMember(getMentionTargetId(segment))
      if (segment?.type === "text" && String(segment?.text ?? segment?.data?.text ?? "").trim()) return false
      if (segment?.type && segment.type !== "reply") return false
    }
  }

  const raw = String(e?.raw_message || e?.msg || "")
  const leadingMention = raw.match(/^\s*\[CQ:at,[^\]]*(?:qq|user_id|id|uin)=(\d+)(?:,|\])/i)
  return Boolean(leadingMention && isOtherMember(leadingMention[1]))
}

export function canManageGroupDice(e:GateEvent = {}) {
  return Boolean(e?.isMaster || isGroupManagerRole(e?.sender?.role))
}

export function sanitizeDiceCommandError(error:unknown) {
  const raw = String((error instanceof Error ? error.message : error) || "未知错误")
    .replace(/(?:file:\/\/)?(?:\/[\w.@%+~#=-]+){2,}/g, "本地文件")
    .replace(/[A-Za-z]:\\(?:[^\s\\]+\\)+[^\s]+/g, "本地文件")
    .replace(/\s+/g, " ")
    .trim()
  return raw.slice(0, 240) || "未知错误"
}

// 旁观者仍可用的自身管理命令（.obon/.oboff/.ob list）
const OBSERVER_SELF_COMMANDS = new Set(["observer"])
// 按群开关自身永远可用（.骰娘 开/关/状态）：关掉的群里管理员还能把它开回来
// .bot on/off 是同一开关的 sealdice 同义命令，同样豁免；.bot bye（退群）与跑团AI开关也顺带可用
const GROUP_SELF_COMMANDS = new Set(["groupControl", "botControl", "logAiControl"])

export function getDiceCommandGate({ manager, e, commandName = "", fallbackBotId }: GateInput = {}) {
  if (startsWithMentionOfOtherMember(e, fallbackBotId)) {
    return { allowed: false, consume: false, response: "" }
  }
  const config = manager?.getConfig?.() || {}
  if (config.enabled === false) {
    return { allowed: false, consume: true, response: "骰娘模块现在没开。" }
  }
  // 本群关闭：不执行、不回复、不占用消息——多骰娘群里不抢话，消息照常落给其他链路
  if (!GROUP_SELF_COMMANDS.has(commandName) && manager?.isGroupEnabled?.(e) === false) {
    return { allowed: false, consume: false, response: "" }
  }
  // 旁观模式下静默吞掉其他骰点命令（sealdice .obon 语义）
  if (!OBSERVER_SELF_COMMANDS.has(commandName) && manager?.isObserver?.(e) === true) {
    return { allowed: false, consume: true, response: "" }
  }
  if (commandName !== "replyControl" && manager?.isReplyEnabled?.(e, config) === false) {
    return { allowed: false, consume: true, response: "" }
  }
  return { allowed: true, consume: true, response: "" }
}

export function getCustomDiceCommandGate({ manager, ruleManager, e, fallbackBotId }: GateInput = {}) {
  if (startsWithMentionOfOtherMember(e, fallbackBotId)) {
    return { matched: false, allowed: false, consume: false, response: "" }
  }
  const groupId = e?.group_id || "private"
  const invocation = ruleManager?.findInvocation?.(groupId, e?.msg) || null
  // 海豹扩展命令是顶级命令(.dd/.cook)，findInvocation 只认「包名 命令」两段式，会漏掉它们
  const sealCommandMatched = invocation ? false : (ruleManager?.matchesSealExtCommand?.(groupId, e?.msg) === true)
  if (!invocation && !sealCommandMatched) return { matched: false, allowed: false, consume: false, response: "" }
  const config = manager?.getConfig?.() || {}
  if (config.enabled === false) {
    return { matched: true, allowed: false, consume: true, response: "骰娘模块现在没开。" }
  }
  // 本群关闭：自定义规则命令同样静默放行（与内置命令一个口径）
  if (manager?.isGroupEnabled?.(e) === false) {
    return { matched: true, allowed: false, consume: false, response: "" }
  }
  if (config.customRulesEnabled === false) {
    return { matched: true, allowed: false, consume: true, response: "自定义骰娘规则包当前没有启用。" }
  }
  if (manager?.isReplyEnabled?.(e, config) === false) {
    return { matched: true, allowed: false, consume: true, response: "" }
  }
  return { matched: true, allowed: true, consume: true, response: "", invocation }
}

export async function executeDiceCommand({ manager, e, commandName, work, reply, logger, fallbackBotId }: GateInput & {work():unknown|Promise<unknown>;reply?(text:string):Promise<unknown>;logger?:{error?(text:string):void}}) {
  const gate = getDiceCommandGate({ manager, e, commandName, fallbackBotId })
  if (!gate.allowed) {
    if (gate.response && typeof reply === "function") await reply(gate.response)
    return gate.consume
  }
  try {
    return await work()
  } catch (error) {
    const detail = sanitizeDiceCommandError(error)
    logger?.error?.(`[骰娘] 命令 ${commandName || "unknown"} 执行失败: ${detail}`)
    if (typeof reply === "function") {
      await reply(`这条骰娘命令没能执行：${detail}\n请检查命令格式后再试；数据不会按成功处理。`)
    }
    return true
  }
}
