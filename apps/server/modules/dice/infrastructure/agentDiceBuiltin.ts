import {DiceBuiltinCommands, ATTR_ALIASES, normalizeSkillName, renderTemplate} from './DiceBuiltinCommands.js'
import {createHash} from 'node:crypto'
import {types} from 'node:util'
import type {DiceState,DiceUser,DiceGroup,DiceCheckOptions} from '../../../../../packages/core/contracts/dice.js'
import {numericDiceTotal,decodeDiceState} from './diceDecoders.js'
import {normalizeDiceExpression,rollDiceExpression} from '../domain/diceExpression.js'
import {mergeDiceReplyConfig} from '../domain/diceReplyCatalog.js'
import type {DiceReplyInput} from '../domain/diceReplyCatalog.js'
import {DICE_COMMAND_RULES,stripDiceCommand,normalizeDiceCommandText} from './diceCommandPolicy.js'
import {isPlatformIdentifier} from '../../../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import {sealSkillLookupKeys} from '../domain/sealSkillAliases.js'
import {executeDiceDeck,normalizeDiceDeck} from '../domain/diceDeck.js'

export interface AgentDiceBuiltinConfig extends DiceReplyInput { readonly enabled?:boolean;readonly maxDiceCount?:number;readonly maxDiceSides?:number;readonly maxRounds?:number;readonly defaultRule?:string;readonly allowHiddenRoll?:boolean;readonly timeZone?:string;readonly decks?:Readonly<Record<string,readonly string[]>> }
export interface AgentDiceBuiltinState { readonly version:1; readonly users:Record<string,DiceUser>; readonly scene:DiceGroup }
export interface AgentDiceBuiltinContext {
 readonly source:{readonly messageId:string;readonly authorId:string;readonly at:number}
 readonly actor:{readonly id:string;readonly name:string}
 readonly members:readonly {readonly id:string;readonly name:string}[]
 readonly mentions:readonly string[]
 readonly groupId:string
 readonly botUserId?:string
 readonly replyAuthorId?:string
 allows(permission:'player'|'delegate'|'hidden'|'admin'|'card',subjectId?:string):boolean
}
export type AgentDiceBuiltinEffect={readonly kind:'public';readonly text:string;readonly eventIndex?:number}|{readonly kind:'private';readonly recipientId:string;readonly text:string}|{readonly kind:'card';readonly subjectId:string;readonly name:string}|{readonly kind:'log';readonly operation:'start'|'stop';readonly ownershipId:string;readonly title?:string}
export interface AgentDiceBuiltinEvent {readonly kind:'dice_result'|'card_change';readonly source:AgentDiceBuiltinContext['source'];readonly actorId:string;readonly subjectIds:readonly string[];readonly visibility:'public'|'private';readonly command:string;readonly text?:string}
type Subject={readonly subjectId:string}
const stripCqMentions=(value:string)=>value.replace(/\[CQ:at,[^\]]+\]/giu,'').replace(/<@!?[^>]+>/gu,'').trim()
const storageIdentifier=(id:unknown):id is string=>isPlatformIdentifier(id)&&!['__proto__','constructor','prototype'].includes(id)
function cleanJson<T>(value:T):T {
 const seen=new Set<unknown>()
 const copy=(value:unknown,depth:number):unknown=>{
  if(depth>24)throw new Error('骰子状态过深')
  if(value===null||typeof value==='string'||typeof value==='boolean')return value
  if(typeof value==='number'&&Number.isFinite(value))return value
  if(!value||typeof value!=='object'||types.isProxy(value)||seen.has(value))throw new Error('骰子状态必须是闭合JSON')
  const proto=Object.getPrototypeOf(value);if(Array.isArray(value)?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw new Error('骰子状态原型无效')
  const keys=Reflect.ownKeys(value);if(keys.some(key=>typeof key!=='string'||['__proto__','prototype','constructor'].includes(key)))throw new Error('骰子字段无效')
  seen.add(value);try{
   if(Array.isArray(value)){if(value.length>4096||keys.length!==value.length+1)throw new Error('骰子数组无效');return Array.from({length:value.length},(_,index)=>{const field=Object.getOwnPropertyDescriptor(value,String(index));if(!field||!('value'in field)||!field.enumerable)throw new Error('骰子数组无效');return copy(field.value,depth+1)})}
   const out:Record<string,unknown>={};if(keys.length>4096)throw new Error('骰子字段过多');for(const key of keys as string[]){const field=Object.getOwnPropertyDescriptor(value,key)!;if(!('value'in field)||!field.enumerable)throw new Error('骰子状态访问器无效');out[key]=copy(field.value,depth+1)}return out
  }finally{seen.delete(value)}
 };return copy(value,0) as T
}
const defaults={enabled:true,maxDiceCount:100,maxDiceSides:100000,maxRounds:20,defaultRule:'0',allowHiddenRoll:false,timeZone:'Asia/Shanghai'}
type DiceConfig=typeof defaults & ReturnType<typeof mergeDiceReplyConfig> & {decks:Readonly<Record<string,readonly string[]>>}

// .name 随机姓名库（中/英/日）

class NeutralBuiltin extends DiceBuiltinCommands<Subject, DiceConfig> {
  protected readonly groupAdminLabel = '经授权的群管理'
  protected get bonusDiceLimit() { return this.config.maxDiceCount }
  protected get acceptsLiteralNoFumble() { return true }
  protected commandDate() { return new Date(this.context.source.at) }
  protected commandGroupId() { return 'scene' }
  protected commandSubjectId(subject: Subject) { return String(subject.subjectId || '') }
  protected stripMentions(text = '') { return stripCqMentions(text) }
  protected resolveCommandDelegate(subject: Subject) { return this.resolveDelegate(subject) }

 readonly state:DiceState
 readonly effects:AgentDiceBuiltinEffect[]=[]
 readonly subjects=new Set<string>()
 constructor(readonly config:DiceConfig,readonly context:AgentDiceBuiltinContext,readonly random:()=>number,initial:AgentDiceBuiltinState|null){
  super()
  const state=initial?cleanJson(initial):{version:1 as const,users:{},scene:{}}
  if(state.version!==1||!state.users||!state.scene||Object.keys(state).some(key=>!['version','users','scene'].includes(key)))throw new Error('骰子状态版本无效')
  this.state=decodeDiceState({version:1,users:state.users,groups:{scene:state.scene}})
  if(canonical(this.state.users)!==canonical(state.users)||canonical(this.state.groups.scene)!==canonical(state.scene))throw new Error('骰子状态结构无效')
 }
 getConfig(){return this.config}
 readState(_config?:DiceConfig){return this.state}
 canManageGroupDice(_subject:Subject){return this.context.allows('admin')}
 rollInt(sides:number){const n=this.random();if(!Number.isSafeInteger(sides)||sides<1||!Number.isFinite(n)||n<0||n>=1)throw new Error('骰点随机源无效');return Math.floor(n*sides)+1}
 getTodayKey(date:Date,config=this.config){return new Intl.DateTimeFormat('en-CA',{timeZone:config.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(date)}
 memberLabel(id:string){return '@'+(this.context.members.find(member=>member.id===id)?.name||id)}
 subjectName(subject:Subject){return this.context.members.find(member=>member.id===subject.subjectId)?.name||(subject.subjectId===this.context.actor.id?this.context.actor.name:subject.subjectId)}
 withSubject(_subject:Subject,id:string):Subject {
  if(!storageIdentifier(id)||id===this.context.botUserId||id!==this.context.actor.id&&(!this.context.members.some(member=>member.id===id)||!this.context.allows('delegate',id)))throw new Error('目标成员没有当前代骰授权')
  this.subjects.add(id);return {subjectId:id}
 }
 getMentionedUserIds(_subject:Subject){return [...this.context.mentions].filter(id=>id!==this.context.botUserId).map(id=>this.withSubject(_subject,id).subjectId)}
 resolveDelegate(subject:Subject){const id=this.getMentionedUserIds(subject)[0];return {subject:id?this.withSubject(subject,id):subject,delegated:!!id}}
 getUserName(subject:Subject){const user=this.state.users[subject.subjectId];return user?.nickname||this.subjectName(subject)||subject.subjectId}
 ensureUser(state:DiceState,subject:Subject){
  const id=this.withSubject(subject,subject.subjectId).subjectId
  const user=state.users[id]??={nickname:this.subjectName(subject),activeCard:'默认',cards:{'默认':{name:this.subjectName(subject),attrs:{},skills:{}}}}
  user.cards??={};user.activeCard||=Object.keys(user.cards)[0]||'默认';user.cards[user.activeCard]??={name:user.nickname||this.subjectName(subject),attrs:{},skills:{}}
  if(typeof user.locked==='boolean'){for(const card of Object.values(user.cards))if(card.locked===undefined)card.locked=user.locked;delete user.locked}
  return user
 }
 async setGroupCardName(subject:Subject,name:string,userId=subject.subjectId){
  this.withSubject(subject,userId);if(!this.context.allows('card',userId))throw new Error('平台名片修改未授权')
  const card=name.trim().slice(0,60);if(!card)throw new Error('名片不能为空');this.effects.push({kind:'card',subjectId:userId,name:card});return true
 }
 async syncAutoGroupCard(subject:Subject,name:string,state:DiceState|null=null,_config=this.config){
  if((state||this.state).groups.scene?.autoCardNames?.[subject.subjectId]?.enabled!==true)return ''
  if(!this.context.allows('card',subject.subjectId))return '\n人物卡已更新；群名片同步没有当前授权。'
  await this.setGroupCardName(subject,name);return '\n人物卡已更新，群名片同步已排队。'
 }
 async handleHiddenCheck(subject:Subject,raw='',options:DiceCheckOptions={}){
  if(!this.config.allowHiddenRoll||!this.context.allows('hidden',this.context.actor.id))throw new Error('暗骰未获得显式授权')
  const normalized=normalizeDiceExpression(raw.trim())
  const expression=!raw.trim()||/^(\d+#)?[0-9dklhmaxinop+\-*/%().]+(#\d+)?$/u.test(normalized)
  const result=expression?this.handleRoll(subject,raw||'1d100'):this.handleCheck(subject,raw,options)
  this.effects.push({kind:'private',recipientId:this.context.actor.id,text:renderTemplate(this.config.templates.hiddenPrivate,{name:this.getUserName(subject),result})})
  // The private result is never interpolated into a public template, even if a host template asks for it.
  return `${this.getUserName(subject)} 进行了一次暗骰，结果仅私聊发送。`
 }

async handleSn(subject:Subject, raw = "") {
    const text = String(raw || "").trim()
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = "scene"
    const userId = String(subject.subjectId || "")
    state.groups[groupId] ||= {}
    state.groups[groupId].autoCardNames ||= {}
    const current = state.groups[groupId].autoCardNames[userId]
    if (/^(on|开启)$/i.test(text)) {
      const user = this.ensureUser(state, subject)
      const desired = String(user.cards?.[user.activeCard]?.name || user.nickname || this.subjectName(subject) || userId).slice(0, 60)
      try {
        await this.setGroupCardName(subject, desired)
      } catch (error) {
        return `自动群名片没有开启：${"平台名片效果不可用"}`
      }
      state.groups[groupId].autoCardNames[userId] = {
        enabled: true,
        original: current?.original || this.subjectName(subject) || "",
        updatedAt: new Date(this.context.source.at).toISOString()
      }
      return `自动群名片已开启，当前同步为：${desired}`
    }
    if (/^(off|关闭)$/i.test(text)) {
      if (!current?.enabled) return "自动群名片本来就是关闭的。"
      current.enabled = false
      current.updatedAt = new Date(this.context.source.at).toISOString()
      let suffix = ""
      if (current.original) {
        try {
          await this.setGroupCardName(subject, current.original)
          suffix = `，并恢复为：${current.original}`
        } catch (error) {
          suffix = `；自动同步已关闭，但原名恢复失败：${"平台名片效果不可用"}`
        }
      }
      return `自动群名片已关闭${suffix}`
    }
    // .sn <名字>（非模板名）：按 sealdice 直觉——设置骰娘昵称并立即同步一次群名片
    if (text) {
      const name = text.slice(0, 60)
      const user = this.ensureUser(state, subject)
      user.nickname = name
      let suffix = ""
      try {
        await this.setGroupCardName(subject, name)
        suffix = "，群名片已同步"
      } catch (error) {
        suffix = `；群名片同步失败：${"平台名片效果不可用"}（昵称已生效）`
      }
      return `骰娘昵称已设置为：${name}${suffix}\n（持续自动同步用 .sn on；规则包名片模板名仍优先按模板应用）`
    }
    return `自动群名片：${current?.enabled ? "开启" : "关闭"}\n命令：.sn on / .sn off / .sn <昵称>（改名并同步名片）`
  }

async handleObserve(subject:Subject, action = "") {
    const config = this.getConfig()
    const groupId = "scene"
    const userId = String(subject.subjectId || "")
    const name = this.getUserName(subject)
    const state = this.readState(config)
    state.groups[groupId] ||= {}
    const group = state.groups[groupId]
    group.observers ||= []
    const text = String(action || "").trim().toLowerCase()
    if (/^(on|obon|进入|加入|旁观)$/.test(text)) {
      if (group.observers.includes(userId)) return `${name} 已经在旁观中了。`
      group.observers.push(userId)
      return `${name} 已进入旁观模式。之后你的骰点命令会被静默，不再打扰跑团；用 .oboff 恢复。`
    }
    if (/^(off|oboff|exit|退出|取消|恢复)$/.test(text)) {
      if (!group.observers.includes(userId)) return `${name} 当前不在旁观模式。`
      group.observers = group.observers.filter(id => id !== userId)
      return `${name} 已退出旁观模式，骰点恢复正常。`
    }
    if (/^(list|ls|名单|列表|查看)$/.test(text)) {
      if (!group.observers.length) return "当前群没有旁观者。"
      const names = group.observers.map(id => this.readState().users?.[id]?.nickname || id)
      return `旁观名单（${group.observers.length} 人）：${names.join("、")}`
    }
    if (/^(clr|clear|清空)$/.test(text)) {
      if (!this.canManageGroupDice(subject)) return "只有经授权的群管理可以清空旁观名单。"
      group.observers = []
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

async handleInitiativeRoll(subject:Subject, raw = "") {
    const name = this.getUserName(subject)
    const bonus = Number(String(raw || "").match(/[+\-]?\d+/)?.[0] || 0)
    const roll = this.rollInt(20)
    const total = roll + bonus
    const config = this.getConfig()
    const state = this.readState(config)
    const groupId = "scene"
    state.groups[groupId] ||= {}
    state.groups[groupId].initiative ||= []
    const item = { name, value: total, userId: String(subject.subjectId || "") }
    const index = state.groups[groupId].initiative.findIndex(old => old.userId && old.userId === item.userId)
    if (index >= 0) state.groups[groupId].initiative[index] = item
    else state.groups[groupId].initiative.push(item)
    return `${name} 先攻：1D20[${roll}]${bonus >= 0 ? "+" : ""}${bonus}=${total}\n已写入当前群先攻列表。`
  }

rollExpression(expr = "1d100", config = this.getConfig(), random = this.random) {
    return rollDiceExpression(expr || "1d100", config, typeof random === "function" ? random : this.random)
  }

handleWho(_subject:Subject, raw = "") {
    const items = String(raw || "").split(/[\s,，、]+/).filter(Boolean)
    if (items.length < 2) return "格式：.who 选项1 选项2 选项3 …（随机打乱顺序，常用作身份/顺序分配）"
    const pool = [...items]
    const shuffled:(string|undefined)[] = []
    while (pool.length) shuffled.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0])
    return `随机分配结果：\n${items.map((item, i) => `${item} → ${shuffled[i]}`).join("\n")}`
  }

getTeamMap(subject:Subject, state:DiceState|null = null, config:DiceConfig|null = null) {
    config = config || this.getConfig()
    const groupId = "scene"
    const full = state || this.readState(config)
    full.groups[groupId] ||= {}
    full.groups[groupId].teams ||= {}
    return { teams: full.groups[groupId].teams, groupId, state: full, config }
  }

async handleTeam(subject:Subject, raw = "") {
    const config = this.getConfig()
    const text = String(raw || "").trim()
    const { teams, state } = this.getTeamMap(subject, null, config)
    if (!text || /^(list|列表|帮助|help)$/i.test(text)) {
      const names = Object.keys(teams)
      if (!names.length) return "当前群还没有团队。用法：.team 队名 add @成员 ｜ .team 队名 ra 技能 ｜ .team 队名 draw 2"
      return names.map(name => `【${name}】${teams[name]!.length} 人：${teams[name]!.map(id => this.getUserName(this.withSubject(subject,id))).join("、")}`).join("\n")
    }
    const match = text.match(/^(\S+)\s+([\s\S]+)$/)
    if (!match) return "用法：.team 队名 add @成员 ｜ del @成员 ｜ clear ｜ call ｜ draw [N] ｜ st ｜ ra/rc 技能"
    const teamName = match[1]!.slice(0, 30)
    const action = match[2]!.trim()
    const members = () => teams[teamName] || []
    const ensureTeam = () => { teams[teamName] ||= []; return teams[teamName] }

    if (/^add/i.test(action)) {
      const ids = this.getMentionedUserIds(subject)
      const botId = String(this.context.botUserId || "")
      const valid = ids.filter(id => id !== botId)
      if (!valid.length) return "必须 @ 至少一名成员（不能是骰子自己或@全体）。"
      const team = ensureTeam()
      for (const id of valid) if (!team.includes(id)) team.push(id)
      return `已添加 ${valid.length} 名玩家至团队 ${teamName}（现 ${team.length} 人）。`
    }
    if (/^(del|rm|delete|remove)/i.test(action)) {
      if (!teams[teamName]) return `没有叫 ${teamName} 的团队，或它已被清除。`
      const ids = this.getMentionedUserIds(subject)
      const before = teams[teamName]!.length
      teams[teamName] = teams[teamName].filter(id => !ids.includes(id))
      return `已从团队 ${teamName} 删除 ${before - teams[teamName]!.length} 名玩家（现 ${teams[teamName]!.length} 人）。`
    }
    if (/^clear/i.test(action)) {
      if (!teams[teamName]) return `没有叫 ${teamName} 的团队，或它已被清除。`
      delete teams[teamName]
      return `清空了团队 ${teamName}。`
    }
    if (/^call/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      return `呼叫 ${teamName}：` + team.map(id => this.memberLabel(id)).join(" ")
    }
    if (/^draw/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      const count = Math.min(team.length, Math.max(1, Number(action.match(/\d+/)?.[0]) || 1))
      const pool = [...team]
      const picked:string[] = []
      while (picked.length < count) picked.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0]!)
      return (count === 1
        ? `从团队 ${teamName} 中随机抽取到：` + picked.map(id => this.memberLabel(id)).join(" ")
        : `从团队 ${teamName} 中随机抽取 ${count} 名成员：` + picked.map(id => this.memberLabel(id)).join(" "))
    }
    if (/^(st|show|查看)$/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      return `队伍 ${teamName} 的属性：\n` + team.map(id => {
        const userSubject = this.withSubject(subject, id)
        return `${this.getUserName(userSubject)}：${this.renderCard(userSubject, this.getActiveCard(userSubject, state), config).split("\n").slice(2).join("；")}`
      }).join("\n")
    }
    if (/^(ra|rc|检定)\b/i.test(action) || /^ra/i.test(action) || /^rc/i.test(action)) {
      const team = members()
      if (!team.length) return `团队 ${teamName} 没有成员。`
      const expr = action.replace(/^(ra|rc|检定)\s*/i, "")
      const lines = []
      for (const id of team) {
        const userSubject = this.withSubject(subject, id)
        try {
          lines.push(this.rollCheckObject(userSubject, expr || "斗殴"))
        } catch { }
      }
      if (!lines.length) return "团队检定没有产生任何结果，请检查技能名。"
      return `团队 ${teamName} 检定 ${expr}：\n` + lines.map(l => `${l.name}：${l.diceText}=${l.roll}/${l.target} ${l.level}`).join("\n")
    }
    // 无动作：视为创建/查看
    ensureTeam()
    return `团队 ${teamName} 已就绪（现 ${teams[teamName]!.length} 人）。add @成员 添加；ra 技能 全队检定。`
  }

async handleEn(subject:Subject, raw = "") {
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
      const card = this.getActiveCard(this.resolveDelegate(subject).subject, state)
      if (this.isCardLocked(card)) return this.lockedCardReply(card)
      const lines = []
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
          result = `成长成功，增加 ${gain}（${target}→${after}，已写入人物卡）`
        }
        lines.push(renderTemplate(config.templates.en, {
          name: this.getUserName(subject),
          skill: token,
          target,
          roll,
          result
        }))
      }
      return lines.join("\n")
    }
    // 有自定义成长值(+N/+F/S)时先剥离，避免 +1/2 被当数值 token 解析
    const parsed = this.parseCheckArgs(gainToken ? tokensBase.join(" ") : raw)
    // sealdice 代骰：.en 技能 @某人 → 成长对方的卡（读写都用对方事件）
    const enDelegate = this.resolveDelegate(subject)
    const enSubject = enDelegate.subject
    const state = this.readState(config)
    const card = this.getActiveCard(enSubject, state)
    const rawKey = normalizeSkillName(parsed.skill)
    const attr = ATTR_ALIASES[parsed.skill] || ATTR_ALIASES[rawKey]
    // sealdice 语义：成长按"当前值"=卡值优先，未录但有官方默认(如 神秘学=5)时按默认值
    const storedValue = attr
      ? card.attrs?.[attr]
      : sealSkillLookupKeys(rawKey).reduce<number|undefined>((found, k) => found ?? card.skills?.[k], undefined) ?? this.getTargetValue(parsed.skill, NaN, enSubject)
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
      result = `成长成功，增加 ${gain}（${target}→${after}，已写入人物卡）`
    } else if (success) {
      result = `成长成功，增加 ${gain}（使用临时技能值，未修改人物卡）`
    } else if (!success && failGain > 0 && usesCardValue) {
      const after = Number(storedValue) + failGain
      if (attr) card.attrs[attr] = after
      else card.skills[key] = after
      result = `成长失败，按 +失败/成功 设定增加 ${failGain}（${target}→${after}，已写入人物卡）`
    }
    return renderTemplate(config.templates.en, {
      name: this.getUserName(enSubject),
      skill: parsed.skill,
      target,
      roll,
      result
    })
  }

}

const migrated=new Set(['drawCard','roll','initiativeRoll','initiative','observer','randomName','rsr','ww','dx','ek','ekgen','bonusRoll','penaltyRoll','team','who','ping','opposed','seaCocCheck','check','numberedCheck','bonusCheck','penaltyCheck','hiddenCheck','sanCheck','enCheck','coc','dnd','nameDnd','dndUtility','st','pc','nn','sn','setCoc','setDiceOption','jrrp','db','ti','li'])
const rules=[...DICE_COMMAND_RULES.filter(rule=>migrated.has(rule.fnc)),{fnc:'team',reg:'^[.。]\\s*team(?![A-Za-z])[\\s\\S]*$'}].map(rule=>({...rule,pattern:new RegExp(rule.reg,'iu')}))
const commandMatch=(command:string)=>rules.find(rule=>rule.pattern.test(command.trim()))
function canonical(value:unknown):string {
 if(value===null||typeof value!=='object')return JSON.stringify(value)
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']'
 const object=value as Record<string,unknown>
 return '{'+Object.keys(object).sort().map(key=>JSON.stringify(key)+':'+canonical(object[key])).join(',')+'}'
}
function freeze<T>(value:T):T {
 if(value&&typeof value==='object'){for(const item of Object.values(value))freeze(item);Object.freeze(value)}return value
}
function resolveConfig(input:AgentDiceBuiltinConfig):DiceConfig {
 const supplied=cleanJson(input)
 const allowed=['enabled','maxDiceCount','maxDiceSides','maxRounds','defaultRule','allowHiddenRoll','timeZone','templates','checkLevels','insanityTables','jrrpComments','decks']
 if(Object.keys(supplied).some(key=>!allowed.includes(key)))throw new Error('骰子内核配置无效')
 const decks=supplied.decks??{}
 if(!decks||typeof decks!=='object'||Array.isArray(decks)||Object.keys(decks).length>80||
   Object.entries(decks).some(([name,items])=>!name.trim()||name!==name.trim()||name.length>48||/[\u0000-\u001f\u007f]/u.test(name)||
     !Array.isArray(items)||items.length<1||items.length>200||items.some(item=>typeof item!=='string'||!item.trim()||item.length>800||
       Number(/^::(\d+)::/u.exec(item)?.[1]??1)>100)))throw new Error('牌堆配置无效')
 const config={...defaults,...supplied,...mergeDiceReplyConfig(supplied),decks}
 for(const [key,min,max]of [['maxDiceCount',1,10000],['maxDiceSides',2,100000000],['maxRounds',1,1000]] as const){if(!Number.isSafeInteger(config[key])||config[key]<min||config[key]>max)throw new Error('骰子内核配置无效')}
 if(typeof config.enabled!=='boolean'||typeof config.allowHiddenRoll!=='boolean'||typeof config.defaultRule!=='string'||typeof config.timeZone!=='string')throw new Error('骰子内核配置无效')
 if(Object.values(config.templates).some(value=>typeof value!=='string'||value.length>8000)||Object.values(config.checkLevels).some(value=>typeof value!=='string'||value.length>256)||
   Object.values(config.insanityTables).some(value=>!Array.isArray(value)||value.length>1000||value.some(row=>typeof row!=='string'||row.length>4000)))throw new Error('骰子内核文案无效')
 new Intl.DateTimeFormat('en-CA',{timeZone:config.timeZone})
 if(!/^(?:[0-5]|coc7|默认|标准|nofumble|不大失败|无大失败|crit1|大成功1|房规1)$/iu.test(config.defaultRule))throw new Error('骰子房规无效')
 return freeze(config)
}
function validateContext(context:AgentDiceBuiltinContext){
 if(!context||!isPlatformIdentifier(context.source?.messageId)||context.source.messageId==='0'||!isPlatformIdentifier(context.source.authorId)||context.source.authorId!==context.actor?.id||
  !Number.isSafeInteger(context.source.at)||context.source.at<=0||!Number.isFinite(new Date(context.source.at).getTime())||!storageIdentifier(context.actor.id)||typeof context.actor.name!=='string'||!context.actor.name.trim()||context.actor.name.length>256||
  !isPlatformIdentifier(context.groupId)||!Array.isArray(context.members)||context.members.length>4096||new Set(context.members.map(member=>member.id)).size!==context.members.length||
  context.members.some(member=>!storageIdentifier(member.id)||typeof member.name!=='string'||!member.name.trim()||member.name.length>256)||!Array.isArray(context.mentions)||context.mentions.length>128||context.mentions.some(id=>!isPlatformIdentifier(id))||typeof context.allows!=='function')throw new Error('骰子来源或成员快照无效')
 if(!context.allows('player',context.actor.id))throw new Error('骰子命令未获得当前玩家授权')
}

/** A pure, owner-local transition. Source claiming, durable random freezing and delivery belong to the engine. */
export function createAgentDiceBuiltin(input:AgentDiceBuiltinConfig={}) {
 const config=resolveConfig(input)
 const {decks,...previous}=config
 const deck=normalizeDiceDeck(decks,'Core')
 const visibleDecks=Object.keys(decks).filter(name=>!name.startsWith('_'))
 const definitionId='dice:builtin:v1:'+createHash('sha256').update(canonical(Object.keys(decks).length?config:previous)).digest('hex')
 return Object.freeze({
  definitionId,
  isCandidate:(command:string)=>config.enabled&&typeof command==='string'&&!!commandMatch(command),
  async evaluate(request:{readonly state:AgentDiceBuiltinState|null;readonly command:string;readonly context:AgentDiceBuiltinContext;readonly random:()=>number}):Promise<{readonly matched:boolean;readonly state:AgentDiceBuiltinState;readonly effects:readonly AgentDiceBuiltinEffect[];readonly events:readonly AgentDiceBuiltinEvent[];readonly subjectIds?:readonly string[]}>{
   const {command,context}=request,match=commandMatch(command)
   if(!config.enabled||!match)return {matched:false,state:request.state?cleanJson(request.state):{version:1,users:{},scene:{}},effects:[],events:[]}
   validateContext(context)
   if(command.length>16384||/(?:^|[^A-Za-z0-9_])(?:__proto__|prototype|constructor)(?=$|[^A-Za-z0-9_])/u.test(command))throw new Error('骰子命令字段无效')
   let draws=0
   const random=()=>{if(++draws>Math.max(10000,config.maxDiceCount*config.maxRounds*5))throw new Error('单条来源骰数超过限制');const value=request.random();if(!Number.isFinite(value)||value<0||value>=1)throw new Error('骰点随机源无效');return value}
   const runtime=new NeutralBuiltin(config,context,random,request.state)
   const initial=canonical({version:1,users:runtime.state.users,scene:runtime.state.groups.scene||{}})
   const actor=runtime.withSubject({subjectId:context.actor.id},context.actor.id)
   if(runtime.state.groups.scene?.observers?.includes(context.actor.id)&&match.fnc!=='observer')return freeze({matched:true,state:{version:1 as const,users:runtime.state.users,scene:runtime.state.groups.scene||{}},effects:[],events:[]})
   const text=normalizeDiceCommandText(command.trim()),strip=(head:string)=>stripDiceCommand(text,head)
   let output='',hidden=false
   switch(match.fnc){
    case 'drawCard': {
     const name=strip('(draw|抽牌)').trim()
     const action=/^(keys|list|search|desc|reload)(?:\s+(.+))?$/iu.exec(name)
     if (action) {
      const filter=action[2]?.toLowerCase()
      const matched=visibleDecks.filter(key=>!filter||key.toLowerCase().includes(filter))
      if (action[1]?.toLowerCase()==='reload') output='牌堆来自受控配置。请在控制台「命令 / 骰子」保存牌堆，然后重载该配置。'
      else if (action[1]?.toLowerCase()==='desc') output=filter&&visibleDecks.includes(action[2]!)?
       action[2]+' · '+(decks[action[2]!]?.length??0)+' 张牌。发送 .draw '+action[2]+' 抽取。':'请提供牌堆名称，可用 .draw keys 查看。'
      else output=matched.length?'可用牌堆：'+matched.map(key=>key+'（'+decks[key]!.length+'）').join('、'):'没有符合条件的牌堆。'
     } else if (deck && visibleDecks.includes(name)) {
      try {
       output=name+' · '+executeDiceDeck(deck,name,true,{playerName:context.actor.name,
        maxDepth:8,maxDraws:32,maxTextLength:1800},0,runtime.rollInt.bind(runtime))
      } catch { output='此牌堆的抽取规则暂时无法完成。' }
     } else output=name?'牌堆未找到。用 .draw 查看可用牌堆。':
      visibleDecks.length?'可用牌堆：'+visibleDecks.join('、'):'本实例尚未配置牌堆。'
     break
    }
    case 'roll': output=runtime.handleRoll(actor,strip('(r(?![A-Za-z])|roll)'));break
    case 'initiativeRoll':output=await runtime.handleInitiativeRoll(actor,strip('ri'));break
    case 'initiative':output=await runtime.handleInitiative(actor,strip('(init|先攻)'));break
    case 'observer': {const head=/^\.(obon|oboff|ob)\s*([\s\S]*)$/iu.exec(text)!;output=await runtime.handleObserve(actor,head[1]?.toLowerCase()==='obon'?'on':head[1]?.toLowerCase()==='oboff'?'off':head[2]||'');break}
    case 'randomName':output=runtime.handleName(actor,strip('name'));break
    case 'nameDnd':output=runtime.handleNameDnd(actor,strip('namednd'));break
    case 'rsr':output=runtime.handleRsr(actor,strip('rsr'));break
    case 'ww':output=runtime.handleWw(actor,strip('ww'));break
    case 'dx':output=runtime.handleDx(actor,strip('dx'));break
    case 'ek':output=runtime.handleEk(actor,strip('ek'));break
    case 'ekgen':output=runtime.handleEkgen(actor,strip('ekgen'));break
    case 'bonusRoll':case 'penaltyRoll':{const parsed=/^\.(bp|pp)(\d+)?\s*([\s\S]*)$/iu.exec(text)!;output=runtime.handleBonusPenaltyRoll(actor,parsed[3]||'',(Number(parsed[2])||1)*(match.fnc==='bonusRoll'?1:-1));break}
    case 'team':{const raw=strip('(组队|team)'),action=/^\S+\s+([\s\S]+)$/u.exec(raw)?.[1];if(action&&!/^(?:st|show|查看|ra|rc|检定|call|draw)(?:\b|[^A-Za-z])/iu.test(action)&&!context.allows('admin'))throw new Error('团队变更未授权');output=await runtime.handleTeam(actor,raw);break}
    case 'who':output=runtime.handleWho(actor,strip('who'));break
    case 'ping':output='pong！骰子内核在线。';break
    case 'opposed':output=runtime.handleOpposed(actor,strip('rav'));break
    case 'seaCocCheck':{const parsed=/^\.(rab|rap|rahb|rahp|rah|ra)(\d+)?(#)?(\d+)?(b|p)?\s*([\s\S]*)$/iu.exec(text)!;
     const head=(parsed[1]||'ra').toLowerCase(),num=Number(parsed[2])||0,after=Number(parsed[4])||0,suffix=(parsed[5]||'').toLowerCase()
     const modifier=parsed[3]?(head.includes('b')||suffix==='b'?1:head.includes('p')||suffix==='p'?-1:0):head.includes('b')?(num||1):head.includes('p')?-(num||1):undefined
     const rounds=parsed[3]?(after||num||1):(after||(!head.includes('b')&&!head.includes('p')?num:0)||undefined)
     const options={...(modifier===undefined?{}:{modifier}),...(rounds===undefined?{}:{rounds})};hidden=head.includes('h')
     output=hidden?await runtime.handleHiddenCheck(actor,parsed[6]||'',options):runtime.handleCheck(actor,parsed[6]||'',options);break}
    case 'numberedCheck':{const parsed=/^\.(?:ra|rc)([+\-]?\d+)\s*([\s\S]*)$/iu.exec(text)!;output=runtime.handleCheck(actor,parsed[2]||'',{modifier:Number(parsed[1])||0});break}
    case 'check':{const raw=strip('(ra|rc)');output=/^\.rc/iu.test(text)&&runtime.shouldUseDndCheck(actor,raw)?runtime.handleDndCheck(actor,raw):runtime.handleCheck(actor,raw);break}
    case 'bonusCheck':case 'penaltyCheck':{const parsed=/^\.(rb|rp)(\d+)?\s*([\s\S]*)$/iu.exec(text)!;output=runtime.handleCheck(actor,parsed[3]||'',{modifier:(Number(parsed[2])||1)*(match.fnc==='bonusCheck'?1:-1)});break}
    case 'hiddenCheck':hidden=true;output=await runtime.handleHiddenCheck(actor,strip('(rh|rah)'));break
    case 'sanCheck':output=await runtime.handleSan(actor,strip('sc'));break
    case 'enCheck':output=await runtime.handleEn(actor,strip('en'));break
    case 'coc':output=runtime.handleCoc(actor,strip('(coc7?|天命)'));break
    case 'jrrp':output=runtime.handleJrrp(actor);break
    case 'db':output=runtime.handleDb(actor,strip('(db|伤害加值)'));break
    case 'dnd':output=runtime.handleDnd(actor,strip('(dnd5e?|dnd)'));break
    case 'dndUtility':{const parsed=/^\.(buff|ss|cast|longrest|ds)\s*([\s\S]*)$/iu.exec(text)!;output=await runtime.handleDndUtility(actor,parsed[1]||'',parsed[2]||'');break}
    case 'st':output=await runtime.handleSt(actor,strip('st'));break
    case 'pc':output=await runtime.handlePc(actor,strip('pc'));break
    case 'nn':output=await runtime.handleNn(actor,strip('nn'));break
    case 'sn':{const raw=strip('sn'),template=await runtime.applyBuiltinCardTemplate(actor,raw);output=template?`群名片模板已排队：${template}`:await runtime.handleSn(actor,raw);break}
    case 'setCoc':output=await runtime.handleSetCoc(actor,strip('setcoc'));break
    case 'setDiceOption':output=await runtime.handleSetOption(actor,strip('set'));break
    case 'ti':case 'li':output=runtime.handleInsanity(match.fnc);break
   }
   if(output.length>32000||runtime.effects.length>127)throw new Error('骰子结果超过限制')
   const state:AgentDiceBuiltinState={version:1,users:runtime.state.users,scene:runtime.state.groups.scene||{}}
   const events:AgentDiceBuiltinEvent[]=[]
   const source=cleanJson(context.source),subjectIds=[...runtime.subjects]
   if(canonical(state)!==initial||runtime.effects.some(effect=>effect.kind==='card'))events.push({kind:'card_change',source,actorId:context.actor.id,subjectIds,visibility:hidden?'private':'public',command:hidden?'hidden':match.fnc})
   // Hidden result bodies are kept only in the private delivery effect and never enter archiveable events.
   if(output&&!hidden){events.push({kind:'dice_result',source,actorId:context.actor.id,subjectIds,visibility:'public',command:match.fnc,text:output});runtime.effects.push({kind:'public',text:output,eventIndex:events.length-1})}
   else if(output)runtime.effects.push({kind:'public',text:output})
   return freeze(cleanJson({matched:true,state,effects:runtime.effects,events,subjectIds}))
  },
 })
}
