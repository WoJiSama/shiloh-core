import {DiceBuiltinCommands, ATTR_ALIASES, normalizeSkillName, renderTemplate, safeNumber} from './DiceBuiltinCommands.js'
import type {DiceEvent,DiceBot,DiceLogger,DiceState,DiceGroup,DiceLog,DiceLogLine,DiceCheckOptions} from '../../../../../packages/core/contracts/dice.js'
import {diceRecord,diceError,decodeDiceState,decodeDiceLogLine,numericDiceTotal} from './diceDecoders.js'
import fs from "fs"
import path from "path"
import { createRequire } from "module"
import { withFileLock } from "../../foundation/infrastructure/fileLock.js"
import { collectMentionTargetIds, getMentionTargetId, stripCqMentions } from "../../../../../plugins/channel-qq/modules/conversation/domain/mentionTargets.js"
import { KeyedSerialQueue } from "../../messaging/infrastructure/keyedSerialQueue.js"
import { canManageGroupDice, sanitizeDiceCommandError } from "../domain/diceCommandGateway.js"
import { sealSkillLookupKeys } from "../domain/sealSkillAliases.js"
import { secureDiceInt, secureDiceRandom } from "./diceRandom.js"
import { normalizeDiceExpression, rollDiceExpression } from "../domain/diceExpression.js"
import { renderLogText, renderLogHtml, resolveLogForExport as resolveSharedLogForExport } from "../domain/logExport.js"
import { DEFAULT_TEMPLATES, mergeDiceReplyConfig } from "../domain/diceReplyCatalog.js"

const require = createRequire(import.meta.url)
let yamlParser:{parse(text:string):unknown}|null = null
try {
  yamlParser = require("yaml")
} catch {}

const DEFAULT_CONFIG = {
  enabled: true,
  customRulesEnabled: true,
  customJsRulesEnabled: true,
  defaultRule: "0",
  maxDiceCount: 100,
  maxDiceSides: 100000,
  maxRounds: 20,
  allowHiddenRoll: true,
  baseDir: "data/dice",
  logAiSilent: true,
  logExportMaxMb: 8,
  timeZone: "Asia/Shanghai",
  templates: { ...DEFAULT_TEMPLATES }
}

// .name 随机姓名库（中/英/日）
// 首位艾特是否指向机器人本体（@Hespera .bot off 的安全闸）；
// 与网关的 startsWithMentionOfOtherMember 同构：跳过 reply 段，遇正文即判负
function startsWithBotMention(e:DiceEvent = {},fallbackBot?:DiceBot) {
  const botId = String(e?.bot?.uin || fallbackBot?.uin || "")
  if (!/^\d+$/.test(botId)) return false
  const isBot = (value:unknown) => String(value ?? "").trim() === botId
  if (Array.isArray(e?.message)) {
    for (const segment of e.message) {
      if (segment?.type === "at") return isBot(getMentionTargetId(segment))
      if (segment?.type === "text" && String(segment.text ?? segment.data?.text ?? "").trim()) return false
      if (segment?.type && segment.type !== "reply") return false
    }
  }
  const raw = String(e?.raw_message || "")
  const leadingMention = raw.match(/^\s*\[CQ:at,[^\]]*(?:qq|user_id|id|uin)=(\d+)(?:,|\])/i)
  return Boolean(leadingMention && leadingMention[1] === botId)
}

function ensureDir(dir:string) {
  fs.mkdirSync(dir, { recursive: true })
}


function readStateFile(file:string) {
  return decodeDiceState(JSON.parse(fs.readFileSync(file, "utf8")))
}

function parseScalar(value = "") {
  const raw = String(value || "").trim()
  if (raw === "true") return true
  if (raw === "false") return false
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"')
  }
  return raw
}

function parseDiceSystemConfig(text = "") {
  const lines = String(text || "").split(/\r?\n/)
  const start = lines.findIndex(line => /^\s*diceSystem\s*:\s*$/.test(line))
  if (start < 0) return {}
  const baseIndent = lines[start]!.match(/^\s*/)?.[0].length || 0
  const config:Record<string,unknown>&{templates?:Record<string,unknown>} = {}
  let section:string|null = null
  const readBlock = (index:number, parentIndent:number) => {
    const block = []
    let next = index + 1
    for (; next < lines.length; next += 1) {
      const blockLine = lines[next]!
      const indent = blockLine.match(/^\s*/)?.[0].length || 0
      if (blockLine.trim() && indent <= parentIndent) break
      block.push(blockLine.slice(Math.min(indent, parentIndent + 2)))
    }
    return { value: block.join("\n").replace(/\n$/, ""), next: next - 1 }
  }
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!line.trim() || line.trim().startsWith("#")) continue
    const indent = line.match(/^\s*/)?.[0].length || 0
    if (indent <= baseIndent) break
    const trimmed = line.trim()
    const m = trimmed.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/)
    if (!m) continue
    if (indent === baseIndent + 2) {
      section = null
      if (m[1]! === "templates" && !m[2]!) {
        config.templates = config.templates || {}
        section = "templates"
      } else if (/^[>|]/.test(m[2]!.trim())) {
        const block = readBlock(i, indent)
        config[m[1]!] = block.value
        i = block.next
      } else {
        config[m[1]!] = parseScalar(m[2]!)
      }
    } else if (section === "templates" && indent >= baseIndent + 4) {
      config.templates = config.templates || {}
      if (/^[>|]/.test(m[2]!.trim())) {
        const block = readBlock(i, indent)
        config.templates[m[1]!] = block.value
        i = block.next
      } else {
        config.templates[m[1]!] = parseScalar(m[2]!)
      }
    }
  }
  return config
}

function todayKey(date = new Date(), timeZone = DEFAULT_CONFIG.timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(date)
    const get = (type:string) => parts.find(part => part.type === type)?.value
    return `${get("year")}-${get("month")}-${get("day")}`
  } catch {
    return date.toISOString().slice(0, 10)
  }
}


export type DiceConfig=typeof DEFAULT_CONFIG & ReturnType<typeof mergeDiceReplyConfig>
export class DiceManager extends DiceBuiltinCommands<DiceEvent, DiceConfig> {
  protected readonly groupAdminLabel = '主人、群主或管理员'
  protected commandDate() { return new Date() }
  protected commandGroupId(event: DiceEvent) { return String(event?.group_id || 'private') }
  protected commandSubjectId(event: DiceEvent) { return String(event?.user_id || '') }
  protected subjectName(event: DiceEvent) { return event?.sender?.card || event?.sender?.nickname }
  protected stripMentions(text = '') { return stripCqMentions(text) }
  protected rollInt(sides: number) { return secureDiceInt(sides) }
  protected withSubject(event: DiceEvent, targetId: string) { return this.getEventForUser(event, targetId) }
  protected resolveCommandDelegate(event: DiceEvent) {
    const delegate = this.resolveDelegate(event)
    return {subject: delegate.event, delegated: delegate.delegated}
  }

 cwd:string;logger:DiceLogger|undefined;writeChain:Promise<void>;stateQueue:KeyedSerialQueue;bot:DiceBot|undefined;
  constructor({ cwd = process.cwd(), logger,bot }:{cwd?:string;logger?:DiceLogger|undefined;bot?:DiceBot|undefined} = {}) {
    super()
    this.bot=bot
    this.cwd = cwd
    this.logger = logger
    this.writeChain = Promise.resolve()
    this.stateQueue = new KeyedSerialQueue()
  }

  getConfig():DiceConfig {
    const userPath = path.join(this.cwd, "plugins/shiloh-plugin/config/message.yaml")
    const defaultPath = path.join(this.cwd, "plugins/shiloh-plugin/config_default/message.yaml")
    const configPath = fs.existsSync(userPath) ? userPath : defaultPath
    let raw:Record<string,unknown> = {}
    try {
      const text = fs.readFileSync(configPath, "utf8")
      raw = yamlParser?.parse
        ? diceRecord(diceRecord(diceRecord(yamlParser.parse(text)).pluginSettings).diceSystem)
        : parseDiceSystemConfig(text)
    } catch (error) {
      this.logger?.warn?.(`[骰娘] 读取配置失败: ${diceError(error)}`)
    }
    const merged = mergeDiceReplyConfig(raw)
    return {
      ...DEFAULT_CONFIG,
      ...decodeDiceConfig(raw),
      templates: merged.templates,
      checkLevels: merged.checkLevels,
      insanityTables: merged.insanityTables,
      jrrpComments:merged.jrrpComments,
      maxDiceCount: safeNumber(raw.maxDiceCount, DEFAULT_CONFIG.maxDiceCount, 1, 10000),
      maxDiceSides: safeNumber(raw.maxDiceSides, DEFAULT_CONFIG.maxDiceSides, 2, 100000000),
      maxRounds: safeNumber(raw.maxRounds, DEFAULT_CONFIG.maxRounds, 1, 1000),
      logExportMaxMb: safeNumber(raw.logExportMaxMb, DEFAULT_CONFIG.logExportMaxMb, 1, 100),
      allowHiddenRoll: raw.allowHiddenRoll !== false
    }
  }

  getDataDir(config = this.getConfig()) {
    return path.isAbsolute(config.baseDir)
      ? config.baseDir
      : path.join(this.cwd, "plugins/shiloh-plugin", config.baseDir)
  }

  getDataPath(config = this.getConfig()) {
    return path.join(this.getDataDir(config), "state.json")
  }

  getLogDir(groupId:unknown, config = this.getConfig()) {
    return path.join(this.getDataDir(config), "logs", String(groupId || "private"))
  }

  readState(config = this.getConfig()):DiceState {
    const file = this.getDataPath(config)
    if (!fs.existsSync(file)) return { version: 1, users: {}, groups: {} }
    try {
      return readStateFile(file)
    } catch (error) {
      this.logger?.warn?.(`[骰娘] 读取数据失败: ${diceError(error)}`)
      const backup = `${file}.bak`
      if (fs.existsSync(backup)) {
        try {
          const recovered = readStateFile(backup)
          this.logger?.warn?.("[骰娘] 已从 state.json.bak 读取最近一次有效状态；下一次写入会隔离损坏文件。")
          return recovered
        } catch (backupError) {
          this.logger?.error?.(`[骰娘] 备份数据也无法读取: ${diceError(backupError)}`)
        }
      }
      throw new Error("骰娘状态文件损坏，且没有可用备份；为防止覆盖原数据，本次操作已停止")
    }
  }

  async writeState(state:DiceState, config = this.getConfig()) {
    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      const file = this.getDataPath(config)
      ensureDir(path.dirname(file))
      const tmp = `${file}.${process.pid}.tmp`
      const backup = `${file}.bak`
      try {
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8")
        readStateFile(tmp)
        if (fs.existsSync(file)) {
          try {
            readStateFile(file)
            const backupTmp = `${backup}.${process.pid}.tmp`
            fs.copyFileSync(file, backupTmp)
            fs.renameSync(backupTmp, backup)
          } catch {
            const corrupt = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`
            fs.renameSync(file, corrupt)
            this.logger?.error?.(`[骰娘] 已隔离损坏状态文件：${path.basename(corrupt)}`)
          }
        }
        fs.renameSync(tmp, file)
      } finally {
        try { fs.rmSync(tmp, { force: true }) } catch {}
      }
    })
    return this.writeChain
  }

  async withStateTransaction<T>(work:()=>T|Promise<T>, config = this.getConfig()) {
    return await this.stateQueue.run("state", () => withFileLock(
      path.join(this.getDataDir(config), "locks", "state.lock"),
      work
    ))
  }

  canManageGroupDice(e:DiceEvent) {
    return canManageGroupDice(e)
  }

  isReplyEnabled(e:DiceEvent, config = this.getConfig(), state:DiceState|null = null) {
    if (!e?.group_id) return true
    const currentState = state || this.readState(config)
    return currentState.groups?.[String(e.group_id)]?.replyEnabled !== false
  }

  /** 按群骰娘开关：groups[gid].enabled（缺省=开启）。私聊不受群开关约束。 */
  isGroupEnabled(e:DiceEvent, config = this.getConfig(), state:DiceState|null = null) {
    if (!e?.group_id) return true
    const currentState = state || this.readState(config)
    return currentState.groups?.[String(e.group_id)]?.enabled !== false
  }

  getTodayKey(date = new Date(), config = this.getConfig()) {
    return todayKey(date, config.timeZone || DEFAULT_CONFIG.timeZone)
  }

  isLogActive(groupId:unknown, config = this.getConfig()) {
    if (!groupId || !config.enabled || config.logAiSilent === false) return false
    // 按群覆盖（.骰娘 跑团AI 开）：logAiSilent===false 时跑团记录期间 AI 不静音
    const state = this.readState(config)
    const group = state.groups?.[String(groupId)]
    if (group?.logAiSilent === false) return false
    return Boolean(group?.log?.active)
  }

  isLogRecording(groupId:unknown, config = this.getConfig()) {
    if (!groupId || !config.enabled) return false
    const state = this.readState(config)
    return Boolean(state.groups?.[String(groupId)]?.log?.active)
  }

  formatLogSegment(segment:import("../../../../../packages/core/contracts/dice.js").DiceSegment = {}) {
    const type = segment.type || ""
    const data = segment.data || segment
    if (type === "text") return data.text || segment.text || ""
    if (type === "at") return `[@${getMentionTargetId(segment) || ""}]`
    if (type === "face") return `[表情:${data.id || segment.id || ""}]`
    if (type === "image") return `[图片:${data.file || segment.file || data.url || segment.url || ""}]`
    if (type === "record") return `[语音:${data.file || segment.file || ""}]`
    if (type === "video") return `[视频:${data.file || segment.file || ""}]`
    if (type === "reply") return `[回复:${data.id || segment.id || ""}]`
    if (type === "json") return "[JSON卡片]"
    if (type === "xml") return "[XML卡片]"
    return type ? `[${type}]` : ""
  }

  formatLogMessage(e:DiceEvent = {}) {
    if (Array.isArray(e.message) && e.message.length) {
      return e.message.map(seg => this.formatLogSegment(seg)).join("").trim()
    }
    return String(e.msg || e.raw_message || "").trim()
  }

  async recordLogMessage(e:DiceEvent) {
    const config = this.getConfig()
    if (!config.enabled || !e?.group_id) return
    const groupId = String(e.group_id)
    const state = this.readState(config)
    const log = state.groups?.[groupId]?.log
    if (!log?.active || !log.file) return
    const content = this.formatLogMessage(e)
    if (!content) return
    const sender = e.sender || {}
    const record = {
      at: new Date().toISOString(),
      time: Date.now(),
      groupId,
      userId: String(e.user_id || sender.user_id || ""),
      name: sender.card || sender.nickname || String(e.user_id || ""),
      messageId: e.message_id || "",
      content
    }
    ensureDir(path.dirname(log.file))
    await fs.promises.appendFile(log.file, JSON.stringify(record) + "\n", "utf8")
  }

  /**
   * 骰娘命令结果入档（sealdice 语义：结果以发起玩家名义挂在命令后）。
   * 由命令回复出口统一调用，团录复盘时可见完整检定/掷骰结果。
   */
  async recordDiceResult(e:DiceEvent, output = "") {
    const content = String(output || "").trim()
    if (!content || !e?.group_id) return
    const config = this.getConfig()
    if (!config.enabled) return
    const groupId = String(e.group_id)
    const state = this.readState(config)
    const log = state.groups?.[groupId]?.log
    if (!log?.active || !log.file) return
    const sender = e.sender || {}
    const record = {
      at: new Date().toISOString(),
      time: Date.now(),
      groupId,
      userId: String(e.user_id || sender.user_id || ""),
      name: sender.card || sender.nickname || this.getUserName(e),
      messageId: "",
      type: "dice_result",
      content
    }
    ensureDir(path.dirname(log.file))
    await fs.promises.appendFile(log.file, JSON.stringify(record) + "\n", "utf8")
  }

  async recordStructuredRuleEvent(e:DiceEvent, event:Record<string,unknown> = {}, state:DiceState|null = null, config = this.getConfig()) {
    if (!config.enabled || !e?.group_id) return false
    const groupId = String(e.group_id)
    const currentState = state || this.readState(config)
    const log = currentState.groups?.[groupId]?.log
    if (!log?.active || !log.file) return false
    const sender = e.sender || {}
    const record = {
      at: new Date().toISOString(),
      time: Date.now(),
      type: "dice_rule",
      groupId,
      userId: String(e.user_id || sender.user_id || ""),
      name: sender.card || sender.nickname || String(e.user_id || ""),
      messageId: e.message_id || "",
      ...event
    }
    ensureDir(path.dirname(log.file))
    await fs.promises.appendFile(log.file, JSON.stringify(record) + "\n", "utf8")
    return true
  }

  async startLog(e:DiceEvent, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const result = this.prepareStartLog(e, state, raw, config)
    if (result.changed) await this.writeState(state, config)
    return result.text
  }

  prepareStartLog(e:DiceEvent, state:DiceState, raw = "", config = this.getConfig(), { authorized = false } = {}) {
    if (!config.enabled) return { changed: false, text: "骰娘模块现在没开。", log: null }
    if (!e?.group_id) return { changed: false, text: "log 只能在群聊中开启。", log: null }
    if (!authorized && !this.canManageGroupDice(e)) {
      return { changed: false, text: renderTemplate(config.templates.logPermDenied, { action: "开启" }), log: null }
    }
    const groupId = String(e.group_id)
    state.groups[groupId] ||= {}
    state.groups[groupId]!.logs ||= []
    const current = state.groups[groupId].log
    if (current?.active) return { changed: false, text: renderTemplate(config.templates.logAlreadyOpen, { title: current.title || "未命名" }), log: current }
    if (current?.file && !state.groups[groupId]!.logs.some(item => item.file === current.file)) {
      state.groups[groupId]!.logs!.push({ ...current })
    }
    const title = String(raw || "").trim() || `COC-log-${new Date().toISOString().slice(0, 10)}`
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const file = path.join(this.getLogDir(groupId, config), `${stamp}.jsonl`)
    state.groups[groupId].log = {
      active: true,
      title: title.slice(0, 80),
      startedAt: new Date().toISOString(),
      startedBy: String(e.user_id || ""),
      file
    }
    return {
      changed: true,
      log: state.groups[groupId].log,
      text: renderTemplate(config.templates.logStarted, { title: state.groups[groupId].log.title })
    }
  }

  async stopLog(e:DiceEvent) {
    const config = this.getConfig()
    const state = this.readState(config)
    const result = this.prepareStopLog(e, state, config)
    if (result.changed) await this.writeState(state, config)
    return result.text
  }

  prepareStopLog(e:DiceEvent, state:DiceState, config = this.getConfig(), { authorized = false } = {}) {
    if (!e?.group_id) return { changed: false, text: "log 只能在群聊中使用。", log: null }
    if (!authorized && !this.canManageGroupDice(e)) {
      return { changed: false, text: renderTemplate(config.templates.logPermDenied, { action: "停止" }), log: null }
    }
    const groupId = String(e.group_id)
    const log = state.groups?.[groupId]?.log
    if (!log?.active) return { changed: false, text: renderTemplate(config.templates.logNotActive), log: null }
    log.active = false
    log.endedAt = new Date().toISOString()
    state.groups[groupId]!.logs ||= []
    const index = state.groups[groupId]!.logs!.findIndex(item => item.file === log.file)
    if (index >= 0) state.groups[groupId]!.logs![index] = { ...log }
    else state.groups[groupId]!.logs!.push({ ...log })
    return {
      changed: true,
      log,
      text: renderTemplate(config.templates.logStopped, { title: log.title || "未命名" })
    }
  }

  async handleBotControl(e:DiceEvent, raw = "") {
    const text = String(raw || "").trim().toLowerCase()

    // .bot bye / .bot dismiss / .bot 退出:真正退群(仅主人或群主/管理员)
    // 安全约束:必须首位艾特机器人才执行(@Hespera .bot bye),防止群里裸发命令误触
    if (/^(bye|dismiss|退出)$/.test(text)) {
      if (!startsWithBotMention(e,this.bot)) {
        return "退群命令需要先艾特我，例如：@我 .bot bye（仅主人或群主/管理员），防止误触。"
      }
      const isMaster = Boolean(e?.isMaster)
      const senderRole = String(e?.sender?.role || "").toLowerCase()
      const isAdmin = senderRole === "admin" || senderRole === "owner"
      if (!isMaster && !isAdmin) {
        return "只有主人或群主/管理员可以让Hespera退群。"
      }
      if (!e?.group_id) {
        return "退群只能在群聊中使用。"
      }
      const groupName = e?.group?.group_name || `群${e.group_id}`
      try {
        // 发告别语后退群
        await this.replyText(e, "好的，Hespera先走了。有需要再拉我进来～")
        await new Promise(resolve => setTimeout(resolve, 2000))
        const bot = e?.bot || this.bot
        if (typeof bot?.sendApi === "function") {
          await bot.sendApi("set_group_leave", { group_id: Number(e.group_id) })
          this.logger?.info?.(`[bot] 已退出群 ${groupName}(${e.group_id})，操作者=${e?.sender?.card || e?.sender?.nickname || e?.user_id}`)
        } else {
          return "当前适配器不支持退群操作。"
        }
        return "" // 已发告别语,不再重复回复
      } catch (error) {
        this.logger?.warn?.(`[bot] 退群失败: ${diceError(error)}`)
        return `退群没成功：${diceError(error)}`
      }
    }

    // sealdice 语义:.bot on/off = 关/开本群骰娘全部功能——不是退群,与 .骰娘 开/关 同一状态
    if (/^(on|开启)$/.test(text)) return await this.handleGroupControl(e, "on")
    if (/^(off|关闭)$/.test(text)) return await this.handleGroupControl(e, "off")
    return "bot 命令：.bot on/off - 开/关本群骰娘功能（需主人或群管理，同 .骰娘 开/关）；@我 .bot bye - 真正退群（需主人或群管理）"
  }

  async replyText(e:DiceEvent, text:string) {
    if (typeof e?.reply === "function") {
      await e.reply(text)
    }
  }

  async handleReplyControl(e:DiceEvent, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = String(e?.group_id || "private")
    state.groups[groupId] ||= {}
    const text = String(raw || "").trim().toLowerCase()
    if (text && !this.canManageGroupDice(e)) return "只有主人、群主或管理员可以修改 reply 开关。"
    if (/^(on|开启)$/.test(text)) state.groups[groupId].replyEnabled = true
    else if (/^(off|关闭)$/.test(text)) state.groups[groupId].replyEnabled = false
    else return `reply 状态：${state.groups[groupId].replyEnabled === false ? "关闭" : "开启"}`
    await this.writeState(state, config)
    return `reply 已${state.groups[groupId].replyEnabled === false ? "关闭" : "开启"}。`
  }

  /** .骰娘 开/关/状态：按群开关（查询人人可用，修改需主人/群主/管理员） */
  async handleGroupControl(e:DiceEvent, raw = "") {
    if (!e?.group_id) return "骰娘开关按群生效，请在群里使用：.骰娘 开 / .骰娘 关 / .骰娘 状态"
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = String(e.group_id)
    state.groups[groupId] ||= {}
    const text = String(raw || "").trim().toLowerCase()
    // 状态/空 = 查询（人人可用）；只有改开关才验权
    const action = /^(on|开|开启)$/.test(text) ? "on" : /^(off|关|关闭)$/.test(text) ? "off" : ""
    if (action && !this.canManageGroupDice(e)) return "只有主人、群主或管理员可以修改骰娘开关。"
    if (action === "on") state.groups[groupId].enabled = true
    else if (action === "off") state.groups[groupId].enabled = false
    else return `本群骰娘状态：${state.groups[groupId].enabled === false ? "关闭" : "开启"}（修改需主人或群管理：.骰娘 开 / .骰娘 关）`
    await this.writeState(state, config)
    return `本群骰娘已${state.groups[groupId].enabled === false ? "关闭，骰点命令将不再响应" : "开启"}。`
  }

  /** .骰娘 跑团AI 开/关/状态：骰娘 log 记录期间 AI 是否静音（开=继续活动，关=静音即默认） */
  async handleLogAiControl(e:DiceEvent, raw = "") {
    if (!e?.group_id) return "跑团AI开关按群生效，请在群里使用：.骰娘 跑团AI 开 / .骰娘 跑团AI 关"
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = String(e.group_id)
    state.groups[groupId] ||= {}
    const text = String(raw || "").replace(/^\s*跑团AI\s*/i, "").trim().toLowerCase()
    // 状态/空 = 查询（人人可用）；只有改开关才验权
    const action = /^(on|开|开启)$/.test(text) ? "on" : /^(off|关|关闭)$/.test(text) ? "off" : ""
    if (action && !this.canManageGroupDice(e)) return "只有主人、群主或管理员可以修改跑团AI开关。"
    // 命令方向：开 = 跑团期间 AI 继续活动（存 logAiSilent=false）；关 = 恢复静音（默认）
    if (action === "on") state.groups[groupId].logAiSilent = false
    else if (action === "off") state.groups[groupId].logAiSilent = true
    else return `本群跑团AI：${state.groups[groupId].logAiSilent === false ? "继续活动（骰娘 log 期间 AI 不静音）" : "静音（骰娘 log 期间 AI 暂停，默认）"}（修改需主人或群管理：.骰娘 跑团AI 开 / 关）`
    await this.writeState(state, config)
    return state.groups[groupId].logAiSilent === false
      ? "本群跑团AI已设为继续活动：骰娘 log 期间 AI 照常看消息、照常说话。"
      : "本群跑团AI已恢复静音：骰娘 log 期间 AI 暂停活动（默认）。"
  }

  handleSendToMaster(e:DiceEvent, raw = "") {
    const text = String(raw || "").trim()
    if (!text) return "格式：.send 要转达给主人/管理员的内容"
    return "已收到转达内容。出于安全限制，当前不会自动私发给主人；请改用群管理后台或直接联系管理员。"
  }

  async handleSn(e:DiceEvent, raw = "") {
    const text = String(raw || "").trim()
    if (!e?.group_id) return "自动群名片只能在群聊中使用。"
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = String(e.group_id)
    const userId = String(e.user_id || e?.sender?.user_id || "")
    state.groups[groupId] ||= {}
    state.groups[groupId].autoCardNames ||= {}
    const current = state.groups[groupId].autoCardNames[userId]
    if (/^(on|开启)$/i.test(text)) {
      const user = this.ensureUser(state, e)
      const desired = String(user.cards?.[user.activeCard]?.name || user.nickname || e?.sender?.card || e?.sender?.nickname || userId).slice(0, 60)
      try {
        await this.setGroupCardName(e, desired)
      } catch (error) {
        return `自动群名片没有开启：${sanitizeDiceCommandError(error)}`
      }
      state.groups[groupId].autoCardNames[userId] = {
        enabled: true,
        original: current?.original || e?.sender?.card || e?.sender?.nickname || "",
        updatedAt: new Date().toISOString()
      }
      await this.writeState(state, config)
      return `自动群名片已开启，当前同步为：${desired}`
    }
    if (/^(off|关闭)$/i.test(text)) {
      if (!current?.enabled) return "自动群名片本来就是关闭的。"
      current.enabled = false
      current.updatedAt = new Date().toISOString()
      await this.writeState(state, config)
      let suffix = ""
      if (current.original) {
        try {
          await this.setGroupCardName(e, current.original)
          suffix = `，并恢复为：${current.original}`
        } catch (error) {
          suffix = `；自动同步已关闭，但原名恢复失败：${sanitizeDiceCommandError(error)}`
        }
      }
      return `自动群名片已关闭${suffix}`
    }
    // .sn <名字>（非模板名）：按 sealdice 直觉——设置骰娘昵称并立即同步一次群名片
    if (text) {
      const name = text.slice(0, 60)
      const user = this.ensureUser(state, e)
      user.nickname = name
      await this.writeState(state, config)
      let suffix = ""
      try {
        await this.setGroupCardName(e, name)
        suffix = "，群名片已同步"
      } catch (error) {
        suffix = `；群名片同步失败：${sanitizeDiceCommandError(error)}（昵称已生效）`
      }
      return `骰娘昵称已设置为：${name}${suffix}\n（持续自动同步用 .sn on；规则包名片模板名仍优先按模板应用）`
    }
    return `自动群名片：${current?.enabled ? "开启" : "关闭"}\n命令：.sn on / .sn off / .sn <昵称>（改名并同步名片）`
  }

  async setGroupCardName(e:DiceEvent, name:string, userId = e?.user_id || e?.sender?.user_id) {
    if (!e?.group_id) throw new Error("不在群聊中")
    const card = String(name || "").trim().slice(0, 60)
    if (!card) throw new Error("群名片不能为空")
    const bot = e?.bot || this.bot
    if (typeof bot?.sendApi !== "function") throw new Error("当前 QQ 适配器没有修改群名片的接口")
    const result = await bot.sendApi("set_group_card", {
      group_id: Number(e.group_id),
      user_id: Number(userId),
      card
    })
    if (!result || result.status === "failed" || (result.retcode !== undefined && Number(result.retcode) !== 0)) {
      throw new Error(result?.wording || result?.msg || "QQ 平台没有返回成功回执；请确认机器人具有群管理权限")
    }
    return true
  }

  isAutoCardNameEnabled(state:DiceState, e:DiceEvent) {
    return state?.groups?.[String(e?.group_id || "")]?.autoCardNames?.[String(e?.user_id || e?.sender?.user_id || "")]?.enabled === true
  }

  async syncAutoGroupCard(e:DiceEvent, name:string, state:DiceState|null = null, config = this.getConfig()) {
    if (!e?.group_id) return ""
    const currentState = state || this.readState(config)
    if (!this.isAutoCardNameEnabled(currentState, e)) return ""
    try {
      await this.setGroupCardName(e, name)
      return `\n群名片已同步为：${String(name).slice(0, 60)}`
    } catch (error) {
      return `\n人物卡已更新，但群名片同步失败：${sanitizeDiceCommandError(error)}`
    }
  }

  // 规则包想同步名片但用户没 .sn on 时,给一次性引导(每个用户每群只提示一次)
  async buildGroupCardSyncHint(e:DiceEvent) {
    if (!e?.group_id) return ""
    const hint = await this.withStateTransaction(() => {
      const config = this.getConfig()
      const state = this.readState(config)
      const groupId = String(e.group_id)
      const userId = String(e.user_id || e?.sender?.user_id || "")
      if (!userId) return ""
      state.groups[groupId] ||= {}
      state.groups[groupId].autoCardNames ||= {}
      const entry = state.groups[groupId].autoCardNames[userId] ||= {}
      if (entry.enabled || entry.cardHintShown) return ""
      entry.cardHintShown = true
      this.writeState(state, config)
      return true
    })
    return hint
      ? "\n提示：发送 .sn on 可开启群名片自动同步，数值变化会实时显示到名片上（需机器人是群管理；.sn off 恢复原名）。"
      : ""
  }

  handleFind(e:DiceEvent, raw = "") {
    const key = String(raw || "").trim()
    if (!key) return "格式：.find 关键词"
    const files = [
      path.join(this.cwd, "plugins/shiloh-plugin/database/knowledge-base.txt"),
      path.join(this.cwd, "plugins/shiloh-plugin/database_default/knowledge-base.txt"),
      path.join(this.cwd, "database_default/knowledge-base.txt")
    ]
    const file = files.find(item => fs.existsSync(item))
    if (!file) return "当前没有可搜索的词条库。"
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(line => line.includes(key)).slice(0, 5)
    if (!lines.length) return `没有找到包含「${key}」的词条。`
    return `找到 ${lines.length} 条：\n${lines.join("\n")}`.slice(0, 4500)
  }

  // .name [zh|en|jp] [数量] - sealdice 随机姓名
  // ── 旁观模式（sealdice .obon/.oboff）──
  isObserver(e:DiceEvent = {}) {
    if (!e?.group_id) return false
    const group = this.readState().groups?.[String(e.group_id)]
    const userId = String(e?.user_id || e?.sender?.user_id || "")
    return Boolean(userId && (group?.observers || []).includes(userId))
  }

  async handleObserve(e:DiceEvent, action = "") {
    const config = this.getConfig()
    if (!e?.group_id) return "旁观模式只能在群聊中使用。"
    const groupId = String(e.group_id)
    const userId = String(e.user_id || e.sender?.user_id || "")
    const name = this.getUserName(e)
    const state = this.readState(config)
    state.groups[groupId] ||= {}
    const group = state.groups[groupId]
    group.observers ||= []
    const text = String(action || "").trim().toLowerCase()
    if (/^(on|obon|进入|加入|旁观)$/.test(text)) {
      if (group.observers.includes(userId)) return `${name} 已经在旁观中了。`
      group.observers.push(userId)
      await this.writeState(state, config)
      return `${name} 已进入旁观模式。之后你的骰点命令会被静默，不再打扰跑团；用 .oboff 恢复。`
    }
    if (/^(off|oboff|exit|退出|取消|恢复)$/.test(text)) {
      if (!group.observers.includes(userId)) return `${name} 当前不在旁观模式。`
      group.observers = group.observers.filter(id => id !== userId)
      await this.writeState(state, config)
      return `${name} 已退出旁观模式，骰点恢复正常。`
    }
    if (/^(list|ls|名单|列表|查看)$/.test(text)) {
      if (!group.observers.length) return "当前群没有旁观者。"
      const names = group.observers.map(id => this.readState().users?.[id]?.nickname || id)
      return `旁观名单（${group.observers.length} 人）：${names.join("、")}`
    }
    if (/^(clr|clear|清空)$/.test(text)) {
      if (!this.canManageGroupDice(e)) return "只有主人、群主或管理员可以清空旁观名单。"
      group.observers = []
      await this.writeState(state, config)
      return "旁观名单已清空。"
    }
    return [
      "旁观模式：",
      ".obon - 进入旁观（我的骰点将被静默）",
      ".oboff - 退出旁观",
      ".ob list - 查看旁观名单",
      ".ob clr - 清空名单（管理员）"
    ].join("\n")
  }

  async handleInitiativeRoll(e:DiceEvent, raw = "") {
    const name = this.getUserName(e)
    const bonus = Number(String(raw || "").match(/[+\-]?\d+/)?.[0] || 0)
    const roll = this.rollInt(20)
    const total = roll + bonus
    if (!e?.group_id) return `${name} 先攻：1D20[${roll}]${bonus >= 0 ? "+" : ""}${bonus}=${total}`
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = String(e.group_id)
    state.groups[groupId] ||= {}
    state.groups[groupId].initiative ||= []
    const item = { name, value: total, userId: String(e.user_id || "") }
    const index = state.groups[groupId].initiative.findIndex(old => old.userId && old.userId === item.userId)
    if (index >= 0) state.groups[groupId].initiative[index] = item
    else state.groups[groupId].initiative.push(item)
    await this.writeState(state, config)
    return `${name} 先攻：1D20[${roll}]${bonus >= 0 ? "+" : ""}${bonus}=${total}\n已写入当前群先攻列表。`
  }

  readLogLines(file:string) {
    if (!file || !fs.existsSync(file)) return []
    return fs.readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => {
        try { return decodeDiceLogLine(JSON.parse(line)) } catch { return null }
      })
      .filter((line):line is DiceLogLine=>line!==null)
  }

  getLogStatus(e:DiceEvent) {
    const config = this.getConfig()
    if (!e?.group_id) return "log 只能在群聊中使用。"
    const group = this.readState(config).groups?.[String(e.group_id)]
    const log = group?.log
    if (!log) return "当前群还没有 log。"
    const count = this.readLogLines(log.file).length
    const history = [...(group?.logs || [])]
      .filter(item => item?.file && item.file !== log.file)
      .slice(-5)
      .reverse()
    return [
      `log 状态：${log.active ? "记录中" : "已结束"}`,
      `标题：${log.title || "未命名"}`,
      `开始：${log.startedAt || "未知"}`,
      log.endedAt ? `结束：${log.endedAt}` : "",
      `消息数：${count}`,
      history.length ? `历史团录：\n${history.map((item, index) => `${index + 1}. ${item.title || "未命名"}（${item.startedAt || "时间未知"}）`).join("\n")}\n导出历史：.log export 序号` : ""
    ].filter(Boolean).join("\n")
  }

  resolveLogForExport(group:DiceGroup = {}, raw = "") {
    return resolveSharedLogForExport(group, raw)
  }

  async sendCompleteFile(e:DiceEvent, file:string, options:{maxMb?:number} = {}) {
    const config = this.getConfig()
    const stat = fs.statSync(file)
    const maxMb = safeNumber(options.maxMb, config.logExportMaxMb, 1, 100)
    const maxBytes = maxMb * 1024 * 1024
    if (stat.size > maxBytes) throw new Error(`文件 ${Math.ceil(stat.size / 1024 / 1024)}MB，超过 ${maxMb}MB 的安全发送上限`)
    const name = path.basename(file)
    const errors = []
    const bot = e?.bot || this.bot
    if (e?.group_id && typeof bot?.sendApi === "function") {
      try {
        const encoded = `base64://${fs.readFileSync(file).toString("base64")}`
        const result = await bot.sendApi("upload_group_file", {
          group_id: Number(e.group_id),
          file: encoded,
          name
        })
        if (result?.status === "failed" || (result?.retcode !== undefined && Number(result.retcode) !== 0)) {
          throw new Error(result?.wording || result?.msg || `retcode=${result?.retcode}`)
        }
        return true
      } catch (error) {
        errors.push(sanitizeDiceCommandError(error))
      }
    }
    const target = e?.group || e?.friend
    if (typeof target?.sendFile === "function") {
      try {
        await target.sendFile(`file://${file}`, name)
        return true
      } catch (error) {
        errors.push(sanitizeDiceCommandError(error))
      }
    }
    throw new Error(errors.filter(Boolean).join("；") || "当前适配器没有可用的完整文件上传接口")
  }

  async sendLogFile(e:DiceEvent, file:string, config = this.getConfig()) {
    return await this.sendCompleteFile(e, file, { maxMb: config.logExportMaxMb })
  }

  buildLogText(log:DiceLog, lines:DiceLogLine[]) {
    return renderLogText(log, lines)
  }

  buildLogHtml(log:DiceLog, lines:DiceLogLine[]) {
    return renderLogHtml(log, lines)
  }

  handleLogList(e:DiceEvent) {
    if (!e?.group_id) return "log 只能在群聊中使用。"
    const group = this.readState(this.getConfig()).groups?.[String(e.group_id)] || {}
    const current = group.log?.file ? group.log : null
    const history = [...(group.logs || [])]
      .filter(item => item?.file && item.file !== current?.file)
      .reverse()
    const rows = []
    if (current) {
      const count = this.readLogLines(current.file).length
      rows.push(`▶ 当前：${current.title || "未命名"}（${current.active ? "记录中" : "已结束"}，${count} 条，导出：.log export）`)
    }
    history.slice(0, 10).forEach((item, index) => {
      const count = this.readLogLines(item.file).length
      rows.push(`${index + 1}. ${item.title || "未命名"}（已结束，${count} 条，导出：.log export ${index + 1}）`)
    })
    if (!rows.length) return "本群还没有任何团录。"
    const more = history.length > 10 ? `\n（仅显示最近 10 份，共 ${history.length} 份历史）` : ""
    return `本群团录：\n${rows.join("\n")}${more}`
  }

  async exportLog(e:DiceEvent, raw = "") {
    const config = this.getConfig()
    if (!e?.group_id) return "log 只能在群聊中使用。"
    if (!this.canManageGroupDice(e)) return "只有主人、群主或管理员可以导出跑团 log。"
    const groupId = String(e.group_id)
    const group = this.readState(config).groups?.[groupId] || {}
    // 末尾可带导出格式：.log export [序号|团名] [html]
    const rawTokens = String(raw || "").trim().split(/\s+/).filter(Boolean)
    let wantsHtml = false
    let selector = String(raw || "").trim()
    if (rawTokens.length && /^(html|htm|网页版?)$/i.test(rawTokens[rawTokens.length - 1]!)) {
      wantsHtml = true
      rawTokens.pop()
      selector = rawTokens.join(" ")
    }
    const log = this.resolveLogForExport(group, selector)
    if (selector && !log) return `没有找到团录：${selector}。可先用 .log list 查看历史序号。`
    if (!log?.file) return "当前群还没有可导出的 log。"
    const lines = this.readLogLines(log.file)
    if (!lines.length) return "当前 log 还没有记录到消息。"
    const exportDir = path.join(this.getLogDir(groupId, config), "exports")
    ensureDir(exportDir)
    const safeTitle = String(log.title || "coc-log").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 50)
    const outFile = path.join(exportDir, `${safeTitle}-${Date.now()}.${wantsHtml ? "html" : "txt"}`)
    fs.writeFileSync(outFile, wantsHtml ? this.buildLogHtml(log, lines) : this.buildLogText(log, lines), "utf8")
    try {
      await this.sendLogFile(e, outFile, config)
      // 文件本身就是导出结果；成功时不再补发一条普通聊天，避免用户
      // 把状态文字误认为导出的日志正文。
      return ""
    } catch (error) {
      this.logger?.warn?.(`[骰娘] log 文件发送失败: ${diceError(error)}`)
      return `log 文本已经生成，但文件发送失败：${sanitizeDiceCommandError(error)}。没有把截断内容当作完整导出。`
    } finally {
      try { fs.rmSync(outFile, { force: true }) } catch {}
    }
  }

  getUserName(e:DiceEvent) {
    const userId = String(e?.user_id || e?.sender?.user_id || "")
    const state = this.readState()
    const user = state.users?.[userId]
    return user?.nickname || e?.sender?.card || e?.sender?.nickname || userId || "调查员"
  }

  ensureUser(state:DiceState, e:DiceEvent) {
    const userId = String(e?.user_id || e?.sender?.user_id || "")
    if (!state.users[userId]) {
      state.users[userId] = {
        nickname: e?.sender?.card || e?.sender?.nickname || userId,
        activeCard: "默认",
        cards: { "默认": { name: e?.sender?.card || e?.sender?.nickname || "调查员", attrs: {}, skills: {} } }
      }
    }
    const user = state.users[userId]
    user.cards ||= {}
    user.activeCard ||= Object.keys(user.cards)[0] || "默认"
    if (!user.cards[user.activeCard]!) user.cards[user.activeCard] = { name: user.nickname || "调查员", attrs: {}, skills: {} }
    if (typeof user.locked === "boolean") {
      for (const card of Object.values(user.cards)) {
        if (card && typeof card === "object" && card.locked === undefined) card.locked = user.locked
      }
      delete user.locked
    }
    return user
  }

  /** sealdice 代骰：命令里首位 @某人（不含骰子）→ 以对方身份掷骰/取卡 */
  resolveDelegate(e:DiceEvent) {
    const ids = this.getMentionedUserIds(e)
    if (!ids.length) return { event: e, delegated: false }
    return { event: this.getEventForUser(e, ids[0]!), delegated: true, userId: ids[0] }
  }

  getEventForUser(e:DiceEvent, userId:string) {
    return {
      ...e,
      user_id: userId,
      sender: {
        ...(e?.sender || {}),
        user_id: userId,
        card: "",
        nickname: String(userId)
      }
    }
  }

  getMentionedUserIds(e:DiceEvent) {
    return collectMentionTargetIds(e, e?.bot?.uin || this.bot?.uin)
  }

  rollExpression(expr = "1d100", config = this.getConfig(), random = secureDiceRandom) {
    return rollDiceExpression(expr || "1d100", config, typeof random === "function" ? random : secureDiceRandom)
  }

  /** 团录检定统计（sealdice .stat log）：从团录 NDJSON 统计各角色检定/成败 */
  handleStat(e:DiceEvent, raw = "") {
    const config = this.getConfig()
    if (!e?.group_id) return "统计只能在群聊中使用。"
    const text = String(raw || "").trim()
    const group = this.readState(config).groups?.[String(e.group_id)] || {}
    const current = group.log?.file ? group.log : null
    const history = [...(group.logs || [])].filter(item => item?.file).reverse()
    let log = null
    let title = ""
    if (!text || /^(current|当前|log|最近)$/i.test(text)) {
      log = current || history[0] || null
      title = log?.title || ""
    } else if (/^\d+$/.test(text)) {
      log = history[Number(text) - 1] || null
      title = log?.title || ""
    } else {
      log = [current, ...history].filter((item):item is DiceLog=>item!==null).find(item => String(item.title || "") === text) || null
      title = text
    }
    if (!log?.file) return "没有找到可统计的团录（.log list 查看序号），或该团录还没有检定记录。"
    const lines = this.readLogLines(log.file).filter(item => item.type === "dice_result" && item.name)
    const byName = new Map()
    for (const line of lines) {
      const entry = byName.get(line.name) || { total: 0, crit: 0, fumble: 0, pass: 0 }
      entry.total += 1
      if (String(line.content).includes("大成功")) entry.crit += 1
      if (String(line.content).includes("大失败")) entry.fumble += 1
      if (/(极难成功|困难成功|成功)/.test(String(line.content)) && !String(line.content).includes("失败")) entry.pass += 1
      byName.set(line.name, entry)
    }
    if (!byName.size) return `团录「${title || log.title || "未命名"}」里还没有检定记录（.ra/.sc 等结果会被记入）。`
    const rows = [...byName.entries()]
      .sort((a, b) => b[1].total - a[1].total)
      .map(([name, v], i) => `${i + 1}. ${name}：检定 ${v.total} 次，成功 ${v.pass}，大成功 ${v.crit}，大失败 ${v.fumble}`)
    return `团录「${title || log.title || "未命名"}」检定统计：\n${rows.join("\n")}`
  }

  /** .who a b c：随机打乱/分配（sealdice ext_story） */
  handleWho(e:DiceEvent, raw = "") {
    const items = String(raw || "").split(/[\s,，、]+/).filter(Boolean)
    if (items.length < 2) return "格式：.who 选项1 选项2 选项3 …（随机打乱顺序，常用作身份/顺序分配）"
    const pool = [...items]
    const shuffled:(string|undefined)[] = []
    while (pool.length) shuffled.push(pool.splice(Math.floor(secureDiceRandom() * pool.length), 1)[0])
    return `随机分配结果：\n${items.map((item, i) => `${item} → ${shuffled[i]}`).join("\n")}`
  }

  /** .ping：存活检测（sealdice ext_fun） */
  handlePing(e:DiceEvent) {
    const uptime = process.uptime()
    const mm = Math.floor(uptime / 60)
    return `pong！Hespera在线，已运行 ${mm >= 60 ? `${Math.floor(mm / 60)}时${mm % 60}分` : `${mm}分钟`}。`
  }

  // ── 组队系统（sealdice ext_core_team：.team 名 add/del/clear/call/draw/ra/rc）──
  getTeamMap(e:DiceEvent, state:DiceState|null = null, config:DiceConfig|null = null) {
    config = config || this.getConfig()
    const groupId = String(e?.group_id || "private")
    const full = state || this.readState(config)
    full.groups[groupId] ||= {}
    full.groups[groupId].teams ||= {}
    return { teams: full.groups[groupId].teams, groupId, state: full, config }
  }

  async handleTeam(e:DiceEvent, raw = "") {
    const config = this.getConfig()
    if (!e?.group_id) return "组队只能在群聊中使用。"
    const text = String(raw || "").trim()
    const { teams, state } = this.getTeamMap(e, null, config)
    if (!text || /^(list|列表|帮助|help)$/i.test(text)) {
      const names = Object.keys(teams)
      if (!names.length) return "当前群还没有团队。用法：.team 队名 add @成员 ｜ .team 队名 ra 技能 ｜ .team 队名 draw 2"
      return names.map(name => `【${name}】${teams[name]!.length} 人：${teams[name]!.map(id => this.getUserName({ ...(e.group_id!==undefined?{group_id:e.group_id}:{}), user_id: id, sender: {} })).join("、")}`).join("\n")
    }
    const match = text.match(/^(\S+)\s+([\s\S]+)$/)
    if (!match) return "用法：.team 队名 add @成员 ｜ del @成员 ｜ clear ｜ call ｜ draw [N] ｜ st ｜ ra/rc 技能"
    const teamName = match[1]!.slice(0, 30)
    const action = match[2]!.trim()
    const members = () => teams[teamName] || []
    const ensureTeam = () => { teams[teamName] ||= []; return teams[teamName] }

    if (/^add/i.test(action)) {
      const ids = this.getMentionedUserIds(e)
      const botId = String(e?.bot?.uin || this.bot?.uin || "")
      const valid = ids.filter(id => id !== botId)
      if (!valid.length) return "必须 @ 至少一名成员（不能是骰子自己或@全体）。"
      const team = ensureTeam()
      for (const id of valid) if (!team.includes(id)) team.push(id)
      await this.writeState(state, config)
      return `已添加 ${valid.length} 名玩家至团队 ${teamName}（现 ${team.length} 人）。`
    }
    if (/^(del|rm|delete|remove)/i.test(action)) {
      if (!teams[teamName]) return `没有叫 ${teamName} 的团队，或它已被清除。`
      const ids = this.getMentionedUserIds(e)
      const before = teams[teamName]!.length
      teams[teamName] = teams[teamName].filter(id => !ids.includes(id))
      await this.writeState(state, config)
      return `已从团队 ${teamName} 删除 ${before - teams[teamName]!.length} 名玩家（现 ${teams[teamName]!.length} 人）。`
    }
    if (/^clear/i.test(action)) {
      if (!teams[teamName]) return `没有叫 ${teamName} 的团队，或它已被清除。`
      delete teams[teamName]
      await this.writeState(state, config)
      return `清空了团队 ${teamName}。`
    }
    if (/^call/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      return `呼叫 ${teamName}：` + team.map(id => `[CQ:at,qq=${id}]`).join(" ")
    }
    if (/^draw/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      const count = Math.min(team.length, Math.max(1, Number(action.match(/\d+/)?.[0]) || 1))
      const pool = [...team]
      const picked = []
      while (picked.length < count) picked.push(pool.splice(Math.floor(secureDiceRandom() * pool.length), 1)[0])
      return (count === 1
        ? `从团队 ${teamName} 中随机抽取到：` + picked.map(id => `[CQ:at,qq=${id}]`).join(" ")
        : `从团队 ${teamName} 中随机抽取 ${count} 名成员：` + picked.map(id => `[CQ:at,qq=${id}]`).join(" "))
    }
    if (/^(st|show|查看)$/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      return `队伍 ${teamName} 的属性：\n` + team.map(id => {
        const userEvent = this.getEventForUser(e, id)
        return `${this.getUserName(userEvent)}：${this.renderCard(userEvent, this.getActiveCard(userEvent, state), config).split("\n").slice(2).join("；")}`
      }).join("\n")
    }
    if (/^(ra|rc|检定)\b/i.test(action) || /^ra/i.test(action) || /^rc/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      const expr = action.replace(/^(ra|rc|检定)\s*/i, "")
      const lines = []
      for (const id of team) {
        const userEvent = this.getEventForUser(e, id)
        try {
          lines.push(this.rollCheckObject(userEvent, expr || "斗殴"))
        } catch { }
      }
      if (!lines.length) return "团队检定没有产生任何结果，请检查技能名。"
      return `团队 ${teamName} 检定 ${expr}：\n` + lines.map(l => `${l.name}：${l.diceText}=${l.roll}/${l.target} ${l.level}`).join("\n")
    }
    // 无动作：视为创建/查看
    ensureTeam()
    await this.writeState(state, config)
    return `团队 ${teamName} 已就绪（现 ${teams[teamName]!.length} 人）。add @成员 添加；ra 技能 全队检定。`
  }

  async handleHiddenCheck(e:DiceEvent, raw = "", options:DiceCheckOptions = {}) {
    const config = this.getConfig()
    if (!config.allowHiddenRoll) return "当前未开启暗骰。"
    const text = String(raw || "").trim()
    const normalizedText = normalizeDiceExpression(text)
    const isRollExpression = !text || /^(\d+#)?[0-9dklhmaxinop+\-*/%().]+(#\d+)?$/.test(normalizedText)
    const result = isRollExpression ? this.handleRoll(e, text || "1d100") : this.handleCheck(e, text, options)
    const publicText = renderTemplate(config.templates.hiddenPublic, { name: this.getUserName(e), result })
    const privateText = renderTemplate(config.templates.hiddenPrivate, { name: this.getUserName(e), result })
    try {
      if(e.user_id===undefined)throw new Error("无法识别私聊用户")
      const friend = e.bot?.pickFriend?.(e.user_id) || this.bot?.pickFriend?.(e.user_id)
      if (!friend?.sendMsg) throw new Error("无法取得私聊对象")
      await friend.sendMsg(privateText)
      return publicText
    } catch (error) {
      this.logger?.warn?.(`[骰娘] 暗骰私聊失败: ${diceError(error)}`)
      return `${publicText}\n但私聊发送失败，请确认已添加好友或允许临时会话。`
    }
  }

  async handleEn(e:DiceEvent, raw = "") {
    const config = this.getConfig()
    const text = String(raw || "").trim()
    // 批量成长：.en 技能1 技能2 …（全部按人物卡数值结算，sealdice 语义）
    const tokens = text.split(/[\s,，]+/).filter(Boolean)
    // sealdice：.en 技能[值] +成功成长值 / +失败成长值/成功成长值
    const gainToken = text.match(/\+([^\s+/]+)(?:\/([^\s+/]+))?\s*$/)
    const tokensBase = gainToken ? text.slice(0, text.lastIndexOf(gainToken[0])).split(/[\s,，]+/).filter(Boolean) : tokens
    const skillTokens = tokensBase.filter(token => !/^\d+$/.test(token) && !/^\+/.test(token))
    const numberTokens = tokensBase.filter(token => /^\d+$/.test(token))
    if (gainToken && skillTokens.length >= 2) {
      return "带自定义成长值（+N）的批量成长暂不支持，请逐个 .en，或用 .en 技能1 技能2 走默认 +1d10。"
    }
    if (skillTokens.length >= 2) {
      if (numberTokens.length) return "批量成长按人物卡数值结算，不带数值；请写 .en 技能1 技能2，或逐个 .en 技能 数值。"
      const state = this.readState(config)
      const card = this.getActiveCard(e, state)
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      const lines = []
      let changed = false
      for (const token of skillTokens.slice(0, 20)) {
        const rawKey = normalizeSkillName(token)
        const attr = ATTR_ALIASES[token] || ATTR_ALIASES[rawKey]
        const storedValue = attr ? card.attrs?.[attr] : sealSkillLookupKeys(rawKey).reduce<number|undefined>((found, k) => found ?? card.skills?.[k], undefined)
        const target = Number(storedValue)
        if (!Number.isFinite(target)) {
          lines.push(`${token}：找不到技能值，请先 .st ${token} 60`)
          continue
        }
        const roll = this.rollD100(0).value
        const success = roll > target
        const gain = success ? numericDiceTotal(this.rollExpression("1d10", config).total) : 0
        let result = "成长失败"
        if (success) {
          const after = target + gain
          if (attr) card.attrs[attr] = after
          else card.skills[rawKey] = after
          changed = true
          result = `成长成功，增加 ${gain}（${target}→${after}，已写入人物卡）`
        }
        lines.push(renderTemplate(config.templates.en, {
          name: this.getUserName(e),
          skill: token,
          target,
          roll,
          result
        }))
      }
      if (changed) await this.writeState(state, config)
      return lines.join("\n")
    }
    // 有自定义成长值(+N/+F/S)时先剥离，避免 +1/2 被当数值 token 解析
    const parsed = this.parseCheckArgs(gainToken ? tokensBase.join(" ") : raw)
    // sealdice 代骰：.en 技能 @某人 → 成长对方的卡（读写都用对方事件）
    const enDelegate = this.resolveDelegate(e)
    const enEvent = enDelegate.event
    const state = this.readState(config)
    const card = this.getActiveCard(enEvent, state)
    const rawKey = normalizeSkillName(parsed.skill)
    const attr = ATTR_ALIASES[parsed.skill] || ATTR_ALIASES[rawKey]
    // sealdice 语义：成长按"当前值"=卡值优先，未录但有官方默认(如 神秘学=5)时按默认值
    const storedValue = attr
      ? card.attrs?.[attr]
      : sealSkillLookupKeys(rawKey).reduce<number|undefined>((found, k) => found ?? card.skills?.[k], undefined) ?? this.getTargetValue(parsed.skill, NaN, enEvent)
    const key = rawKey
    const usesCardValue = !Number.isFinite(Number(parsed.target))
    const target = usesCardValue ? Number(storedValue) : Number(parsed.target)
    if (!Number.isFinite(target)) return `找不到「${parsed.skill}」的技能值。请写成：.en ${parsed.skill} 60`
    if (usesCardValue && this.isCardLocked(card)) return this.lockedCardReply(card)
    const roll = this.rollD100(0).value
    const success = roll > target
    // sealdice 语义：成功加 <成功成长值>（默认 1d10），失败加 <失败成长值>（默认 0）
    const successGain = gainToken ? numericDiceTotal(this.rollExpression(gainToken[1], config).total) : numericDiceTotal(this.rollExpression("1d10", config).total)
    const failGain = gainToken && gainToken[2] ? numericDiceTotal(this.rollExpression(gainToken[2], config).total) : 0
    const gain = success ? successGain : failGain
    let result = gain > 0 ? `成长失败，但按设定增加 ${gain}` : "成长失败"
    if (success && usesCardValue) {
      const after = Number(storedValue) + gain
      if (attr) card.attrs[attr] = after
      else card.skills[key] = after
      await this.writeState(state, config)
      result = `成长成功，增加 ${gain}（${target}→${after}，已写入人物卡）`
    } else if (success) {
      result = `成长成功，增加 ${gain}（使用临时技能值，未修改人物卡）`
    } else if (!success && failGain > 0 && usesCardValue) {
      const after = Number(storedValue) + failGain
      if (attr) card.attrs[attr] = after
      else card.skills[key] = after
      await this.writeState(state, config)
      result = `成长失败，按 +失败/成功 设定增加 ${failGain}（${target}→${after}，已写入人物卡）`
    }
    return renderTemplate(config.templates.en, {
      name: this.getUserName(enEvent),
      skill: parsed.skill,
      target,
      roll,
      result
    })
  }

  showHelp(topic = "") {
    const lines = [
      "COC 骰娘（发 .骰规则 查看规则包管理命令）：",
      ".r[表达式] - 普通掷骰，如 .r1d100 / .r 2d6+3 / .r 3#1d100 / .r2d10#3",
      "复杂表达式：支持多层括号、四则运算、取余和多个骰组，如 .r ((2d6+3)*2)%5、.r (1d8+1d4)*2",
      "进阶骰法：也支持取高/取低/丢高/丢低，如 .r 4d6kh3、.r 10d6dl2",
      "比较计数：末尾加 <60/>=4 等对每个骰子判定，如 .r 3d100<60（✓/✗+成功数）、.r 6d6a4（=6d6>4）",
      ".bp[数量] / .pp[数量] - 奖励骰 / 惩罚骰掷骰",
      ".ra 技能 60 - COC 检定；.rb/.rp 或 .ra+1/.ra-1 为奖励/惩罚骰",
      ".rav A 60 vs B 50 - 对抗检定；也支持 .rav 斗殴 @对方",
      ".rh 技能 60 - 暗检定，结果私聊",
      ".sc 1/1d6 60 - SAN Check",
      ".en 技能 60 - 成长检定",
      ".coc7[数量] / .天命[数量] - 生成 COC7 属性，如 .coc5 / .天命5",
      ".st - 查看卡；.st STR=50 侦查=60 / .st san-1 - 录卡或增减",
      ".pc list/new/use/del/tag/lock - 人物卡管理",
      ".nn 昵称 - 设置骰娘显示名并同步QQ群名片（需 .sn on 开启同步）",
      ".sn on/off - 开/关自动群名片同步：把角色卡名/骰娘昵称同步为自己的QQ群名片",
      ".reply on/off - 管理员开启或关闭当前群骰娘回复",
      ".骰娘 开/关/状态（.bot on/off 同义）- 管理员按群开关骰娘功能，关闭后本群骰命令静默放行",
      ".骰娘 跑团AI 开/关/状态 - 跑团记录(.log)期间 AI 是否静音；开=AI 继续活动（当玩家围观跑团用）",
      ".jrrp - 今日人品；.db [STR SIZ] - 伤害加值",
      ".ti / .li - 临时疯狂 / 总结疯狂",
      ".setcoc [规则] - 查看或设置当前群规则",
      ".dnd[数量] / .namednd[数量] - DND 属性与随机姓名",
      ".rc 敏捷 优势 +3 / .ri +3 / .init list - DND 检定与先攻",
      ".buff / .ss / .cast / .longrest / .ds - DND Buff、法术位、长休、死亡豁免",
      ".ww / .dx / .ek / .ekgen / .rsr - 其它规则基础骰与随机选择",
      ".find 关键词 - 搜索本地词条；.set d20 - 设置默认骰",
      ".draw 牌组 - 抽牌；.draw keys/list/search/desc/reload - 牌堆管理",
      ".骰规则帮助 - 固定点命令的 YAML 规则包、角色权限与团务系统",
      ".log new [标题] / .log on / .log off / .log status / .log export [历史序号] / .log end - 跑团记录与完整文件导出"
    ]
    const key = String(topic || "").trim().toLowerCase()
    if (!key) return lines.join("\n")

    // 扩展系统有独立详表
    const extended:Record<string,string> = {
      ww: [
        "WoD 黑暗世界骰池（.ww）：",
        "用法：.ww [骰数] [难度N | >=N | tnN] [aN | againN | 爆骰N]",
        "掷 N 颗 D10：每颗 ≥难度（默认 8）记 1 个成功；每颗 1 抵消 1 个成功；",
        "一个成功都没有且有 1 → 大失败。aN 是再骰线（正规 WoD 只有 8/9/10-again）：≥N 的骰子补掷。",
        "示例：.ww 8 ｜ .ww 8 难度9 ｜ .ww 10 a10",
        "只想数「几颗骰子大于某数」？那不是 WoD，用比较计数：.r 8d10>4"
      ].join("\n"),
      dx: [
        "DX 暴击链（.dx，无限规则风格）：",
        "用法：.dx [骰数] [暴击线C，默认10]",
        `掷 N 颗 D10：≥暴击线的骰子凑成下一轮继续掷并各记 10 点；无暴击的那轮取最高骰面；总合为达成值。`,
        "示例：.dx 5 ｜ .dx 5 8"
      ].join("\n"),
      rsr: [
        "随机选择（.rsr）：",
        "用法：.rsr 选项A 选项B 选项C（空格或逗号分隔）",
        "从给出的选项里随机选一个，适合「去哪/谁上」这类裁决。"
      ].join("\n"),
      ek: [
        "永恒幻梦（.ek / .ekgen）：",
        ".ek [表达式] - 用标准掷骰表达式掷一次（默认 1d100）",
        ".ekgen - 生成六维属性：体魄/灵巧/感知/意志/学识/魅力（2d6+3）"
      ].join("\n")
    }
    const aliasMap:Record<string,string> = { wod: "ww", "骰池": "ww", 无限: "dx", 随机: "rsr", 选择: "rsr", 幻梦: "ek", ekgen: "ek" }
    const extendedKey = extended[key] ? key : aliasMap[key]
    if (extendedKey) return extended[extendedKey]

    // 通用主题：按行首命令词前缀过滤主帮助（仅拉丁命令词）
    const clean = key.replace(/[^a-z]/gi, "")
    const matched = clean ? lines.filter(line => {
      const head = line.match(/^\.([a-z]+)/i)
      return head && head[1]!.startsWith(clean)
    }) : []
    if (matched.length) return `【${topic} 相关命令】\n${matched.join("\n")}\n（完整帮助：.骰娘帮助）`
    return `没有找到「${topic}」相关的主题，常用主题：.help ra / .help sc / .help log / .help st / .help ww / .help dx\n${lines.join("\n")}`
  }
}



function decodeDiceConfig(raw:Record<string,unknown>):Partial<typeof DEFAULT_CONFIG>{const result:Partial<typeof DEFAULT_CONFIG>={};for(const [key,value] of Object.entries(DEFAULT_CONFIG))if(key!=="templates"&&typeof raw[key]===typeof value)Object.assign(result,{[key]:raw[key]});return result}
