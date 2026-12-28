import type {DiceSender} from '../../../../../packages/core/contracts/dice.js'
import type {RuleActor,RuleStored,RuleGroupState,RuleSession,RuleCampaign,RuleStatusState} from '../../../../../packages/core/contracts/rulePack.js'
import type {RuleField,RuleAction,RuleCommand} from '../../../../../packages/core/contracts/diceRuleSchema.js'
import type {RulePack,RuleDraft as StoredRuleDraft,RuleDescription,RuleRuntime as StoredRuleRuntime,RuleResult} from '../../../../../packages/core/contracts/ruleRuntime.js'
import type {evaluateDiceRuleExpression} from './DiceRuleExpression.js'

export type RuleDraft = Omit<StoredRuleDraft, 'container'>
type RuntimeData = Omit<StoredRuleRuntime, 'state' | 'e' | 'actorDraft' | 'entityDrafts'> & {
  actorDraft: RuleDraft
  entityDrafts: Map<string, RuleDraft>
}
export interface EvalOptions {allowDice?:boolean;remainingDice?:number|null;random?:()=>number;status?:RuleStatusState|null}

export const RULE_COMMAND_ALIASES = {
  card: new Set(["卡", "card"]),
  set: new Set(["设", "set"]),
  get: new Set(["查", "get"]),
  clear: new Set(["删", "clear"]),
  role: new Set(["权限", "role", "roles"]),
  npc: new Set(["npc"]),
  groupCard: new Set(["群卡", "groupcard"]),
  groupSet: new Set(["群设", "groupset"]),
  groupGet: new Set(["群查", "groupget"]),
  session: new Set(["团务", "session"]),
  campaign: new Set(["战役", "campaign", "群组"]),
  initiative: new Set(["先攻", "init"]),
  status: new Set(["状态", "status"]),
  item: new Set(["物品", "item", "inventory"]),
  ability: new Set(["技能", "ability", "abilities", "spell"]),
  audit: new Set(["审计", "audit"]),
  delivery: new Set(["投递", "delivery"])
}
export const actorStorageKey=(actor:RuleActor)=>`${actor.kind}:${actor.id}`
export const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{}

export function normalizeText(value:unknown = "") {
  return String(value ?? "").trim()
}

export function cloneJson<T>(value:T):T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function normalizeCommandText(value = "") {
  const text = normalizeText(value)
  return text.startsWith("。") ? `.${text.slice(1)}` : text
}

export function parseQuotedTokens(value = "") {
  const text = String(value || "")
  const tokens = []
  let current = ""
  let quote = ""
  let escaping = false
  for (const ch of text) {
    if (escaping) {
      current += ch
      escaping = false
      continue
    }
    if (ch === "\\" && quote) {
      escaping = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = ""
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (quote) throw new Error("参数中的引号没有闭合")
  if (current) tokens.push(current)
  return tokens
}

export function matchTextAlias(text:unknown, aliases:string[] = []) {
  const source = String(text || "")
  const ordered = [...new Set(aliases.map(String))].sort((a, b) => b.length - a.length)
  for (const alias of ordered) {
    if (!source.toLowerCase().startsWith(alias.toLowerCase())) continue
    const rest = source.slice(alias.length)
    if (!rest || /^\s/.test(rest) || /[^A-Za-z]/.test(alias[alias.length - 1] || "") || /^[^A-Za-z]/.test(rest)) {
      return { alias, rest: rest.trim() }
    }
  }
  return null
}

function getOwnPath(root:unknown, reference:unknown) {
  let value = root
  for (const part of String(reference || "").split(".")) {
    if (!part || value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return undefined
    value = (value as Record<string,unknown>)[part]
  }
  return value
}

export function renderRuleTemplate(template:unknown, context:unknown, { strict = true } = {}) {
  return String(template || "").replace(/\{([^{}]+)\}/g, (_, reference) => {
    const value = getOwnPath(context, reference.trim())
    if (value === undefined) {
      if (strict) throw new Error(`模板变量不存在：${reference.trim()}`)
      return ""
    }
    if (Array.isArray(value)) return value.join("、")
    return value === null ? "" : String(value)
  })
}

export function resolveDefaultValue(value:unknown, sender:DiceSender) {
  if (typeof value !== "string") return value
  return value
    .replaceAll("{sender.card}", sender.card || sender.nickname || "")
    .replaceAll("{sender.nickname}", sender.nickname || sender.card || "")
}

export function previewValue(definition:Partial<RuleField> = {}) {
  if (definition.default !== undefined) return resolveDefaultValue(definition.default, { card: "示例角色", nickname: "示例角色" })
  if (definition.type === "string") return "示例"
  if (definition.type === "boolean") return false
  const value = Math.max(Number(definition.min) || 0, 0)
  return definition.max !== undefined ? Math.min(value, Number(definition.max)) : value
}

export function convertInputValue(raw:unknown, definition:RuleField, path = "value") {
  if (definition.type === "string") return String(raw)
  if (definition.type === "boolean") {
    const normalized = String(raw).toLowerCase()
    if (["true", "1", "yes", "on", "是", "开"].includes(normalized)) return true
    if (["false", "0", "no", "off", "否", "关"].includes(normalized)) return false
    throw new Error(`${path} 必须是布尔值`)
  }
  if (definition.type === "enum") {
    const candidate = (definition.enum || []).find(item => String(item) === String(raw))
    if (candidate === undefined) throw new Error(`${path} 可选值：${(definition.enum || []).join("、")}`)
    return candidate
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || (definition.type === "integer" && !Number.isInteger(value))) throw new Error(`${path} 必须是${definition.type === "integer" ? "整数" : "数字"}`)
  return value
}

export function validateFieldValue(value:unknown, definition:RuleField, path:string) {
  if (definition.type === "integer" && !Number.isInteger(value)) throw new Error(`${path} 必须是整数`)
  if (definition.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) throw new Error(`${path} 必须是有限数字`)
  if (definition.type === "string" && typeof value !== "string") throw new Error(`${path} 必须是字符串`)
  if (definition.type === "boolean" && typeof value !== "boolean") throw new Error(`${path} 必须是布尔值`)
  if (["integer", "number"].includes(definition.type)) {
    if (definition.min !== undefined && Number(value) < definition.min) throw new Error(`${path} 不能小于 ${definition.min}`)
    if (definition.max !== undefined && Number(value) > definition.max) throw new Error(`${path} 不能大于 ${definition.max}`)
  }
  if (definition.max_length && Array.from(String(value)).length > definition.max_length) throw new Error(`${path} 长度不能超过 ${definition.max_length}`)
  if (Array.isArray(definition.enum) && !definition.enum.some(item => typeof item === typeof value && item === value)) throw new Error(`${path} 可选值：${definition.enum.join("、")}`)
  return value
}

export function drawTable(definition:RulePack['tables'][string]|undefined, random:()=>number) {
 const entries=(definition?.entries||[]).map(entry=>typeof entry==='string'?{text:entry}:entry)
 const total=entries.reduce((sum,entry)=>sum+Math.max(1,Number(entry.weight)||1),0)
 let cursor=Math.floor(random()*total)
 for(const entry of entries){const weight=Math.max(1,Number(entry.weight)||1);if(cursor<weight)return {text:String(entry.text||''),value:entry.value??null,tags:entry.tags||[]};cursor-=weight}
 const entry=entries[entries.length-1];return {text:String(entry?.text||''),value:entry?.value??null,tags:entry?.tags||[]}
}

export abstract class DiceRuleEvaluator<Context, State, Runtime extends RuntimeData> {
  protected abstract ruleRandom(): () => number
  protected abstract ruleTimestamp(): string
  protected abstract resolveArgumentActor(context: Context, raw: unknown, state: RuleGroupState, allowed: string[]): Promise<RuleActor>
  protected abstract decodeActionActor(value: unknown): RuleActor
  protected abstract sanitizeAudit(value: unknown): unknown
  abstract evaluate(source: unknown, context: unknown, pack: RulePack, options?: EvalOptions): ReturnType<typeof evaluateDiceRuleExpression>
  abstract createLifecycleRuntime(state: State, request: Context, pack: RulePack, ruleState: RuleGroupState, actor: RuleActor, sharedGroupStored: RuleStored | null): Runtime
  abstract finishBuiltinBatch(request: Context, pack: RulePack, state: State, ruleState: RuleGroupState, runtimes: Runtime[], command: string, text: string, options?: {logState?: State}): Promise<string | RuleResult>

  buildPersistentValues(pack:RulePack, stored:RuleStored|null|undefined, sender:DiceSender) {
    const values = stored && typeof stored.values === "object" && stored.values ? { ...stored.values } : {}
    const fields = pack.character?.fields || {}
    for (const [id, definition] of Object.entries(fields)) {
      if (definition.formula !== undefined) continue
      if (definition.persistent === false) {
        delete values[id]
        if (definition.default !== undefined) values[id] = resolveDefaultValue(definition.default, sender)
        continue
      }
      if (!Object.prototype.hasOwnProperty.call(values, id) && definition.default !== undefined) values[id] = resolveDefaultValue(definition.default, sender)
    }
    return values
  }

  buildStoredValues(pack:RulePack, values:Record<string,unknown>) {
    const stored = { ...(values || {}) }
    for (const [id, definition] of Object.entries(pack.character?.fields || {})) {
      if (definition.persistent === false) delete stored[id]
    }
    return stored
  }

  applyMigration(pack:RulePack, stored:RuleStored|null|undefined, sender:DiceSender, { scope = "character" } = {}) {
    const current:RuleStored = stored && typeof stored === "object" ? { ...stored, values: { ...(stored.values || {}) } } : { values: {} }
    const targetVersion = pack.compatibility?.package_version || "1.0.0"
    let version = current._packageVersion
    if (version && version !== targetVersion) {
      const visited = new Set()
      while (version !== targetVersion) {
        if (visited.has(version)) throw new Error(`规则数据迁移存在循环：${[...visited, version].join(" -> ")}`)
        visited.add(version)
        const migration = (pack.compatibility?.migrations || []).find(item => item.from === version)
        if (!migration) throw new Error(`规则数据仍是 ${version}，但 ${targetVersion} 没有从该版本出发的迁移；已停止访问，原数据未改写`)
        const rename = scope === "group" ? migration.rename_group_fields : migration.rename_fields
        const defaults = scope === "group" ? migration.add_group_defaults : migration.add_defaults
        for (const [oldId, newId] of Object.entries(rename || {})) {
          if (Object.prototype.hasOwnProperty.call(current.values, oldId) && !Object.prototype.hasOwnProperty.call(current.values, newId)) current.values[newId] = current.values[oldId]
          delete current.values[oldId]
        }
        for (const [id, value] of Object.entries(defaults || {})) {
          if (!Object.prototype.hasOwnProperty.call(current.values, id)) current.values[id] = value
        }
        version = migration.to || targetVersion
        if (visited.size > 20) throw new Error("规则数据迁移步骤超过 20，已停止访问")
      }
    }
    if (scope === "character") current.values = this.buildPersistentValues(pack, current, sender)
    current._packageVersion = targetVersion
    return current
  }

  computeDerived(pack:RulePack, attr:Record<string,unknown>, extraContext:Record<string,unknown>&{__random?:()=>number} = {}, fields = pack.character?.fields || {}) {
    const derived:Record<string,unknown> = {}
    const visiting = new Set()
    const resolve = (id:string):unknown => {
      if (Object.prototype.hasOwnProperty.call(derived, id)) return derived[id]
      const definition = fields[id]
      if (!definition || definition.formula === undefined) throw new Error(`未知派生字段 ${id}`)
      if (visiting.has(id)) throw new Error(`派生字段循环依赖：${[...visiting, id].join(" -> ")}`)
      visiting.add(id)
      const proxy = new Proxy(derived, {
        get: (target, key) => typeof key === "string" && !Object.prototype.hasOwnProperty.call(target, key) && fields[key]?.formula !== undefined ? resolve(key) : typeof key==='string'?target[key]:undefined,
        has: (target, key) => Object.prototype.hasOwnProperty.call(target, key) || typeof key==='string'&&fields[key]?.formula !== undefined,
        getOwnPropertyDescriptor: (target, key) => Object.prototype.hasOwnProperty.call(target, key)
          ? Object.getOwnPropertyDescriptor(target, key)
          : typeof key==='string'&&fields[key]?.formula !== undefined ? { enumerable: true, configurable: true, value: resolve(key) } : undefined
      })
      const value = this.evaluate(definition.formula, { ...extraContext, attr, derived: proxy }, pack, { random: extraContext.__random || this.ruleRandom() }).value
      visiting.delete(id)
      derived[id] = validateFieldValue(value, definition, `derived.${id}`)
      return derived[id]
    }
    for (const [id, definition] of Object.entries(fields)) if (definition.formula !== undefined) resolve(id)
    return derived
  }

  buildGroupStored(pack:RulePack, ruleState:RuleGroupState, sender:DiceSender) {
    const definitions = pack.group?.fields || {}
    const stored = this.applyMigration(pack, ruleState.group, sender, { scope: "group" })
    for (const [id, definition] of Object.entries(definitions)) {
      if (definition.formula !== undefined) continue
      if (definition.persistent === false) {
        delete stored.values[id]
        if (definition.default !== undefined) stored.values[id] = resolveDefaultValue(definition.default, sender)
      } else if (!Object.prototype.hasOwnProperty.call(stored.values, id) && definition.default !== undefined) {
        stored.values[id] = resolveDefaultValue(definition.default, sender)
      }
    }
    return stored
  }

  buildInventoryContext(pack:RulePack, stored:Pick<RuleStored,"inventory">|undefined) {
    const inventory = stored?.inventory || {}
    const result:Record<string,Record<string,number|boolean>> = {}
    for (const id of Object.keys(pack.items || {})) {
      const current = inventory[id] || {quantity:0}
      result[id] = { quantity: Math.max(0, Number(current.quantity) || 0), equipped: Boolean(current.equipped) }
    }
    return result
  }

  buildAbilityContext(pack:RulePack, stored:Pick<RuleStored,"abilities">|undefined) {
    const abilities = stored?.abilities || {}
    const result:Record<string,Record<string,number|boolean>> = {}
    for (const id of Object.keys(pack.abilities || {})) {
      const current = abilities[id] || {rank:0,cooldown:0}
      result[id] = {
        learned: Boolean(current.learned),
        rank: Math.max(0, Number(current.rank) || 0),
        cooldown: Math.max(0, Number(current.cooldown) || 0),
        uses: Math.max(0, Number(current.uses) || 0)
      }
    }
    return result
  }

  describeDraft(pack:RulePack, draft:RuleDraft, shared:Record<string,unknown>, session:RuleSession, random:()=>number):RuleDescription {
    const derived = this.computeDerived(pack, draft.attr, { shared, inventory: draft.inventory, abilities: draft.abilities, session, __random: random })
    return {
      id: draft.actor.id,
      name: draft.actor.name,
      kind: draft.actor.kind,
      attr: draft.attr,
      derived,
      statuses: draft.stored.statuses || {},
      inventory: draft.inventory,
      abilities: draft.abilities
    }
  }

  async parseArguments(command:RuleCommand, raw:string, request:Context, ruleState:RuleGroupState) {
    const tokens = parseQuotedTokens(raw)
    const result:Record<string,unknown> = {}
    let cursor = 0
    for (const definition of command.arguments || []) {
      if (definition.type === "actor") {
        const allowed = definition.allowed || ["self"]
        const rawValues = definition.multiple === true
          ? tokens.slice(cursor)
          : tokens[cursor] === undefined ? [] : [tokens[cursor]]
        cursor += definition.multiple === true ? rawValues.length : rawValues.length ? 1 : 0
        if (!rawValues.length) {
          if (definition.required) throw new Error(`缺少参数：${definition.label || definition.id}`)
          if (allowed.includes("self")) result[definition.id] = definition.multiple ? [await this.resolveArgumentActor(request, "self", ruleState, allowed)] : await this.resolveArgumentActor(request, "self", ruleState, allowed)
          continue
        }
        const actors:RuleActor[] = []
        for (const token of rawValues) {
          const actor = await this.resolveArgumentActor(request, token, ruleState, allowed)
          if (!actors.some(item => actorStorageKey(item) === actorStorageKey(actor))) actors.push(actor)
        }
        result[definition.id] = definition.multiple ? actors : actors[0]
        continue
      }
      let rawValue
      if (definition.rest) {
        rawValue = tokens.slice(cursor).join(" ")
        cursor = tokens.length
      } else rawValue = tokens[cursor++]
      if (rawValue === undefined || rawValue === "") {
        if (definition.required) throw new Error(`缺少参数：${definition.label || definition.id}`)
        if (definition.default !== undefined) result[definition.id] = definition.default
        continue
      }
      const value = convertInputValue(rawValue, definition, `arg.${definition.id}`)
      if (["integer", "number"].includes(definition.type)) {
        if (definition.min !== undefined && Number(value) < definition.min) throw new Error(`${definition.label || definition.id} 不能小于 ${definition.min}`)
        if (definition.max !== undefined && Number(value) > definition.max) throw new Error(`${definition.label || definition.id} 不能大于 ${definition.max}`)
      }
      result[definition.id] = value
    }
    if (cursor < tokens.length) throw new Error(`多余参数：${tokens.slice(cursor).join(" ")}`)
    return result
  }

  refreshRuleContext(pack:RulePack, runtime:Runtime, targetDraft:RuleDraft|null = null, status:RuleStatusState|null = null) {
    const shared = runtime.groupStored.values
    const session = runtime.ruleState.session
    const actor = this.describeDraft(pack, runtime.actorDraft, shared, session, runtime.random)
    const target = targetDraft ? this.describeDraft(pack, targetDraft, shared, session, runtime.random) : runtime.defaultTarget
    runtime.context.attr = actor.attr
    runtime.context.derived = actor.derived
    runtime.context.inventory = actor.inventory
    runtime.context.abilities = actor.abilities
    runtime.context.shared = shared
    runtime.context.session = session
    runtime.context.target = target || null
    runtime.context.status = status || null
    return { actor, target }
  }

  getActionDrafts(action:RuleAction, runtime:Runtime) {
    const scope = action.scope || "actor"
    if (scope === "actor") return [runtime.actorDraft]
    if (scope === "group") return [{
      key: "group",
      actor: { kind: "group", id: String(runtime.context.group.id), name: "群共享状态",role:"group",self:false },
      container:{},original:undefined,abilities:{},commit:()=>{},
      attr: runtime.groupStored.values,
      stored: runtime.groupStored,
      inventory: {},
      group: true
    }]
    const value = runtime.args[action.target||""]
    const actors = (Array.isArray(value) ? value : value ? [value] : []).map(this.decodeActionActor)
    if (!actors.length) throw new Error(`目标参数 ${action.target} 为空`)
    return actors.map(actor => {
      const draft = runtime.entityDrafts.get(actorStorageKey(actor))
      if (!draft) throw new Error(`目标状态没有加载：${actor.name || actor.id}`)
      return draft
    })
  }

  evaluateActionValue(source:unknown, pack:RulePack, runtime:Runtime, targetDraft:RuleDraft|undefined, options:EvalOptions = {}) {
    this.refreshRuleContext(pack, runtime, targetDraft?.group ? null : targetDraft, options.status)
    return this.evaluate(source, runtime.context, pack, { ...options, random: runtime.random }).value
  }

  applyValueAction(pack:RulePack, action:RuleAction, runtime:Runtime, draft:RuleDraft, options:EvalOptions = {}) {
    const fields = draft.group ? pack.group?.fields || {} : pack.character?.fields || {}
    const definition = fields[action.field||""]
    if (!definition || definition.formula !== undefined) throw new Error(`字段 ${action.field} 不可写入`)
    const before = draft.attr[action.field||""]
    if (action.op === "clear") {
      delete draft.attr[action.field||""]
      if (definition.default !== undefined) draft.attr[action.field||""] = resolveDefaultValue(definition.default, { card: draft.actor.name, nickname: draft.actor.name })
    } else if (action.op === "clamp") {
      const min = Number(this.evaluateActionValue(action.min, pack, runtime, draft, options))
      const max = Number(this.evaluateActionValue(action.max, pack, runtime, draft, options))
      if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) throw new Error(`字段 ${action.field} 的 clamp 范围无效`)
      draft.attr[action.field||""] = Math.min(max, Math.max(min, Number(before)))
    } else {
      const value = this.evaluateActionValue(action.value, pack, runtime, draft, options)
      if (action.op === "set") draft.attr[action.field||""] = value
      else if (action.op === "add") draft.attr[action.field||""] = Number(before) + Number(value)
      else if (action.op === "subtract") draft.attr[action.field||""] = Number(before) - Number(value)
      else if (action.op === "min") draft.attr[action.field||""] = Math.min(Number(before), Number(value))
      else if (action.op === "max") draft.attr[action.field||""] = Math.max(Number(before), Number(value))
    }
    validateFieldValue(draft.attr[action.field||""], definition, `${draft.group ? "shared" : "attr"}.${action.field}`)
    if (!draft.group) draft.stored.values = this.buildStoredValues(pack, draft.attr)
    return { before, after: draft.attr[action.field||""] }
  }

  async applyStatusAction(pack:RulePack, action:RuleAction, runtime:Runtime, draft:RuleDraft, depth:number) {
    if (draft.group) throw new Error("状态不能作用于群共享字段")
    const definition = pack.statuses?.[action.status||""]
    if (!definition) throw new Error(`未知状态 ${action.status}`)
    draft.stored.statuses ||= {}
    const previous = draft.stored.statuses[action.status||""] ? { ...draft.stored.statuses[action.status||""]! } : null
    if (action.op === "remove_status") {
      if (previous && definition.on_expire?.length) {
        await this.applyActionList(pack, definition.on_expire, { ...runtime, actorDraft: draft }, depth + 1, { status: { id: action.status, ...previous } })
      }
      delete draft.stored.statuses[action.status||""]
      return { before: previous, after: null }
    }
    const stacks = Math.max(1, Math.trunc(Number(action.stacks === undefined ? 1 : this.evaluateActionValue(action.stacks, pack, runtime, draft))))
    const durationSource = action.duration ?? definition.default_duration
    const duration = durationSource === undefined ? null : Math.max(1, Math.trunc(Number(this.evaluateActionValue(durationSource, pack, runtime, draft))))
    const maxStacks = Math.max(1, Number(definition.max_stacks) || 1)
    const current = {
      stacks: Math.min(maxStacks, Math.max(0, Number(previous?.stacks) || 0) + stacks),
      duration: duration ?? previous?.duration ?? null,
      appliedAt: previous?.appliedAt || this.ruleTimestamp(),
      source: runtime.actorDraft.actor.id
    }
    draft.stored.statuses[action.status||""] = current
    if (definition.on_apply?.length) {
      await this.applyActionList(pack, definition.on_apply, { ...runtime, actorDraft: draft }, depth + 1, { status: { id: action.status, ...current } })
    }
    return { before: previous, after: { ...current } }
  }

  applyItemAction(pack:RulePack, action:RuleAction, runtime:Runtime, draft:RuleDraft) {
    if (draft.group) throw new Error("物品不能作用于群共享字段")
    const definition = pack.items?.[action.item||""]
    if (!definition) throw new Error(`未知物品 ${action.item}`)
    draft.stored.inventory ||= {}
    const previous = draft.stored.inventory[action.item||""] ? { ...draft.stored.inventory[action.item||""]! } : { quantity: 0, equipped: false }
    const current = { ...previous }
    if (["add_item", "remove_item"].includes(action.op)) {
      const quantity = Math.max(1, Math.trunc(Number(action.quantity === undefined ? 1 : this.evaluateActionValue(action.quantity, pack, runtime, draft))))
      current.quantity += action.op === "add_item" ? quantity : -quantity
      if (current.quantity < 0) throw new Error(`${definition.label || action.item} 数量不足`)
      const max = definition.stackable === false ? 1 : Math.max(1, Number(definition.max_quantity) || 1000000)
      if (current.quantity > max) throw new Error(`${definition.label || action.item} 数量不能超过 ${max}`)
      if (current.quantity === 0) current.equipped = false
    } else if (action.op === "equip") {
      if (current.quantity < 1) throw new Error(`没有可装备的 ${definition.label || action.item}`)
      if (definition.slot) {
        for (const [itemId, itemState] of Object.entries(draft.stored.inventory)) {
          if (itemId !== action.item && itemState?.equipped && pack.items?.[itemId]?.slot === definition.slot) itemState.equipped = false
        }
      }
      current.equipped = true
    } else current.equipped = false
    if (current.quantity === 0) delete draft.stored.inventory[action.item||""]
    else draft.stored.inventory[action.item||""] = current
    draft.inventory = this.buildInventoryContext(pack, draft.stored)
    return { before: previous, after: current.quantity === 0 ? null : { ...current } }
  }

  applyAbilityAction(pack:RulePack, action:RuleAction, runtime:Runtime, draft:RuleDraft) {
    if (draft.group) throw new Error("能力不能作用于群共享字段")
    const definition = pack.abilities?.[action.ability||""]
    if (!definition) throw new Error(`未知能力 ${action.ability}`)
    draft.stored.abilities ||= {}
    const previous = draft.stored.abilities[action.ability||""] ? { ...draft.stored.abilities[action.ability||""]! } : { learned: false, rank: 0, cooldown: 0, uses: 0 }
    let current = { ...previous }
    if (action.op === "learn_ability") {
      const rank = Math.max(1, Math.trunc(Number(action.rank === undefined ? Math.max(1, current.rank || 1) : this.evaluateActionValue(action.rank, pack, runtime, draft))))
      const maxRank = Math.max(1, Number(definition.max_rank) || 1)
      if (rank > maxRank) throw new Error(`${definition.label || action.ability} 等级不能超过 ${maxRank}`)
      current = { ...current, learned: true, rank }
    } else if (action.op === "forget_ability") {
      delete draft.stored.abilities[action.ability||""]
      draft.abilities = this.buildAbilityContext(pack, draft.stored)
      return { before: previous, after: null }
    } else if (action.op === "reset_ability") {
      if (!current.learned) throw new Error(`尚未学习 ${definition.label || action.ability}`)
      current.cooldown = 0
    } else {
      if (!current.learned) throw new Error(`尚未学习 ${definition.label || action.ability}`)
      if (Number(current.cooldown) > 0) throw new Error(`${definition.label || action.ability} 仍有 ${current.cooldown} 回合冷却`)
      if (definition.resource_field) {
        const resourceDraft = definition.resource_scope === "group"
          ? { group: true, attr: runtime.groupStored.values, actor: { kind: "group", id: String(runtime.context.group.id), name: "群共享状态" } }
          : draft
        const fields = definition.resource_scope === "group" ? pack.group?.fields || {} : pack.character?.fields || {}
        const fieldDefinition = fields[definition.resource_field]
        const before = Number(resourceDraft.attr[definition.resource_field])
        const cost = Math.max(0, Number(definition.resource_cost) || 0)
        if (!Number.isFinite(before) || before < cost) throw new Error(`${fieldDefinition?.label || definition.resource_field} 不足，需要 ${cost}`)
        resourceDraft.attr[definition.resource_field] = before - cost
        validateFieldValue(resourceDraft.attr[definition.resource_field], fieldDefinition!, `${definition.resource_scope === "group" ? "shared" : "attr"}.${definition.resource_field}`)
        runtime.auditActions.push({ op: "ability_cost", scope: definition.resource_scope || "actor", target: this.sanitizeAudit(resourceDraft.actor), field: definition.resource_field, before, after: resourceDraft.attr[definition.resource_field] })
      }
      current.cooldown = Math.max(0, Number(definition.cooldown) || 0)
      current.uses = Math.max(0, Number(current.uses) || 0) + 1
    }
    draft.stored.abilities[action.ability||""] = current
    draft.abilities = this.buildAbilityContext(pack, draft.stored)
    return { before: previous, after: { ...current } }
  }

  async applyActionList(pack:RulePack, actions:RuleAction[]|undefined, runtime:Runtime, depth = 0, options:EvalOptions = {}) {
    if (!actions?.length) return
    if (depth > 8) throw new Error("状态或事件动作递归超过 8 层")
    for (const action of actions) {
      for (const draft of this.getActionDrafts(action, runtime)) {
        if (action.when !== undefined && !Boolean(this.evaluateActionValue(action.when, pack, runtime, draft, options))) continue
        let change
        if (["set", "add", "subtract", "min", "max", "clamp", "clear"].includes(action.op)) change = this.applyValueAction(pack, action, runtime, draft, options)
        else if (["add_status", "remove_status"].includes(action.op)) change = await this.applyStatusAction(pack, action, runtime, draft, depth)
        else if (["add_item", "remove_item", "equip", "unequip"].includes(action.op)) change = this.applyItemAction(pack, action, runtime, draft)
        else change = this.applyAbilityAction(pack, action, runtime, draft)
        runtime.auditActions.push({
          op: action.op,
          scope: action.scope || "actor",
          target: { kind: draft.actor.kind, id: draft.actor.id, name: draft.actor.name },
          field: action.field || action.status || action.item || action.ability,
          ...record(this.sanitizeAudit(change))
        })
        this.refreshRuleContext(pack, runtime, draft.group ? null : draft, options.status)
      }
    }
  }

  findField(pack:RulePack, raw:string) {
    const text = normalizeText(raw)
    return Object.entries(pack.character?.fields || {}).find(([id, definition]) => id === text || definition.label === text) || null
  }

  commitLifecycleRuntime(pack:RulePack, runtime:Runtime) {
    for (const draft of runtime.entityDrafts.values()) {
      draft.stored.values = this.buildStoredValues(pack, draft.attr)
      draft.commit(draft.stored)
    }
    for (const [id, definition] of Object.entries(pack.group?.fields || {})) if (definition.persistent === false) delete runtime.groupStored.values[id]
    runtime.ruleState.group = runtime.groupStored
  }

  async runRuleEvent(pack:RulePack, eventName:string, runtime:Runtime) {
    await this.applyActionList(pack, pack.events?.[eventName] || [], runtime)
  }

  async tickActorStatuses(pack:RulePack, tick:string, runtime:Runtime) {
    const statuses = runtime.actorDraft.stored.statuses ||= {}
    for (const [statusId, currentValue] of Object.entries({ ...statuses })) {
      const definition = pack.statuses?.[statusId]
      if (!definition || (definition.tick || "manual") !== tick) continue
      let current = { ...currentValue }
      if (definition.on_tick?.length) await this.applyActionList(pack, definition.on_tick, runtime, 0, { status: { id: statusId, ...current } })
      if (!statuses[statusId]) continue
      current = { ...statuses[statusId] }
      if (current.duration !== null && current.duration !== undefined) current.duration = Math.max(0, Number(current.duration) - 1)
      if (current.duration === 0) {
        if (definition.on_expire?.length) await this.applyActionList(pack, definition.on_expire, runtime, 0, { status: { id: statusId, ...current } })
        delete statuses[statusId]
        runtime.auditActions.push({ op: "expire_status", scope: "actor", target: this.sanitizeAudit(runtime.actorDraft.actor), field: statusId, before: currentValue, after: null })
      } else statuses[statusId] = current
    }
    this.refreshRuleContext(pack, runtime)
  }

  tickActorAbilities(pack:RulePack, runtime:Runtime) {
    const abilities = runtime.actorDraft.stored.abilities ||= {}
    for (const [abilityId, currentValue] of Object.entries(abilities)) {
      const before = Math.max(0, Number(currentValue.cooldown) || 0)
      if (before < 1) continue
      currentValue.cooldown = before - 1
      runtime.auditActions.push({
        op: "ability_cooldown",
        scope: "actor",
        target: this.sanitizeAudit(runtime.actorDraft.actor),
        field: abilityId,
        before,
        after: currentValue.cooldown
      })
    }
    runtime.actorDraft.abilities = this.buildAbilityContext(pack, runtime.actorDraft.stored)
    this.refreshRuleContext(pack, runtime)
  }

  async finishBuiltinMutation(request:Context, pack:RulePack, state:State, ruleState:RuleGroupState, runtime:Runtime, command:string, text:string, options:{logState?:State} = {}) {
    return await this.finishBuiltinBatch(request, pack, state, ruleState, [runtime], command, text, options)
  }

  formatCampaign(campaign:RuleCampaign|undefined) {
    if (!campaign) return "当前没有选中的战役。"
    const chapter = [...(campaign.chapters || [])].reverse().find(item => !item.endedAt)
    return [
      `战役：${campaign.name}（${campaign.id}）`,
      `状态：${campaign.status || "active"}；当前章节：${chapter?.title || "无"}`,
      `登记角色：${Object.keys(campaign.members || {}).length}；场次：${(campaign.sessions || []).length}；记录：${(campaign.records || []).length}`
    ].join("\n")
  }

  formatSessionStatus(ruleState:RuleGroupState) {
    const session = ruleState.session
    const current = session.current ? `${session.current.name}（${session.current.kind}:${session.current.id}）` : "无"
    return [
      `团务：${session.active ? "进行中" : "未开始"}`,
      `战役：${session.campaignId || ruleState.activeCampaignId || "未选择"}；暂停：${session.paused ? "是" : "否"}`,
      `标题：${session.title || "未命名"}`,
      `轮次：${session.round || 0}；回合：${session.turn || 0}；阶段：${session.phase || "idle"}`,
      `当前行动者：${current}`,
      `先攻项：${session.initiative.length}；历史场次：${ruleState.sessions?.length || 0}；快照：${ruleState.snapshots?.length || 0}`
    ].join("\n")
  }

  initiativeActor(entry:RuleSession["initiative"][number]) {
    return { kind: entry.kind, id: String(entry.id), name: entry.name || String(entry.id), role: entry.role || (entry.kind === "npc" ? "npc" : "member"), self: false }
  }

  formatInitiative(ruleState:RuleGroupState) {
    const session = ruleState.session
    if (!session.initiative.length) return "当前先攻列表为空。"
    return [
      `第 ${session.round || 0} 轮 / 回合 ${session.turn || 0}`,
      ...session.initiative.map((item, index) => `${session.current?.kind === item.kind && String(session.current?.id) === String(item.id) ? "→" : "  "}${index + 1}. ${item.name} ${item.value}`)
    ].join("\n")
  }

  getOrCreateLifecycleRuntime(runtimes:Runtime[], state:State, request:Context, pack:RulePack, ruleState:RuleGroupState, actor:RuleActor, sharedGroupStored:RuleStored) {
    const key = actorStorageKey(actor)
    const existing = runtimes.find(runtime => runtime.actorDraft.key === key)
    if (existing) return existing
    const runtime = this.createLifecycleRuntime(state, request, pack, ruleState, actor, sharedGroupStored)
    runtimes.push(runtime)
    return runtime
  }

  async tickInitiativeStatuses(state:State, request:Context, pack:RulePack, ruleState:RuleGroupState, tick:string, sharedGroupStored:RuleStored, runtimes:Runtime[]) {
    const seen = new Set()
    for (const entry of ruleState.session.initiative) {
      const actor = this.initiativeActor(entry)
      const key = actorStorageKey(actor)
      if (seen.has(key)) continue
      seen.add(key)
      const runtime = this.getOrCreateLifecycleRuntime(runtimes, state, request, pack, ruleState, actor, sharedGroupStored)
      await this.tickActorStatuses(pack, tick, runtime)
    }
  }

  formatActorStatuses(pack:RulePack, draft:RuleDraft) {
    const rows = Object.entries(draft.stored.statuses || {}).map(([id, value]) => {
      const definition = pack.statuses?.[id]
      return `${definition?.label || id}(${id})：层数 ${value.stacks || 1}，持续 ${value.duration ?? "永久"}`
    })
    return `${draft.actor.name} 的状态：\n${rows.join("\n") || "无"}`
  }

  formatActorInventory(pack:RulePack, draft:RuleDraft) {
    const rows = Object.entries(draft.stored.inventory || {}).filter(([, value]) => Number(value.quantity) > 0).map(([id, value]) => {
      const definition = pack.items?.[id]
      return `${definition?.label || id}(${id}) x${value.quantity}${value.equipped ? ` [已装备${definition?.slot ? `:${definition?.slot}` : ""}]` : ""}`
    })
    return `${draft.actor.name} 的物品：\n${rows.join("\n") || "无"}`
  }

  formatActorAbilities(pack:RulePack, draft:RuleDraft) {
    const rows = Object.entries(draft.stored.abilities || {}).filter(([, value]) => value.learned).map(([id, value]) => {
      const definition = pack.abilities?.[id]
      return `${definition?.label || id}(${id})：等级 ${value.rank || 1}，冷却 ${value.cooldown || 0}，使用 ${value.uses || 0} 次${definition?.kind === "spell" ? " [法术]" : " [技能]"}`
    })
    return `${draft.actor.name} 的技能/法术：\n${rows.join("\n") || "无"}`
  }
}
