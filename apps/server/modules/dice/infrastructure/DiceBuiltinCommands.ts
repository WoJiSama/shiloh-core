import type {DiceCard,DiceCheckOptions,DiceRoll,DiceState,DiceUser} from '../../../../../packages/core/contracts/dice.js'
import {SEAL_COC_DEFAULT_SKILLS} from '../domain/sealCocDefaults.js'
import {resolveSealSkillName,sealSkillLookupKeys} from '../domain/sealSkillAliases.js'
import {normalizeDiceExpression,splitDiceRounds} from '../domain/diceExpression.js'
import {
  DEFAULT_TEMPLATES, DEFAULT_CHECK_LEVELS, DEFAULT_TEMP_INSANITY, DEFAULT_INDEFINITE_INSANITY,
  mergeDiceReplyConfig, pickCheckTemplate, pickJrrpComment, cocRankToCompareRank
} from '../domain/diceReplyCatalog.js'
import {diceError,numericDiceTotal} from './diceDecoders.js'

type CommandConfig = ReturnType<typeof mergeDiceReplyConfig> & {
  enabled: boolean
  defaultRule: string
  maxRounds: number
  maxDiceCount: number
}

export const ATTR_ALIASES:Record<string,string> = {
  力量: "STR", str: "STR", STR: "STR",
  体质: "CON", con: "CON", CON: "CON",
  体型: "SIZ", siz: "SIZ", SIZ: "SIZ",
  敏捷: "DEX", dex: "DEX", DEX: "DEX",
  外貌: "APP", app: "APP", APP: "APP",
  智力: "INT", int: "INT", INT: "INT",
  意志: "POW", pow: "POW", POW: "POW",
  教育: "EDU", edu: "EDU", EDU: "EDU",
  幸运: "LUCK", luck: "LUCK", LUCK: "LUCK",
  理智: "SAN", san: "SAN", SAN: "SAN",
  hp: "HP", HP: "HP", mp: "MP", MP: "MP"
}

const DND_ATTRS = ["力量", "敏捷", "体质", "智力", "感知", "魅力"]

const COC_PRIMARY_ATTRS = ["STR", "CON", "SIZ", "DEX", "APP", "INT", "POW", "EDU"]

const COC_DISPLAY_ATTRS = [...COC_PRIMARY_ATTRS, "LUCK", "SAN", "HP", "MP"]

const COC_ATTR_LABELS:Record<string,string> = {
  STR: "力量",
  CON: "体质",
  SIZ: "体型",
  DEX: "敏捷",
  APP: "外貌",
  INT: "智力",
  POW: "意志",
  EDU: "教育",
  LUCK: "幸运",
  SAN: "理智",
  HP: "体力",
  MP: "魔法"
}

const DND_NAMES = [
  "Alden", "Bran", "Cedric", "Daria", "Elara", "Finn", "Garrick", "Helena",
  "Iris", "Joran", "Kael", "Lyra", "Mira", "Nolan", "Orin", "Rhea",
  "Seren", "Talia", "Ulric", "Vera"
]

// .name 随机姓名库（中/英/日）
const NAME_BANKS:Record<string,{label:string;first:string[];last:string[]}> = {
  zh: {
    label: "中文",
    first: "伟芳娜秀敏静丽强磊军洋勇艳杰娟涛明超霞平刚玉兰凤洁梅琳云莲真雪荣佳嘉琼勤珍贞莉璐娅琦晶妍茜秋珊莎锦青倩婷婉娴瑾颖露瑶怡雁蓓仪荷丹蓉眉君琴蕊薇菁梦岚苑婕馨瑗韵融园艺咏卿聪澜纯毓悦昭冰爽琬茗羽希宁欣飘育滢馥筠柔竹凝晓欢霄枫芸菲寒伊亚宜可姬舒影荔枝思".split(""),
    last: "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾萧田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤常乔贺赖龚文".split("")
  },
  en: {
    label: "英文",
    first: ["James", "Mary", "Robert", "Patricia", "John", "Jennifer", "Michael", "Linda", "David", "Elizabeth", "William", "Susan", "Richard", "Jessica", "Joseph", "Sarah", "Thomas", "Karen", "Charles", "Lisa", "Daniel", "Nancy", "Matthew", "Betty", "Anthony", "Sandra", "Mark", "Ashley", "Steven", "Emily", "Andrew", "Donna", "Joshua", "Michelle", "Kevin", "Carol", "Brian", "Amanda", "George", "Melissa", "Timothy", "Deborah", "Ronald", "Stephanie", "Jason", "Rebecca", "Edward", "Sharon", "Jeffrey", "Laura"],
    last: ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Wilson", "Anderson", "Taylor", "Thomas", "Moore", "Jackson", "Martin", "Lee", "Thompson", "White", "Harris", "Clark", "Lewis", "Robinson", "Walker", "Young", "Allen", "King", "Wright", "Scott", "Green", "Baker", "Adams", "Nelson", "Hill", "Campbell", "Mitchell", "Roberts", "Carter", "Phillips", "Evans", "Turner", "Parker", "Collins", "Edwards", "Stewart", "Morris", "Murphy", "Cook", "Rogers", "Peterson", "Cooper"]
  },
  jp: {
    label: "日文",
    last: ["佐藤", "鈴木", "高橋", "田中", "渡辺", "伊藤", "山本", "中村", "小林", "加藤", "吉田", "山田", "佐々木", "中野", "松本", "井上", "木村", "林", "斎藤", "清水", "山口", "森", "阿部", "池田", "橋本", "石川", "山下", "中島", "石井", "小川", "藤田", "岡田", "村上", "長谷川", "近藤", "藤井", "青木", "福田", "西村", "藤本"],
    first: ["太郎", "花子", "一郎", "美咲", "健太", "陽菜", "翔太", "さくら", "大輔", "愛", "悠真", "結衣", "蓮", "陽菜", "樹", "芽衣", "翼", "千夏", "奏太", "美月", "和也", "朋美", "亮介", "由美", "拓海", "彩", "駿", "凛", "颯太", "智子", "陽介", "麻衣", "裕樹", "千尋", "淳", "奈々", "孝史", "美穂", "剛", "杏"]
  }
}

const COC_DEFAULT_SKILLS = SEAL_COC_DEFAULT_SKILLS

export function safeNumber(value:unknown, fallback:number, min:number, max:number) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

export function normalizeSkillName(name = "") {
  return String(name || "").trim().replace(/[：:=]\s*\d+$/, "").trim()
}

function formatUpdates(updates:[string,number][] = []) {
  return updates.map(([k, v]) => `${k}=${v}`).join("，")
}

export function renderTemplate(template:unknown, values:Record<string,unknown> = {}) {
  return String(template || "").replace(/\{([A-Za-z0-9_]+)\}/g, (_, key) => {
    const value = values[key]
    return value === undefined || value === null ? "" : String(value)
  })
}

export abstract class DiceBuiltinCommands<Subject, Config extends CommandConfig> {
  abstract getConfig(): Config
  abstract readState(config?: Config): DiceState
  abstract ensureUser(state: DiceState, subject: Subject): DiceUser
  abstract getUserName(subject: Subject): string
  abstract getMentionedUserIds(subject: Subject): string[]
  abstract canManageGroupDice(subject: Subject): boolean
  abstract getTodayKey(date: Date, config: Config): string
  abstract setGroupCardName(subject: Subject, name: string): Promise<boolean>
  abstract syncAutoGroupCard(subject: Subject, name: string, state?: DiceState | null, config?: Config): Promise<string>
  abstract rollExpression(expression?: string, config?: Config, random?: () => number): DiceRoll
  protected abstract rollInt(sides: number): number
  protected abstract commandDate(): Date
  protected abstract commandGroupId(subject: Subject): string
  protected abstract commandSubjectId(subject: Subject): string
  protected abstract subjectName(subject: Subject): string | undefined
  protected abstract stripMentions(text?: string): string
  protected abstract resolveCommandDelegate(subject: Subject): {subject: Subject; delegated: boolean}
  protected abstract withSubject(subject: Subject, targetId: string): Subject
  protected abstract readonly groupAdminLabel: string
  protected writeState?(state: DiceState, config: Config): Promise<void>

  protected get bonusDiceLimit(): number | undefined { return undefined }
  protected get acceptsLiteralNoFumble() { return false }

  /**
   * sealdice 内置名片模板（coc7.yaml/dnd5e.yaml 的 sn 段）：
   * .sn coc = 「玩家 SAN{理智} HP{生命值}/{生命值上限} DEX{敏捷}」写入群名片
   * 未命中内置模板返回 null，由调用方继续尝试规则包模板/昵称回退。
   */
  async applyBuiltinCardTemplate(subject:Subject, templateName = "") {
    const key = String(templateName || "").trim().toLowerCase()
    if (!["coc", "cocl", "dnd"].includes(key)) return null
    const state = this.readState()
    const card = this.getActiveCard(subject, state)
    const lookup = (...names:string[]) => {
      for (const name of names) {
        for (const bag of [card.attrs || {}, card.skills || {}]) {
          for (const [k, v] of Object.entries(bag)) {
            if (k.toLowerCase() === String(name).toLowerCase() && Number.isFinite(Number(v))) return Number(v)
          }
        }
      }
      return null
    }
    const show = (value:unknown) => (value === null ? "?" : value)
    const player = this.getUserName(subject)
    let text = null
    if (key === "coc") {
      text = `${player} SAN${show(lookup("SAN", "理智"))} HP${show(lookup("HP", "生命值"))}/${show(lookup("HPMAX", "hpmax", "生命值上限"))} DEX${show(lookup("DEX", "敏捷"))}`
    } else if (key === "cocl") {
      text = `${player} san${show(lookup("SAN", "理智"))} hp${show(lookup("HP", "生命值"))}/${show(lookup("HPMAX", "hpmax", "生命值上限"))} dex${show(lookup("DEX", "敏捷"))}`
    } else if (key === "dnd") {
      text = `${player} HP${show(lookup("hp", "生命值"))}/${show(lookup("hpmax", "生命值上限"))} AC${show(lookup("ac"))} DC${show(lookup("dc"))} PP${show(lookup("pp"))}`
    }
    if (text === null) return null
    await this.setGroupCardName(subject, text)
    return text
  }

  handleDnd(_subject:Subject, raw = "") {
    const config = this.getConfig()
    const count = Math.min(config.maxRounds, Math.max(1, Number(normalizeDiceExpression(raw).match(/\d+/)?.[0]) || 1))
    const rows = []
    for (let i = 0; i < count; i += 1) {
      const attrs = DND_ATTRS.map(name => [name, numericDiceTotal(this.rollExpression("4d6kh3", config).total)])
      rows.push(`${count > 1 ? `${i + 1}. ` : ""}${attrs.map(([k, v]) => `${k} ${v}`).join(" / ")}`)
    }
    return renderTemplate(config.templates.dnd, { attributes: rows.join("\n") })
  }

  shouldUseDndCheck(subject:Subject, raw = "") {
    const state = this.readState()
    const groupId = this.commandGroupId(subject)
    const system = state.groups?.[groupId]?.system || ""
    return /^dnd/i.test(system) || /优势|劣势|adv|dis/i.test(String(raw || ""))
  }

  handleDndCheck(subject:Subject, raw = "") {
    const text = String(raw || "").trim()
    let mode = "普通"
    if (/优势|adv/i.test(text)) mode = "优势"
    if (/劣势|dis/i.test(text)) mode = "劣势"
    const bonus = Number(text.match(/[+\-]\d+/)?.[0] || 0)
    const rolls = [this.rollInt(20)]
    if (mode !== "普通") rolls.push(this.rollInt(20))
    const picked = mode === "优势" ? Math.max(...rolls) : mode === "劣势" ? Math.min(...rolls) : rolls[0]!
    const label = text.replace(/优势|劣势|adv|dis|[+\-]\d+/gi, "").trim() || "检定"
    return `${this.getUserName(subject)} 进行 ${label}：${mode}${mode === "普通" ? "" : `[${rolls.join("/")}]`} 1D20=${picked}${bonus >= 0 ? "+" : ""}${bonus}=${picked + bonus}`
  }

  async handleDndUtility(subject:Subject, command = "", raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const user = this.ensureUser(state, subject)
    const card = user.cards[user.activeCard]!
    if (!card.dnd && user.dnd) {
      card.dnd = user.dnd
      delete user.dnd
    }
    card.dnd ||= { buffs: [], spellSlots: {}, deathSaves: { success: 0, failure: 0 } }
    const dnd = card.dnd
    dnd.buffs ||= []
    dnd.spellSlots ||= {}
    dnd.deathSaves ||= { success: 0, failure: 0 }
    const cmd = String(command || "").toLowerCase()
    const text = String(raw || "").trim()
    if (cmd === "buff") {
      if (!text || /^(list|列表)$/i.test(text)) return `当前 Buff：${dnd.buffs.join("，") || "无"}`
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      if (/^(clr|clear|清空)$/i.test(text)) dnd.buffs = []
      else dnd.buffs.push(text.slice(0, 80))
      if (this.writeState) await this.writeState(state, config)
      return `当前 Buff：${dnd.buffs.join("，") || "无"}`
    }
    if (cmd === "ss") {
      const m = text.match(/^(\d+)\s+(\d+)(?:\s*\/\s*(\d+))?$/)
      if (m) {
        if (this.isCardLocked(card)) return this.lockedCardReply(card)
        dnd.spellSlots[m[1]!] = { current: Number(m[2]!), max: Number(m[3]! ?? m[2]!) }
        if (this.writeState) await this.writeState(state, config)
      }
      const slots = Object.entries(dnd.spellSlots).map(([lv, value]) => {
        const slot = typeof value === "object" ? value : { current: Number(value) || 0, max: Number(value) || 0 }
        return `${lv}环:${slot.current}/${slot.max}`
      }).join("，") || "未记录"
      return `法术位：${slots}`
    }
    if (cmd === "cast") {
      const level = String(text.match(/\d+/)?.[0] || "")
      if (!level) return "格式：.cast 环数"
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      const rawSlot = dnd.spellSlots[level]
      const slot = typeof rawSlot === "object" ? rawSlot : { current: Number(rawSlot) || 0, max: Number(rawSlot) || 0 }
      const left = Number(slot.current || 0)
      if (left <= 0) return `${level}环法术位不足。`
      slot.current = left - 1
      dnd.spellSlots[level] = slot
      if (this.writeState) await this.writeState(state, config)
      return `已消耗 ${level} 环法术位，剩余 ${slot.current}/${slot.max}。`
    }
    if (cmd === "longrest") {
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      dnd.deathSaves = { success: 0, failure: 0 }
      for (const [level, value] of Object.entries(dnd.spellSlots)) {
        const slot = typeof value === "object" ? value : { current: Number(value) || 0, max: Number(value) || 0 }
        slot.current = slot.max
        dnd.spellSlots[level] = slot
      }
      if (this.writeState) await this.writeState(state, config)
      return "长休完成：死亡豁免已清空，已记录法术位恢复到上限。"
    }
    if (cmd === "ds") {
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      const roll = this.rollInt(20)
      if (roll === 1) dnd.deathSaves.failure += 2
      else if (roll === 20) dnd.deathSaves.success = 3
      else if (roll >= 10) dnd.deathSaves.success += 1
      else dnd.deathSaves.failure += 1
      if (this.writeState) await this.writeState(state, config)
      return `死亡豁免：1D20=${roll}；成功 ${dnd.deathSaves.success}/3，失败 ${dnd.deathSaves.failure}/3`
    }
    return "DND 命令：.buff / .ss / .cast / .longrest / .ds"
  }

  handleNameDnd(_subject:Subject, raw = "") {
    const count = Math.min(20, Math.max(1, Number(normalizeDiceExpression(raw).match(/\d+/)?.[0]) || 1))
    const names = []
    for (let i = 0; i < count; i += 1) names.push(DND_NAMES[this.rollInt(DND_NAMES.length) - 1])
    return `DND 随机姓名：${names.join("、")}`
  }

  handleName(_subject:Subject, raw = "") {
    const text = String(raw || "").trim()
    let lang = "zh"
    let rest = text
    const langMatch = rest.match(/^(en|english|英文|jp|ja|jpn|日文|日语|zh|cn|chinese|中文)\s*/i)
    if (langMatch) {
      const word = langMatch[1]!.toLowerCase()
      lang = /^(en|english|英文)/i.test(word) || word === "英文" ? "en" : /^(jp|ja|jpn)/i.test(word) || /日/.test(word) ? "jp" : "zh"
      rest = rest.slice(langMatch[0].length)
    }
    const count = Math.min(20, Math.max(1, Number(rest.match(/\d+/)?.[0]) || 5))
    const bank = NAME_BANKS[lang] || NAME_BANKS.zh!
    const names = []
    for (let i = 0; i < count; i += 1) {
      if (lang === "en") {
        names.push(`${bank.first[this.rollInt(bank.first.length) - 1]} ${bank.last[this.rollInt(bank.last.length) - 1]}`)
      } else if (lang === "jp") {
        names.push(`${bank.last[this.rollInt(bank.last.length) - 1]} ${bank.first[this.rollInt(bank.first.length) - 1]}`)
      } else {
        names.push(`${bank.last[this.rollInt(bank.last.length) - 1]}${bank.first[this.rollInt(bank.first.length) - 1]}`)
      }
    }
    return `随机姓名（${bank.label}）：${names.join("、")}`
  }

  handleRsr(_subject:Subject, raw = "") {
    const items = String(raw || "").split(/[,\s，]+/).map(item => item.trim()).filter(Boolean)
    if (!items.length) return "格式：.rsr 选项A 选项B 选项C"
    return `随机选择：${items[this.rollInt(items.length) - 1]}`
  }

  handleWw(_subject:Subject, raw = "") {
    const text = String(raw || "").trim()
    const count = Math.min(100, Math.max(1, Number(text.match(/\d+/)?.[0]) || 1))
    const target = Number(text.match(/(?:>=|难度|tn)\s*(\d+)/i)?.[1] || 8)
    const again = Number(text.match(/(?:again|爆骰|a)\s*(\d+)/i)?.[1] || 0)
    // WoD 的再骰线只有 8/9/10；小阈值几乎都是误把计数语法（如 .ww 6a4）当 WoD 用，直接拦下引导
    if (again >= 2 && again <= 7) {
      return `WoD 没有 ${again}-again（再骰线只有 8/9/10）。\n如果你是想数「几颗骰子大于某数」，用比较计数：.r ${count}d10>${again}\nWoD 完整用法：.help ww`
    }
    const queue = Array.from({ length: count }, () => true)
    const rolls = []
    while (queue.length) {
      queue.shift()
      if (rolls.length >= this.getConfig().maxDiceCount) return `WoD 骰池触发的总骰数超过 ${this.getConfig().maxDiceCount}，已停止，未给出不完整结算。`
      const value = this.rollInt(10)
      rolls.push(value)
      if (again >= 2 && again <= 10 && value >= again) queue.push(true)
    }
    const rawSuccess = rolls.filter(v => v >= target).length
    const ones = rolls.filter(v => v === 1).length
    const success = Math.max(0, rawSuccess - ones)
    const outcome = rawSuccess === 0 && ones > 0 ? "大失败" : success > 0 ? `${success} 成功` : "失败"
    return `WoD 骰池 ${count}D10 难度${target}${again ? `（${again}-again）` : ""}：[${rolls.join(", ")}] 成功 ${rawSuccess} - 1点抵消 ${ones} = ${success}；${outcome}`
  }

  handleDx(_subject:Subject, raw = "") {
    const text = String(raw || "").trim()
    const nums = text.match(/\d+/g)?.map(Number) || []
    const count = Math.min(100, Math.max(1, nums[0] || 1))
    const critical = Math.min(10, Math.max(2, nums[1] || 10))
    let pool = count
    let total = 0
    const rounds = []
    let diceUsed = 0
    while (true) {
      diceUsed += pool
      if (diceUsed > this.getConfig().maxDiceCount) return `DX 暴击链总骰数超过 ${this.getConfig().maxDiceCount}，已停止，未给出不完整达成值。`
      const rolls = Array.from({ length: pool }, () => this.rollInt(10))
      rounds.push(rolls)
      const criticals = rolls.filter(value => value >= critical).length
      if (!criticals) {
        total += Math.max(...rolls)
        break
      }
      total += 10
      pool = criticals
    }
    return `DX 检定 ${count}D10 C${critical}：${rounds.map((rolls, index) => `第${index + 1}轮[${rolls.join(",")}]`).join(" → ")}；达成值 ${total}`
  }

  handleEk(_subject:Subject, raw = "") {
    const config = this.getConfig()
    const expr = String(raw || "").trim() || "1d100"
    const result = this.rollExpression(expr, config)
    return `永恒幻梦：${result.expr}=${result.detail}=${result.total}`
  }

  handleEkgen(_subject:Subject, _raw = "") {
    const attrs = ["体魄", "灵巧", "感知", "意志", "学识", "魅力"].map(name => `${name} ${this.rollInt(6) + this.rollInt(6) + 3}`)
    return `永恒幻梦角色属性：\n${attrs.join(" / ")}`
  }

  isCardLocked(card:DiceCard|undefined) {
    return card?.locked === true
  }

  lockedCardReply(card:DiceCard|undefined) {
    return `人物卡「${card?.name || "当前人物卡"}」已锁定；请先用 .pc unlock 解锁后再修改。`
  }

  getActiveCard(subject:Subject, state = this.readState()) {
    const user = this.ensureUser(state, subject)
    return user.cards[user.activeCard]!
  }

  getTargetValue(skill:string, explicitValue:unknown, subject:Subject) {
    if (Number.isFinite(Number(explicitValue))) return Number(explicitValue)
    const state = this.readState()
    const card = this.getActiveCard(subject, state)
    const key = normalizeSkillName(skill)
    // sealdice 别名（读取侧候选键）：繁体/同义词（偵查/侦察/侦查）命中同一卡值；
    // 写入不归一，保证其他规则体系（如永恒幻梦的「知识」）的原样卡不被改写
    const lookupKeys = sealSkillLookupKeys(key)
    const fromCard = Number(lookupKeys.reduce<number|undefined>((found, k) =>
      found ?? card.skills?.[k] ?? card.attrs?.[ATTR_ALIASES[k] || k], undefined))
    if (Number.isFinite(fromCard)) return fromCard
    // sealdice coc7 语义：常规技能未录卡时按官方默认值判档
    for (const lookupKey of lookupKeys) {
      if (Object.prototype.hasOwnProperty.call(COC_DEFAULT_SKILLS, lookupKey)) {
        const preset = COC_DEFAULT_SKILLS[lookupKey]
        if (Number.isFinite(Number(preset))) return Number(preset)
      }
    }
    const attr = (name:string) => Number(card.attrs?.[ATTR_ALIASES[name] || name])
    // sealdice defaultsComputed：依赖属性的派生默认（属性缺失时不硬造）
    const computed:Record<string,()=>number> = {
      闪避: () => Number.isFinite(attr("DEX")) ? Math.floor(attr("DEX") / 2) : NaN,
      生命值上限: () => Number.isFinite(attr("CON")) && Number.isFinite(attr("SIZ")) ? Math.floor((attr("CON") + attr("SIZ")) / 10) : NaN,
      母语: () => attr("EDU"),
      理智上限: () => Number.isFinite(card.skills?.克苏鲁神话) || Number(card.skills?.克苏鲁神话) === 0 ? 99 - Number(card.skills.克苏鲁神话) : 99
    }
    if (Object.prototype.hasOwnProperty.call(computed, key)) {
      const derived = computed[key]!()
      if (Number.isFinite(derived)) return derived
    }
    return fromCard
  }

  getGroupRule(subject:Subject, config = this.getConfig()) {
    const state = this.readState(config)
    return state.groups?.[this.commandGroupId(subject)]?.rule || config.defaultRule || "coc7"
  }

  normalizeCocRule(rule = "") {
    const text = String(rule || "").toLowerCase()
    if (/^[0-5]$/.test(text)) return text
    if (/coc7|默认|标准/.test(text)) return "0"
    if (/1\/5|五分之一|极难/.test(text)) return "0"
    if (/出1|大成功1|房规1|crit1/.test(text)) return "5"
    if (/不大失败|无大失败/.test(text) || (this.acceptsLiteralNoFumble && /nofumble/.test(text))) return "nofumble"
    return "0"
  }

  isValidCocRule(rule = "") {
    const text = String(rule || "").trim().toLowerCase()
    return /^[0-5]$/.test(text) || /^(coc7|默认|标准|nofumble|不大失败|无大失败|crit1|大成功1|房规1)$/.test(text)
  }

  splitRounds(text = "") {
    return splitDiceRounds(text)
  }

  rollD100(modifier = 0) {
    const ones = this.rollInt(10) - 1
    const tensBase = this.rollInt(10) - 1
    const tensList = [tensBase]
    const extra = Math.abs(Number(modifier) || 0)
    const limit = this.bonusDiceLimit
    if (limit !== undefined && (!Number.isSafeInteger(extra) || extra >= limit)) throw new Error("奖惩骰超过数量限制")
    for (let i = 0; i < extra; i += 1) tensList.push(this.rollInt(10) - 1)
    const pickedTens = modifier > 0 ? Math.min(...tensList) : modifier < 0 ? Math.max(...tensList) : tensBase
    const value = pickedTens === 0 && ones === 0 ? 100 : pickedTens * 10 + ones
    const sign = modifier > 0 ? "奖励骰" : modifier < 0 ? "惩罚骰" : "1D100"
    const diceText = modifier === 0
      ? "1D100"
      : `${sign}[十位:${tensList.map(n => n * 10).join("/")},个位:${ones}]`
    return { value, diceText }
  }

  /** 从检定参数里剥离难度前缀（.ra 困难侦查60 → {skill:侦查, difficulty:2}） */
  extractDifficultyPrefix(text = "") {
    const prefixes = DiceBuiltinCommands.DIFFICULTY_PREFIXES
    for (const prefix of ["大成功", "极难", "極難", "困难", "困難", "常规", "常規"]) {
      if (text.startsWith(prefix)) {
        return { difficulty: prefixes[prefix]!, rest: text.slice(prefix.length) }
      }
    }
    return { difficulty: 0, rest: text }
  }

  static get DIFFICULTY_PREFIXES():Record<string,number> {
    return { "困难": 2, "困難": 2, "极难": 3, "極難": 3, "大成功": 4, "常规": 1, "常規": 1 }
  }

  /**
   * sealdice ResultCheckBase 的忠实移植（dice/ext_coc7.go）。
   * 返回 { rank, criticalSuccessValue }；rank: 4大成功 3极难 2困难 1成功 -1失败 -2大失败
   * difficultyRequired: 0常规 2困难 3极难 4大成功（折算判定线用）
   */
  computeCocRank(d100:number, value:number, normalizedRule = "0", difficultyRequired = 0) {
    let criticalSuccessValue = 1
    let fumbleValue = 100
    let checkVal = value
    if (difficultyRequired === 2) checkVal = Math.floor(value / 2)
    else if (difficultyRequired === 3) checkVal = Math.floor(value / 5)
    else if (difficultyRequired === 4) checkVal = criticalSuccessValue

    let successRank = d100 <= checkVal ? 1 : -1

    switch (normalizedRule) {
      case "0":
        // 规则书：不满50出96-100大失败，满50出100大失败（以折算后判定值为准）
        if (checkVal < 50) fumbleValue = 96
        break
      case "1":
        if (value >= 50) criticalSuccessValue = 5
        if (value < 50) fumbleValue = 96
        break
      case "2":
        criticalSuccessValue = 5
        if (value < criticalSuccessValue) criticalSuccessValue = value
        fumbleValue = 96
        if (value >= fumbleValue) fumbleValue = Math.min(100, value + 1)
        break
      case "3":
        criticalSuccessValue = 5
        fumbleValue = 96
        break
      case "4":
        criticalSuccessValue = Math.min(5, Math.floor(value / 10))
        fumbleValue = Math.min(100, 96 + Math.floor(value / 10))
        break
      case "5":
        criticalSuccessValue = Math.min(2, Math.floor(value / 5))
        fumbleValue = value < 50 ? 96 : 99
        break
      default:
        break
    }

    if (successRank === 1 || d100 <= criticalSuccessValue) {
      if (d100 <= Math.floor(value / 2)) successRank = 2
      if (d100 <= Math.floor(value / 5)) successRank = 3
      if (d100 <= criticalSuccessValue) successRank = 4
    } else if (d100 >= fumbleValue) {
      successRank = -2
    }

    if (normalizedRule === "0" || normalizedRule === "1" || normalizedRule === "2") {
      // 为1必是大成功，即使判定线是0（40周年版 407页）
      if (d100 === 1) successRank = 4
    }
    if (d100 === 100 && normalizedRule === "0") successRank = -2
    if (normalizedRule === "3") {
      // 强行大成功或大失败
      if (d100 <= criticalSuccessValue) successRank = 4
      if (d100 >= fumbleValue) successRank = -2
    }
    return { rank: successRank, criticalSuccessValue }
  }

  judgeCoc(roll:number, target:number, rule = "coc7", difficultyRequired = 0) {
    const value = Number(target)
    if (!Number.isFinite(value) || value < 1) throw new Error("检定值必须是正数")
    const normalizedRule = this.normalizeCocRule(rule)
    const d100 = Number(roll)
    const noFumble = normalizedRule === "nofumble"
    const effectiveRule = noFumble ? "0" : normalizedRule
    const { rank } = this.computeCocRank(d100, value, effectiveRule, difficultyRequired)
    return this.levelTextFromRank((noFumble && rank === -2) ? -1 : rank)
  }

  judgeCocDetails(roll:number, target:number, rule = "coc7", difficultyRequired = 0) {
    const value = Number(target)
    if (!Number.isFinite(value) || value < 1) throw new Error("检定值必须是正数")
    const normalizedRule = this.normalizeCocRule(rule)
    const d100 = Number(roll)
    const noFumble = normalizedRule === "nofumble"
    const effectiveRule = noFumble ? "0" : normalizedRule
    const { rank } = this.computeCocRank(d100, value, effectiveRule, difficultyRequired)
    const displayRank = (noFumble && rank === -2) ? -1 : rank
    return { rank, displayRank, level: this.levelTextFromRank(displayRank) }
  }

  levelTextFromRank(rank:number) {
    const levels = this.getConfig().checkLevels || DEFAULT_CHECK_LEVELS
    if (rank === 4) return levels.critical || "大成功"
    if (rank === 3) return levels.extreme || "极难成功"
    if (rank === 2) return levels.hard || "困难成功"
    if (rank === 1) return levels.success || "成功"
    if (rank === -2) return levels.fumble || "大失败"
    return levels.fail || "失败"
  }

  handleRoll(subject:Subject, raw = "") {
    const config = this.getConfig()
    if (!config.enabled) return "骰娘模块现在没开。"
    const { rounds, expr } = this.splitRounds(this.stripMentions(raw || "1d100"))
    if (rounds > config.maxRounds) return `最多一次掷 ${config.maxRounds} 轮。`
    const rollSubject = this.resolveCommandDelegate(subject).subject
    const name = this.getUserName(rollSubject)
    const results = []
    for (let i = 0; i < rounds; i += 1) {
      const result = this.rollExpression(expr || "1d100", config)
      results.push(renderTemplate(config.templates.roll, { name, ...result }))
    }
    return results.join("\n")
  }

  handleBonusPenaltyRoll(subject:Subject, raw = "", modifier = 1) {
    const config = this.getConfig()
    if (!config.enabled) return "骰娘模块现在没开。"
    const { rounds } = this.splitRounds(raw || "1d100")
    if (rounds > config.maxRounds) return `最多一次掷 ${config.maxRounds} 轮。`
    const name = this.getUserName(subject)
    const results = []
    for (let i = 0; i < rounds; i += 1) {
      const roll = this.rollD100(modifier)
      results.push(renderTemplate(config.templates.bonus, {
        name,
        kind: modifier > 0 ? "奖励骰" : "惩罚骰",
        diceText: roll.diceText,
        value: roll.value
      }))
    }
    return results.join("\n")
  }

  parseCheckArgs(raw = "") {
    let text = String(raw || "").trim()
    let difficulty = 0
    // sealdice 表达式形式：(N)M = N 轮对 M 检定（.ra(1)50 / .rab3(1)50）
    const paren = text.match(/^\((\d+)\)\s*(\d+)$/)
    if (paren) return { skill: "检定", target: Number(paren[2]!), modifier: 0, difficulty: 0, rounds: Number(paren[1]!) }
    // 难度前缀：可能独立成词（.ra 困难 侦查 60）或紧贴技能（.ra 困难侦查60）
    const spaceSplit = text.split(/\s+/)
    const first = this.extractDifficultyPrefix(spaceSplit[0] || "")
    if (first.difficulty) {
      difficulty = first.difficulty
      if (first.rest) spaceSplit[0] = first.rest
      else spaceSplit.shift()
      text = spaceSplit.join(" ")
    } else {
      const compact = this.extractDifficultyPrefix(text)
      if (compact.difficulty && compact.rest && /[\u4e00-\u9fa5A-Za-z]/.test(compact.rest[0]!)) {
        difficulty = compact.difficulty
        text = compact.rest
      }
    }
    const parts = text.split(/\s+/).filter(Boolean)
    // sealdice 多轮前缀：3#技能 / 3# 技能 / #3 技能（.rab#3 的轮数由命令头解析，
    // 这里兜参数区写法，防止 N#/#N 混进技能名）
    let rounds = 0
    if (/^\d+#$/.test(parts[0] || "")) {
      rounds = Number(parts[0]!.slice(0, -1))
      parts.shift()
    } else if (/^#\d+$/.test(parts[0] || "")) {
      rounds = Number(parts[0]!.slice(1))
      parts.shift()
    } else if (parts[0]) {
      const lead = parts[0].match(/^(\d+)#(?=\S)/)
      if (lead) {
        rounds = Number(lead[1]!)
        parts[0] = parts[0]!.slice(lead[0].length)
      }
    }
    let modifier = 0
    let bonusLead = /^(b|奖励|奖励骰)(\d+)?$/i.exec(parts[0] || "")
    if (bonusLead) { modifier = Number(bonusLead[2] || 1); parts.shift() }
    else {
      const penaltyLead = /^(p|惩罚|惩罚骰)(\d+)?$/i.exec(parts[0] || "")
      if (penaltyLead) { modifier = -Number(penaltyLead[2] || 1); parts.shift() }
    }
    // sealdice 技能修正后缀：侦查+10 / 斗殴-5（作用于卡值/默认值/显式值）
    let offset = 0
    const offsetToken = parts.length ? parts[parts.length - 1]!.match(/^([.+\-])(\d+)$/) : null
    if (offsetToken && parts.length >= 2) {
      offset = Number(offsetToken[1]! + offsetToken[2]!)
      parts.pop()
    }
    const splitSkillOffset = (name:string) => {
      const m = String(name || "").match(/^(.+?)([+\-]\d+)$/)
      return m ? { skill: m[1]!, offset: Number(m[2]!) } : { skill: name, offset: 0 }
    }
    // 目标值取最后一个数字/表达式 token（sealdice 值在末尾且支持表达式，如 50+10）
    let valueIndex = -1
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (/^[\d.+\-*/%()dDkhl]+$/.test(parts[i]!) && /\d/.test(parts[i]!)) { valueIndex = i; break }
    }
    if (valueIndex < 0) {
      const compact = parts.join(" ")
      // 紧贴修正优先：侦查+10（避免被末尾数字截断成「侦查+ 对10检定」）
      const compactOffset = compact.match(/^(.+?)([+\-]\d+)$/)
      if (compactOffset && compactOffset[1]!.trim() && !/^[+\-]/.test(compactOffset[1]!.trim())) {
        const base = normalizeSkillName(compactOffset[1]!)
        return { skill: base || "检定", target: NaN, modifier, difficulty, rounds, offset: offset + Number(compactOffset[2]!) }
      }
      const compactMatch = compact.match(/^(.+?)[\s:=：]*(-?\d+)$/)
      if (compactMatch) {
        const split = splitSkillOffset(normalizeSkillName(compactMatch[1]!))
        return { skill: split.skill, target: Number(compactMatch[2]!), modifier, difficulty, rounds, offset: offset + split.offset }
      }
      const split = splitSkillOffset(compact || "检定")
      return { skill: split.skill || "检定", target: NaN, modifier, difficulty, rounds, offset: offset + split.offset }
    }
    let target = Number(parts[valueIndex])
    if (!/^\d+$/.test(parts[valueIndex]!)) {
      try { target = numericDiceTotal(this.rollExpression(parts[valueIndex], this.getConfig()).total) } catch { target = NaN }
    }
    const skillRaw = parts.slice(0, valueIndex).join(" ") || "检定"
    const split = splitSkillOffset(skillRaw)
    return { skill: split.skill || "检定", target, modifier, difficulty, rounds, offset: offset + split.offset }
  }

  handleCheck(subject:Subject, raw = "", options:DiceCheckOptions = {}) {
    const config = this.getConfig()
    if (!config.enabled) return "骰娘模块现在没开。"
    const targetUserId = options.targetUserId || this.getMentionedUserIds(subject)[0]
    const cleanRaw = targetUserId ? this.stripMentions(raw) : raw
    const targetSubject = targetUserId ? this.withSubject(subject, targetUserId) : subject
    const parsed = this.parseCheckArgs(cleanRaw)
    // sealdice 语义：.ra 侦查+10 = 基础值（卡/默认/显式）+ 修正
    const target = Number.isFinite(Number(parsed.target))
      ? Number(parsed.target) + (parsed.offset || 0)
      : (Number.isFinite(this.getTargetValue(parsed.skill, NaN, targetSubject)) ? this.getTargetValue(parsed.skill, NaN, targetSubject) + (parsed.offset || 0) : NaN)
    const modifier = options.modifier ?? parsed.modifier
    if (!Number.isFinite(target)) {
      // 未录卡值：照样掷骰（不过判定线），并提示怎么录入——群里发 .ra格斗 应该有骰可看
      const bare = !String(cleanRaw || "").trim()
      const roll = this.rollD100(modifier)
      const label = bare ? "" : ` ${parsed.skill}`
      return `${this.getUserName(targetSubject)} 进行${label} 检定：${roll.diceText}=${roll.value}（未录卡值，不判档位；录入：.st${label} 60，或带值检定 .ra${label} 60）`
    }
    const difficulty = Number(options.difficulty ?? parsed.difficulty) || 0
    const maxRounds = safeNumber(config.maxRounds, 20, 1, 1000)
    const rounds = Math.max(1, Math.min(maxRounds, Number(options.rounds ?? parsed.rounds) || 1))
    const rule = this.getGroupRule(subject, config)
    const skill = difficulty > 1 ? `${this.difficultyLabel(difficulty)}${resolveSealSkillName(parsed.skill)}` : resolveSealSkillName(parsed.skill)
    const renderOnce = () => {
      const roll = this.rollD100(modifier)
      const level = this.renderCheckLevel(roll.value, target, rule, difficulty)
      // 多轮时用基础单行模板，避免逐轮吐槽文案刷屏
      const template = rounds > 1
        ? (config.templates.check || DEFAULT_TEMPLATES.check)
        : pickCheckTemplate(config.templates, level, config.checkLevels)
      return renderTemplate(template, {
        name: this.getUserName(targetSubject),
        skill,
        target,
        roll: roll.value,
        diceText: roll.diceText,
        level,
        rule
      })
    }
    if (rounds > 1) return Array.from({ length: rounds }, renderOnce).join("\n")
    return renderOnce()
  }

  difficultyLabel(difficulty = 0) {
    return { 2: "困难", 3: "极难", 4: "大成功" }[difficulty] || ""
  }

  /** sealdice GetResultTextWithRequire 语义：难度检定显示"通过/未通过"，大成功/大失败作附加语 */
  renderCheckLevel(rollValue:number, target:number, rule:string, difficulty = 0) {
    if (difficulty > 1) {
      const normalizedRule = this.normalizeCocRule(rule)
      const { rank } = this.computeCocRank(rollValue, target, normalizedRule, difficulty)
      const pass = rank >= difficulty
      const extra = rank === 4 && rank > difficulty ? "（大成功）" : (!pass && rank === -2) ? "（大失败）" : ""
      return `${this.difficultyLabel(difficulty)}检定${pass ? "成功" : "失败"}${extra}`
    }
    return this.judgeCoc(rollValue, target, rule)
  }

  checkLevelRank(level = "") {
    const levels = this.getConfig().checkLevels || DEFAULT_CHECK_LEVELS
    if (level === (levels.critical || "大成功")) return 5
    if (level === (levels.extreme || "极难成功")) return 4
    if (level === (levels.hard || "困难成功")) return 3
    if (level === (levels.success || "成功")) return 2
    if (level === (levels.fail || "失败")) return 1
    if (level === (levels.fumble || "大失败")) return 0
    return -1
  }

  rollCheckObject(subject:Subject, raw = "", options:DiceCheckOptions = {}) {
    const config = this.getConfig()
    const parsed = this.parseCheckArgs(raw)
    const target = this.getTargetValue(parsed.skill, parsed.target, subject)
    if (!Number.isFinite(target)) throw new Error(`找不到「${parsed.skill}」的技能值`)
    const modifier = options.modifier ?? parsed.modifier
    const roll = this.rollD100(modifier)
    const rule = this.getGroupRule(subject, config)
    const details = this.judgeCocDetails(roll.value, target, rule)
    return {
      name: this.getUserName(subject),
      skill: parsed.skill,
      target,
      roll: roll.value,
      diceText: roll.diceText,
      level: details.level,
      rank: cocRankToCompareRank(details.displayRank)
    }
  }

  handleOpposed(subject:Subject, raw = "") {
    const config = this.getConfig()
    if (!config.enabled) return "骰娘模块现在没开。"
    const text = String(raw || "").trim()
    const parts = text.split(/\s+(?:vs|VS|对抗)\s+/)
    let leftRaw = ""
    let rightRaw = ""
    let rightSubject = subject
    const mentioned = this.getMentionedUserIds(subject)
    let leftSubject = subject
    if (parts.length >= 2) {
      leftRaw = parts[0]!
      rightRaw = parts.slice(1).join(" vs ")
      // .rav 技能1 技能2 @A @B：两人各用各的技能对抗（sealdice）
      if (mentioned.length >= 2) {
        const tokens = this.stripMentions(parts[0]).split(/[\s,，]+/).filter(Boolean)
        if (tokens.length >= 2) {
          leftRaw = tokens[0]!
          rightRaw = tokens[1]!
          leftSubject = this.withSubject(subject, mentioned[0]!)
          rightSubject = this.withSubject(subject, mentioned[1]!)
        }
      }
    } else if (mentioned.length >= 2) {
      const tokens = this.stripMentions(text).split(/[\s,，]+/).filter(Boolean)
      if (tokens.length >= 2) {
        leftRaw = tokens[0]!
        rightRaw = tokens[1]!
        leftSubject = this.withSubject(subject, mentioned[0]!)
        rightSubject = this.withSubject(subject, mentioned[1]!)
      } else {
        leftRaw = this.stripMentions(text)
        rightRaw = leftRaw
        leftSubject = this.withSubject(subject, mentioned[0]!)
        rightSubject = this.withSubject(subject, mentioned[1]!)
      }
    } else if (mentioned.length) {
      leftRaw = this.stripMentions(text)
      rightRaw = leftRaw
      rightSubject = this.withSubject(subject, mentioned[0]!)
    } else {
      return "格式：.rav 斗殴 60 vs 斗殴 50 ｜ .rav 斗殴 @对方 ｜ .rav 侦查 斗殴 @A @B（两人各用各的卡）"
    }
    try {
      const left = this.rollCheckObject(leftSubject, leftRaw)
      const right = this.rollCheckObject(rightSubject, rightRaw)
      // sealdice 语义：双方成功等级相同视为平局（其属性比较分支已被官方注释停用）
      let winner = "平手"
      if (left.rank !== right.rank) winner = left.rank > right.rank ? `${left.name} 胜出` : `${right.name} 胜出`
      const leftText = `${left.name}：${left.diceText}=${left.roll}/${left.target} ${left.level}`
      const rightText = `${right.name}：${right.diceText}=${right.roll}/${right.target} ${right.level}`
      return renderTemplate(config.templates.opposed, { left: leftText, right: rightText, winner })
    } catch (error) {
      return `对抗检定失败：${diceError(error)}`
    }
  }

  async handleSan(subject:Subject, raw = "") {
    const config = this.getConfig()
    let text = String(raw || "").trim()
    // sealdice 关键字参数：--half 扣除减半；--cap=N 扣除上限
    let halfLoss = false
    let lossCap = 0
    text = text.replace(/--half\b\s*/gi, () => { halfLoss = true; return "" })
    text = text.replace(/--cap\s*=\s*(\d+)\s*/gi, (_, n) => { lossCap = Number(n); return "" })
    text = text.trim()
    // sealdice：.sc [b|p] 前缀 = SAN 检定带奖惩骰
    let bpModifier = 0
    text = text.replace(/^([bp])(\d*)\s+/i, (_, kind, n) => {
      bpModifier = (kind.toLowerCase() === "b" ? 1 : -1) * (Number(n) || 1)
      return ""
    }).trim()
    // sealdice：.sc <失败时掉san> 单参简易写法 = 成功扣 0（仅接受表达式形态）
    const single = /^[\d.+\-*/%()dDkhl]+$/.test(text) && /\d/.test(text) && !text.includes("/") ? [text, text] : null
    const m = text.match(/^(\S+)\s*\/\s*(\S+)(?:\s+(\d+))?/)
    if (!m && !single) return "格式：.sc 成功损失/失败损失 [当前SAN]，例如 .sc 1/1d6 60、.sc 1d6（简易）、.sc b 1/1d6（奖惩骰）"
    // sealdice 代骰：.sc 1/1d6 @某人 → 用对方的卡扣 SAN
    const scDelegate = this.resolveCommandDelegate(subject)
    const scSubject = scDelegate.subject
    const successExpr = m ? m[1]! : "0"
    const failExpr = m ? m[2]! : single![1]!
    const sanHint = m ? m[3]! : undefined
    const target = this.getTargetValue("SAN", sanHint, scSubject)
    if (!Number.isFinite(target)) return "找不到当前 SAN。请写成：.sc 1/1d6 60，或先用 .st SAN=60"
    if (!sanHint) {
      const currentState = this.readState(config)
      const currentCard = this.getActiveCard(scSubject, currentState)
      if (this.isCardLocked(currentCard)) return this.lockedCardReply(currentCard)
    }
    const roll = this.rollD100(bpModifier)
    const rule = this.getGroupRule(subject, config)
    const details = this.judgeCocDetails(roll.value, target, rule)
    const level = details.level
    const lossExpr = details.displayRank > 0 ? successExpr : failExpr
    // sealdice：大失败时损失骰取最大值（BigFailDiceOn）
    const isBigFail = details.displayRank === -2
    const lossRandom = isBigFail ? () => 0.999999 : undefined
    let loss = numericDiceTotal(this.rollExpression(lossExpr, config, lossRandom).total)
    if (halfLoss) loss = Math.floor(loss / 2)
    if (lossCap > 0 && loss > lossCap) loss = lossCap
    let sanAfter = Math.max(0, target - loss)
    let insanity = loss >= 5 ? `；单次损失 >=5，建议进行 INT 检定判定临时疯狂` : ""
    if (!sanHint) {
      const state = this.readState(config)
      const card = this.getActiveCard(scSubject, state)
      if (Number.isFinite(Number(card.attrs?.SAN))) {
        card.attrs.SAN = sanAfter
        card.sanLossLog ||= {}
        const day = this.getTodayKey(this.commandDate(), config)
        const previous = card.sanLossLog[day]
        const previousLoss = Number(typeof previous === "object" ? previous.loss : previous) || 0
        const baseline = Number(typeof previous === "object" ? previous.baseline : NaN)
        const dayBaseline = Number.isFinite(baseline) ? baseline : target + previousLoss
        const dayLoss = previousLoss + loss
        card.sanLossLog[day] = { loss: dayLoss, baseline: dayBaseline }
        const indefiniteThreshold = Math.max(1, Math.floor(dayBaseline / 5))
        if (dayLoss >= indefiniteThreshold) {
          insanity += `；今日累计损失 ${dayLoss}，达到当日初始 SAN 的五分之一，建议进入不定疯狂判定`
        }
        if (this.writeState) await this.writeState(state, config)
      }
    }
    if (sanAfter <= 0) insanity += "；SAN 归零"
    return renderTemplate(config.templates.san, {
      name: this.getUserName(scSubject),
      target,
      roll: roll.value,
      diceText: roll.diceText,
      level,
      loss,
      sanAfter,
      insanity
    })
  }

  generateCoc() {
    const times5 = (expr:string) => numericDiceTotal(this.rollExpression(expr, this.getConfig()).total) * 5
    const attrs:Record<string,number> = {
      STR: times5("3d6"),
      CON: times5("3d6"),
      SIZ: times5("2d6+6"),
      DEX: times5("3d6"),
      APP: times5("3d6"),
      INT: times5("2d6+6"),
      POW: times5("3d6"),
      EDU: times5("2d6+6"),
      LUCK: times5("3d6")
    }
    attrs.SAN = attrs.POW!
    attrs.HP = Math.floor((attrs.CON! + attrs.SIZ!) / 10)
    attrs.MP = Math.floor(attrs.POW! / 5)
    return attrs
  }

  formatCocRow(attrs:Record<string,number> = {}, index = 0, options:{noLuck?:boolean} = {}) {
    const primaryTotal = COC_PRIMARY_ATTRS.reduce((sum, key) => sum + (Number(attrs[key]) || 0), 0)
    const luck = Number(attrs.LUCK) || 0
    const totalText = options.noLuck ? String(primaryTotal) : `${primaryTotal}/${primaryTotal + luck}`
    const entries = COC_DISPLAY_ATTRS
      .filter(key => !options.noLuck || key !== "LUCK")
      .map(key => `${COC_ATTR_LABELS[key] || key} ${attrs[key]}`)
      .join(" / ")
    return `${index > 0 ? `${index}. ` : ""}${entries} ｜ ${totalText}`
  }

  parseCocArgs(raw = "") {
    const text = normalizeDiceExpression(raw).replace(/#/g, "")
    const count = Math.min(this.getConfig().maxRounds, Math.max(1, Number(text.match(/\d+/)?.[0]) || 1))
    const noLuck = /不含运|不含幸运|无运|noluck|no_luck/.test(String(raw || "").toLowerCase())
    return { count, noLuck }
  }

  handleCoc(subject:Subject, raw = "") {
    const config = this.getConfig()
    const { count, noLuck } = this.parseCocArgs(raw)
    const rows = []
    for (let i = 0; i < count; i += 1) {
      const attrs = this.generateCoc()
      rows.push(this.formatCocRow(attrs, count > 1 ? i + 1 : 0, { noLuck }))
    }
    const attributes = rows.join("\n")
    return renderTemplate(config.templates.coc, { name: this.getUserName(subject), attributes })
  }

  handleJrrp(subject:Subject) {
    const config = this.getConfig()
    const userId = this.commandSubjectId(subject)
    let hash = 2166136261
    for (const char of `${this.getTodayKey(this.commandDate(), config)}:${userId}`) {
      hash ^= char.charCodeAt(0)
      hash = Math.imul(hash, 16777619)
    }
    const value = (hash >>> 0) % 100 + 1
    return renderTemplate(config.templates.jrrp, {
      name: this.getUserName(subject),
      value,
      comment: pickJrrpComment(value, config.jrrpComments)
    })
  }

  handleDb(subject:Subject, raw = "") {
    const config = this.getConfig()
    const text = String(raw || "").trim()
    const parts = text.match(/\d+/g)?.map(Number) || []
    let sum = 0
    if (parts.length >= 2) {
      sum = parts[0]! + parts[1]!
    } else {
      const state = this.readState(config)
      const card = this.getActiveCard(subject, state)
      sum = (Number(card.attrs?.STR) || 0) + (Number(card.attrs?.SIZ) || 0)
    }
    if (!sum) return "格式：.db STR SIZ，或先用 .st STR=50 SIZ=60"
    let db = "-2", build = -2
    if (sum >= 65 && sum <= 84) { db = "-1"; build = -1 }
    else if (sum >= 85 && sum <= 124) { db = "0"; build = 0 }
    else if (sum >= 125 && sum <= 164) { db = "+1D4"; build = 1 }
    else if (sum >= 165 && sum <= 204) { db = "+1D6"; build = 2 }
    else if (sum >= 205) {
      const extra = Math.floor((sum - 205) / 80)
      db = `+${2 + extra}D6`
      build = 3 + extra
    }
    return renderTemplate(config.templates.db, { name: this.getUserName(subject), sum, db, build })
  }

  async handleSt(subject:Subject, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    // sealdice 代骰：.st 侦查 60 @某人 → 录到对方的卡（KP 录 NPC/玩家）
    const stSubject = this.resolveCommandDelegate(subject).subject
    const user = this.ensureUser(state, stSubject)
    const card = user.cards[user.activeCard]!
    const text = String(raw || "").trim()
    const groupId = this.commandGroupId(subject)
    const group = (state.groups[groupId] ||= {})
    if (!text) return this.renderCard(stSubject, card, config, { groupFmt: group.stFmt })
    if (/^(show|查看|查询)$/i.test(text)) return this.renderCard(stSubject, card, config, { groupFmt: group.stFmt })
    const fmtMatch = text.match(/^fmt\s*([\s\S]*)$/i)
    if (fmtMatch) {
      const arg = fmtMatch[1]!.trim()
      if (!arg) return `当前群人物卡模板：${group.stFmt || "（未设置）"}\n设置：.st fmt HP:{hp}/{hpmax} SAN:{san}\n模板里 {属性名} 会替换为对应数值；.st fmt clr 恢复默认（群管理可改）。`
      if (/^(clr|clear|清除|重置)$/i.test(arg)) {
        if (!this.canManageGroupDice(subject)) return `只有${this.groupAdminLabel}可以修改本群人物卡模板。`
        delete group.stFmt
        if (this.writeState) await this.writeState(state, config)
        return "人物卡模板已恢复默认展示。"
      }
      if (!this.canManageGroupDice(subject)) return `只有${this.groupAdminLabel}可以修改本群人物卡模板。`
      if (arg.length > 300) return "模板太长（上限 300 字符）。"
      group.stFmt = arg
      if (this.writeState) await this.writeState(state, config)
      return `人物卡模板已保存：${arg}\n.st show 将按此格式展示。`
    }
    if (this.isCardLocked(card)) return this.lockedCardReply(card)
    const clearMatch = text.match(/^(clr|clear|清空)(?:\s+(.+))?$/i)
    if (clearMatch) {
      const target = String(clearMatch[2] || "").trim()
      if (!target || /^(all|全部)$/i.test(target)) {
        card.attrs = {}
        card.skills = {}
        if (this.writeState) await this.writeState(state, config)
        return "当前人物卡已清空。"
      }
      const key = ATTR_ALIASES[target] || normalizeSkillName(target)
      delete card.attrs?.[key]
      delete card.skills?.[key]
      if (this.writeState) await this.writeState(state, config)
      return `已清空：${key}`
    }
    if (/^(showall|显示全部)$/i.test(text)) return this.renderCard(stSubject, card, config, { showAll: true })
    const hideMatch = text.match(/^(hide|隐藏)\s+(.+)$/i)
    if (hideMatch) {
      const key = normalizeSkillName(hideMatch[2])
      const attrKey = ATTR_ALIASES[key] || key
      card.hiddenAttrs ||= []
      if (!card.hiddenAttrs.includes(attrKey)) card.hiddenAttrs.push(attrKey)
      if (this.writeState) await this.writeState(state, config)
      return `已隐藏 ${key}，用 .st showall 可查看全部`
    }
    if (/^(unhide|取消隐藏)\s+/i.test(text)) {
      const key = normalizeSkillName(text.replace(/^(unhide|取消隐藏)\s+/i, ""))
      const attrKey = ATTR_ALIASES[key] || key
      card.hiddenAttrs = (card.hiddenAttrs || []).filter(k => k !== attrKey)
      if (this.writeState) await this.writeState(state, config)
      return `已取消隐藏 ${key}`
    }
    const showMatch = text.match(/^(show|查看|查询)\s+(.+)$/i)
    if (showMatch) {
      const keyRaw = showMatch[2]!.trim()
      const key = normalizeSkillName(keyRaw)
      const attr = ATTR_ALIASES[keyRaw] || ATTR_ALIASES[key]
      const value = attr ? card.attrs?.[attr] : card.skills?.[key]
      return value === undefined ? `没有找到：${keyRaw}` : `${attr || key}=${value}`
    }
    const delMatch = text.match(/^(del|删除)\s+(.+)$/i)
    if (delMatch) {
      const keys = delMatch[2]!.split(/[,\s，]+/).filter(Boolean)
      const removed = []
      for (const keyRaw of keys) {
        const attr = ATTR_ALIASES[keyRaw]
        const key = attr || normalizeSkillName(keyRaw)
        if (attr && Object.prototype.hasOwnProperty.call(card.attrs || {}, attr)) {
          delete card.attrs[attr]
          removed.push(attr)
        } else if (Object.prototype.hasOwnProperty.call(card.skills || {}, key)) {
          delete card.skills[key]
          removed.push(key)
        }
      }
      if (!removed.length) return "没有找到要删除的字段。"
      if (this.writeState) await this.writeState(state, config)
      return `已删除：${removed.join("，")}`
    }
    const updates:[string,number][] = []
    const compactExpressionTokens = text.split(/[,\s，]+/).filter(Boolean)
    for (const token of compactExpressionTokens) {
      const m = token.match(/^(.+?)([:=：])(.+)$/) || token.match(/^(.+?)([+\-])(.+)$/)
      if (!m || !/[dD+\-*/%()]/.test(m[3]!)) continue
      const keyRaw = m[1]!.trim()
      const operator = m[2]!
      const expr = m[3]!.trim()
      const attr = ATTR_ALIASES[keyRaw]
      const normalizedKey = attr || normalizeSkillName(keyRaw)
      const current = attr ? Number(card.attrs?.[attr]) || 0 : Number(card.skills?.[normalizedKey]) || 0
      let delta
      try {
        delta = numericDiceTotal(this.rollExpression(expr, config).total)
      } catch {
        continue
      }
      const value = operator === "+" ? current + delta : operator === "-" ? current - delta : delta
      if (attr) card.attrs[attr] = value
      else card.skills[normalizedKey] = value
      updates.push([normalizedKey, value])
    }
    if (updates.length) {
      if (this.writeState) await this.writeState(state, config)
      return renderTemplate(config.templates.cardSaved, { name: this.getUserName(stSubject), updates: formatUpdates(updates) })
    }
    const pairs = text.match(/[^,\s，]+(?:\s*[:=：]\s*|\s+)[+\-]?\d+|[^,\s，]+[+\-]\d+/g) || []
    const compactPairs = []
    // 紧凑中文格式「.st 敏捷0力量-1本能0生命6」(无分隔符):逐段"名+带符号数值"。
    // 必须先于 pairs 判定——贪婪的 [+-]\d+ 配对会把整串误切成"敏捷0力量=-1"这种垃圾键
    const isCompactCjkStats = !/[\s,，]/.test(text) && /[\u4e00-\u9fa5][+\-]?\d/.test(text) && !/[:=：]/.test(text)
    if (isCompactCjkStats) {
      const compactRe = /([A-Za-z\u4e00-\u9fa5_·•]+?)([+\-]?\d+)/g
      let match
      while ((match = compactRe.exec(text))) compactPairs.push(`${match[1]!}=${match[2]!}`)
    } else if (!pairs.length) {
      const compactRe = /([^\d\s,，:=：]+)(\d+)/g
      let match
      while ((match = compactRe.exec(text))) compactPairs.push(`${match[1]!}=${match[2]!}`)
    }
    for (const pair of (compactPairs.length ? compactPairs : pairs)) {
      const m = pair.match(/^(.+?)(?:\s*[:=：]\s*|\s+)([+\-]?\d+)$/) || pair.match(/^(.+?)([+\-]\d+)$/)
      if (!m) continue
      const keyRaw = m[1]!.trim()
      const rawValue = String(m[2]!)
      const attr = ATTR_ALIASES[keyRaw]
      const normalizedKey = attr || normalizeSkillName(keyRaw)
      const current = attr ? Number(card.attrs?.[attr]) || 0 : Number(card.skills?.[normalizedKey]) || 0
      const value = /^[+\-]/.test(rawValue) && !/[=:：]/.test(pair)
        ? current + Number(rawValue)
        : Number(rawValue)
      if (!Number.isFinite(value)) continue
      if (attr) card.attrs[attr] = value
      else card.skills[normalizedKey] = value
      updates.push([normalizedKey, value])
    }
    if (!updates.length) return "没有识别到属性或技能。格式：.st STR=50 侦查=60 或 .st 侦查 60"
    if (this.writeState) await this.writeState(state, config)
    return renderTemplate(config.templates.cardSaved, { name: this.getUserName(stSubject), updates: formatUpdates(updates) })
  }

  renderCard(subject:Subject, card:DiceCard, config = this.getConfig(), options:{groupFmt?:string|undefined;showAll?:boolean} = {}) {
    // 群级 .st fmt 模板：{属性名} 替换为对应数值（属性/技能均可引用）
    if (options.groupFmt && !options.showAll) {
      const lookup:Record<string,number> = {}
      for (const [key, value] of Object.entries({ ...(card.attrs || {}), ...(card.skills || {}) })) {
        lookup[String(key).toLowerCase()] = value
      }
      const expanded = String(options.groupFmt).replace(/\{([^{}\s]{1,40})\}/g, (_, key) => {
        const value = lookup[String(key).toLowerCase()]
        return value === undefined ? "-" : String(value)
      })
      return renderTemplate(config.templates.card, { name: this.getUserName(subject), card: expanded })
    }
    const hidden = new Set(options.showAll ? [] : (card.hiddenAttrs || []))
    const attrs = Object.entries(card.attrs || {})
      .filter(([k]) => options.showAll || !hidden.has(k))
      .map(([k, v]) => `${k}:${v}`).join(" ")
    const skills = Object.entries(card.skills || {})
      .filter(([k]) => options.showAll || !hidden.has(k))
      .map(([k, v]) => `${k}:${v}`).join(" ")
    const cardText = [
      `角色：${card.name || this.getUserName(subject)}`,
      `状态：${this.isCardLocked(card) ? "已锁定" : "可编辑"}`,
      attrs ? `属性：${attrs}` : "属性：暂无",
      skills ? `技能：${skills}` : "技能：暂无"
    ].join("\n")
    return renderTemplate(config.templates.card, { name: this.getUserName(subject), card: cardText })
  }

  async handlePc(subject:Subject, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const user = this.ensureUser(state, subject)
    const text = String(raw || "").trim()
    const [cmd, ...rest] = text.split(/\s+/)
    const name = rest.join(" ").trim()
    if (!cmd || /^(list|列表)$/i.test(cmd)) {
      const cards = Object.entries(user.cards).map(([cardName, card]) => `${cardName}${this.isCardLocked(card) ? "🔒" : ""}`)
      return `人物卡：${cards.join("，")}\n当前：${user.activeCard}`
    }
    if (/^(rename|改名)$/i.test(cmd)) {
      const renameArgs = name.split(/\s+/).filter(Boolean)
      if (!renameArgs.length) return "格式：.pc rename 新名字 ｜ .pc rename 旧名字 新名字"
      let targetName = null
      let newName = renameArgs[renameArgs.length - 1]!
      if (renameArgs.length >= 2) targetName = renameArgs[0]!
      const current = targetName || user.activeCard
      if (!user.cards[current]) return `没有找到人物卡：${current}`
      if (user.cards[current].locked) return `人物卡「${current}」已锁定；请先用 .pc unlock 解锁。`
      if (user.cards[newName]) return `已存在同名人物卡：${newName}`
      user.cards[newName] = { ...user.cards[current], name: newName }
      delete user.cards[current]
      if (user.activeCard === current) user.activeCard = newName
      if (this.writeState) await this.writeState(state, config)
      return `人物卡已改名：${current} → ${newName}`
    }
    if (/^(new|新增|创建|save|保存)$/i.test(cmd)) {
      if (!name) return "格式：.pc new 角色名"
      user.cards[name] = user.cards[name] || { name, attrs: {}, skills: {} }
      user.activeCard = name
      if (this.writeState) await this.writeState(state, config)
      return `已保存并切换人物卡：${name}${await this.syncAutoGroupCard(subject, user.cards[name].name || name, state, config)}`
    }
    if (/^(use|切换|使用|load|载入)$/i.test(cmd)) {
      if (!user.cards[name]) return `没有找到人物卡：${name}`
      user.activeCard = name
      if (this.writeState) await this.writeState(state, config)
      return `已切换人物卡：${name}${await this.syncAutoGroupCard(subject, user.cards[name].name || name, state, config)}`
    }
    if (/^(del|删除)$/i.test(cmd)) {
      if (!user.cards[name]) return `没有找到人物卡：${name}`
      if (this.isCardLocked(user.cards[name])) return this.lockedCardReply(user.cards[name])
      delete user.cards[name]
      user.activeCard = Object.keys(user.cards)[0] || "默认"
      if (!user.cards[user.activeCard]!) user.cards[user.activeCard] = { name: user.nickname || "调查员", attrs: {}, skills: {} }
      if (this.writeState) await this.writeState(state, config)
      return `已删除人物卡：${name}`
    }
    if (/^(tag|标签)$/i.test(cmd)) {
      const card = user.cards[user.activeCard]!
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      card.tags = name ? name.split(/[,\s，]+/).filter(Boolean) : []
      if (this.writeState) await this.writeState(state, config)
      return `当前人物卡标签：${card.tags.join("，") || "无"}`
    }
    if (/^(lock|锁定)$/i.test(cmd)) {
      user.cards[user.activeCard]!.locked = true
      if (this.writeState) await this.writeState(state, config)
      return "当前人物卡已锁定。"
    }
    if (/^(unlock|解锁)$/i.test(cmd)) {
      user.cards[user.activeCard]!.locked = false
      if (this.writeState) await this.writeState(state, config)
      return "当前人物卡已解锁。"
    }
    return "人物卡命令：.pc list / .pc new|save 名字 / .pc use|load 名字 / .pc del 名字 / .pc tag 标签 / .pc lock"
  }

  async handleNn(subject:Subject, raw = "") {
    const config = this.getConfig()
    const name = String(raw || "").trim()
    // sealdice：.nn 无参=查看当前角色名；.nn clr=重置回群名片
    if (!name) {
      const user = this.readState(config).users?.[this.commandSubjectId(subject)]
      const current = user?.nickname || this.subjectName(subject) || "(未设置)"
      return `当前骰娘昵称：${current}\n.nn <名字> 修改；.nn clr 重置回群名片`
    }
    if (/^(clr|清除|重置)$/i.test(name)) {
      const state = this.readState(config)
      const user = this.ensureUser(state, subject)
      const restore = this.subjectName(subject) || user.nickname || ""
      delete user.nickname
      if (this.writeState) await this.writeState(state, config)
      let suffix = ""
      try {
        if (restore) {
          await this.setGroupCardName(subject, restore)
          suffix = `，群名片已恢复为：${restore}`
        }
      } catch { }
      return `骰娘昵称已清除${suffix}`
    }
    const state = this.readState(config)
    const user = this.ensureUser(state, subject)
    user.nickname = name.slice(0, 30)
    if (this.writeState) await this.writeState(state, config)
    return `骰娘昵称已设置为：${user.nickname}${await this.syncAutoGroupCard(subject, user.nickname, state, config)}`
  }

  async handleSetOption(subject:Subject, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = this.commandGroupId(subject)
    state.groups[groupId] ||= {}
    const text = String(raw || "").trim()
    if (!text) {
      const group = state.groups[groupId]
      return `当前设置：默认骰 d${group.defaultDiceSides || 100}；规则 ${group.system || "coc"}`
    }
    if (!this.canManageGroupDice(subject)) return `只有${this.groupAdminLabel}可以修改当前群骰娘设置。`
    const diceMatch = text.match(/^(?:d|骰子|默认骰)\s*(\d+)$/i) || text.match(/^(\d+)$/)
    if (diceMatch) {
      const sides = Math.max(2, Math.min(100000000, Number(diceMatch[1])))
      state.groups[groupId].defaultDiceSides = sides
      if (this.writeState) await this.writeState(state, config)
      return `默认骰已设置为 d${sides}。`
    }
    if (/^(coc|coc7|dnd|dnd5e)$/i.test(text)) {
      state.groups[groupId].system = text.toLowerCase()
      if (this.writeState) await this.writeState(state, config)
      return `当前群规则系统已设置为：${state.groups[groupId].system}`
    }
    return "set 命令：.set d20 / .set coc / .set dnd"
  }

  async handleInitiative(subject:Subject, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = this.commandGroupId(subject)
    state.groups[groupId] ||= {}
    state.groups[groupId].initiative ||= []
    const list = state.groups[groupId].initiative
    const text = String(raw || "").trim()
    if (!text || /^(list|列表|show)$/i.test(text)) {
      if (!list.length) return "当前先攻列表为空。"
      return `先攻列表：\n${list.sort((a, b) => b.value - a.value).map((item, i) => `${i + 1}. ${item.name} ${item.value}`).join("\n")}`
    }
    if (/^(clr|clear|清空)$/i.test(text)) {
      if (!this.canManageGroupDice(subject)) return `只有${this.groupAdminLabel}可以清空先攻列表。`
      state.groups[groupId].initiative = []
      state.groups[groupId].initiativeTurn = null
      if (this.writeState) await this.writeState(state, config)
      return "先攻列表已清空。"
    }
    if (/^(next|下一位|下一回合)$/i.test(text)) {
      if (!list.length) return "先攻列表为空，先用 .ri 掷先攻。"
      list.sort((a, b) => b.value - a.value)
      const turn = state.groups[groupId].initiativeTurn || {}
      const cursor = turn.name ? list.findIndex(item => item.name === turn.name) : -1
      let index = cursor + 1
      if (index >= list.length) index = 0
      const round = (Number(turn.round) || 0) + (cursor + 1 >= list.length || cursor < 0 ? 1 : 0)
      state.groups[groupId].initiativeTurn = { round, name: list[index]!.name }
      if (this.writeState) await this.writeState(state, config)
      const order = list.map((item, i) => `${i === index ? "▶ " : ""}${i + 1}. ${item.name} ${item.value}`).join("\n")
      return `先攻 第${round}轮：轮到 ${list[index]!.name}（先攻 ${list[index]!.value}）行动\n${order}`
    }
    const del = text.match(/^(del|rm|删除)\s+(.+)$/i)
    if (del) {
      if (!this.canManageGroupDice(subject)) return `只有${this.groupAdminLabel}可以删除先攻项。`
      state.groups[groupId].initiative = list.filter(item => item.name !== del[2]!.trim())
      if (this.writeState) await this.writeState(state, config)
      return `已删除先攻项：${del[2]!.trim()}`
    }
    const match = text.match(/^(.+?)\s+([+\-]?\d+)$/)
    if (!match) return "先攻命令：.ri [修正] / .init 名字 数值 / .init list / .init clear"
    const item = { name: match[1]!.trim(), value: Number(match[2]!) }
    const existing = list.findIndex(old => old.name === item.name)
    if (existing >= 0) list[existing] = item
    else list.push(item)
    if (this.writeState) await this.writeState(state, config)
    return `已加入先攻：${item.name} ${item.value}`
  }

  async handleSetCoc(subject:Subject, raw = "") {
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = this.commandGroupId(subject)
    state.groups[groupId] ||= {}
    const text = String(raw || "").trim()
    if (!text) {
      return [
        `当前群规则：${state.groups[groupId].rule || config.defaultRule}（实际按 ${this.normalizeCocRule(state.groups[groupId].rule || config.defaultRule)} 生效）`,
        "支持 setcoc 0-5：",
        "0: 1大成功；技能<50 时 96-100 大失败，否则 100 大失败",
        "1: 技能>=50 时 1-5 大成功；大失败同 0",
        "2: 1-5 且不超过技能大成功；96-100 且超过技能大失败",
        "3: 1-5 大成功；96-100 大失败",
        "4: 1-5 且不超过技能大成功；100 大失败",
        "5: 1 大成功；100 大失败"
      ].join("\n")
    }
    if (!this.canManageGroupDice(subject)) return `只有${this.groupAdminLabel}可以修改当前群 COC 房规。`
    if (!this.isValidCocRule(text)) {
      return "规则不认识。请使用：.setcoc 0 / 1 / 2 / 3 / 4 / 5 / 无大失败"
    }
    state.groups[groupId].rule = this.normalizeCocRule(text)
    if (this.writeState) await this.writeState(state, config)
    return `已设置当前群 COC 规则：${state.groups[groupId].rule}`
  }

  handleInsanity(type = "ti") {
    const config = this.getConfig()
    const list = type === "li"
      ? (config.insanityTables?.indefinite || DEFAULT_INDEFINITE_INSANITY)
      : (config.insanityTables?.temp || DEFAULT_TEMP_INSANITY)
    if (!list.length) return "疯狂表是空的。"
    const idx = this.rollInt(list.length) - 1
    return renderTemplate(config.templates.insanity, {
      kind: type === "li" ? "总结疯狂" : "临时疯狂",
      index: idx + 1,
      text: list[idx]
    })
  }
}
