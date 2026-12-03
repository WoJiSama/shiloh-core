import { createHash } from 'node:crypto'
import type { AgentBindingSnapshot, ConversationAddress } from '../../../contracts/agentBinding.js'
import type { CommitmentRedisLike } from '../../../contracts/commitments.js'
import type { DeliveryReceipt } from '../../../contracts/delivery.js'
import { adminRecord } from '../../../contracts/groupAdmin.js'
import type { CorpusEntry } from '../../../contracts/groupAdmin.js'
import type { PlatformMembershipEvent } from '../../../contracts/platformConnection.js'
import type { IncomingMessage, MessageBundleItem, OutgoingPart } from '../../../contracts/platformMessage.js'
import { agentBindingToken, conversationAddressKey } from '../../runtime/domain/agentBindings.js'
import { defaultAgentGroupRules, effectiveAgentGroupPolicy, readAgentGroupPolicyValues } from '../domain/agentGroupPolicy.js'
import type { AgentGroupPolicy, AgentGroupRules } from '../domain/agentGroupPolicy.js'
import { normalizeGroupModerationConfig } from '../domain/groupModerationRules.js'
import { generateMathQuestion } from '../domain/groupGuardQuestion.js'
import { buildCompoundRulesText, buildFeatureHelp, buildGroupAdminPageData, buildGroupAdminPageText, buildWhitelistText, parseGroupAdminCommand } from './groupAdminPresentation.js'

type PolicyOverride = Partial<AgentGroupPolicy>
type Document = Record<string, unknown>
type Guard = { signal: AbortSignal; isCurrent(): boolean; ensureCurrent(): Promise<void> }
type EditContext = { isCurrent(): boolean; ensureCurrent(): void | Promise<void> }
type Pending = { id: string; question: string; answer: string; joined: number; deadline: number; wrong: number; lastAttempt?: string }
const commandAge = 90_000
const flag = (value: unknown) => value === true ? '开' : '关'
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const key = (binding: AgentBindingSnapshot, name: string) =>
  'agent:group-control:v1:' + name + ':' + sha(JSON.stringify([binding.connectionId, conversationAddressKey(binding.target)]))
const eventKey = (binding: AgentBindingSnapshot, name: string) =>
  'agent:group-control:v1:' + name + ':' + sha(agentBindingToken(binding))

const compare = [
  'local current = redis.call("GET", KEYS[1])',
  'if (current or "") ~= ARGV[1] then return 0 end',
  'if ARGV[2] == "" then redis.call("DEL", KEYS[1])',
  'elseif ARGV[3] then redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])',
  'else redis.call("SET", KEYS[1], ARGV[2]) end',
  'return 1',
].join('\n')

const groupHead = /^[#＃.。]\s*群管(?=\s|页面|面板|帮助|help|$)/u
const corpusHead = /^[#＃.。]\s*(广告入库|广告出库|广告样本)(?:\s*([\s\S]+))?$/u
const qqId = /^[1-9]\d{4,11}$/u
const sameSource = (left: IncomingMessage, right?: IncomingMessage) => !!right && left.messageId === right.messageId &&
  left.sender.id === right.sender.id && left.occurredAt === right.occurredAt && left.text === right.text &&
  left.quote?.messageId === right.quote?.messageId && JSON.stringify(left.mentions) === JSON.stringify(right.mentions)
const overlong = new Map([
  ['groupModeration.overlongMessage.enabled', 'foldLongMessages'],
  ['groupModeration.overlongMessage.maxLength', 'maxLength'],
  ['groupModeration.overlongMessage.maxLines', 'maxLines'],
  ['groupModeration.overlongMessage.forwardEnabled', 'forwardFolded'],
])

function nested(target: Document, name: string, value: unknown) {
  const parts = name.split('.')
  const last = parts.pop()!
  let cursor = target
  for (const part of parts) {
    if (!Object.hasOwn(cursor, part)) cursor[part] = {}
    cursor = cursor[part] as Document
  }
  cursor[last] = value
}

export function groupControlSettings(policy: AgentGroupPolicy, groupId: string) {
  const settings: Document = {}
  for (const [name, value] of Object.entries({ ...defaultAgentGroupRules, ...policy.rules })) nested(settings, name, value)
  for (const [name, field] of overlong) nested(settings, name, policy[field as keyof AgentGroupPolicy])
  const moderation = adminRecord(settings.groupModeration)
  moderation.enabled = moderation.enabled === true
  moderation.enabledGroups = moderation.enabled ? [groupId] : []
  moderation.groupAdmins = [{ groupId, admins: moderation.admins }]
  moderation.adScan = { enabled: policy.enabled && adminRecord(moderation.adScan).enabled === true }
  for (const name of ['groupGuard', 'groupNotice']) {
    const module = adminRecord(settings[name])
    module.enabledGroups = module.enabled ? [groupId] : []
  }
  return settings
}

function settingChanges(module: string, changes: readonly { path: string; value: unknown }[]) {
  const next: Document = {}, rules: Document = {}
  for (const { path, value } of changes) {
    const name = module + '.' + path, field = overlong.get(name)
    if (field) next[field] = value
    else rules[name] = value
  }
  if (Object.keys(rules).length) next.rules = rules
  return readAgentGroupPolicyValues(next)
}

function textParts(template: string, binding: AgentBindingSnapshot, member: string, values: Record<string, string> = {}): OutgoingPart[] {
  const params: Record<string, string> = { userId: member, groupId: binding.target.id, groupName: binding.target.id,
    botId: binding.target.account.id, nickname: '', card: '', displayName: member, ...values }
  const user = { ...binding.target.account, id: member }
  return template.split(/(\{at\})/u).flatMap<OutgoingPart>(part => {
    if (part === '{at}') return [{ kind: 'mention', user }]
    const text = part.replace(/\{(\w+)\}/gu, (_, name: string) => Object.hasOwn(params, name) ? params[name]! : '')
    return text ? [{ kind: 'text', text }] : []
  })
}

function normalizedCorpus(raw: string | null): CorpusEntry[] {
  if (!raw) return []
  const values: unknown = JSON.parse(raw)
  if (!Array.isArray(values) || values.length > 1000 || values.some(value => !value || typeof value.id !== 'string' ||
      typeof value.text !== 'string' || value.text.length > 4000 || typeof value.addedAt !== 'string')) throw new Error('广告样本库不可读取')
  return values as CorpusEntry[]
}

export function createAgentGroupControl(ports: {
  store: CommitmentRedisLike
  now?: () => number
  base(binding: AgentBindingSnapshot): AgentGroupPolicy
  seedSamples?(binding: AgentBindingSnapshot): readonly CorpusEntry[]
  current(binding: AgentBindingSnapshot): boolean
  policyCurrent(binding: AgentBindingSnapshot): boolean
  manager(binding: AgentBindingSnapshot, actor: string, policy: AgentGroupPolicy, guard: Guard): Promise<boolean>
  readyMember(binding: AgentBindingSnapshot, member: string, guard: Guard): Promise<boolean>
  noticeValues?(binding: AgentBindingSnapshot, member: string, guard: Guard, joined: boolean): Promise<Record<string, string>>
  source(target: ConversationAddress, id: string, guard: Guard): Promise<IncomingMessage | undefined>
  send(binding: AgentBindingSnapshot, parts: readonly OutgoingPart[], guard: Guard, replyTo?: string): Promise<DeliveryReceipt>
  render?(text: string, guard: Guard): Promise<MessageBundleItem>
  bundle?(binding: AgentBindingSnapshot, items: readonly MessageBundleItem[], guard: Guard): Promise<DeliveryReceipt>
  allowsText(text: string): boolean
  report(error: unknown): void
}) {
  const lifecycle = new AbortController(), now = ports.now ?? Date.now
  const tasks = new Map<string, { depth: number; work: Promise<void> }>()

  function guardFor(binding: AgentBindingSnapshot, milliseconds = 20_000): Guard {
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(milliseconds)])
    const isCurrent = () => !signal.aborted && ports.current(binding)
    return { signal, isCurrent, async ensureCurrent() { if (!isCurrent()) throw new Error('群管理会话已变更') } }
  }

  function enqueue(binding: AgentBindingSnapshot, run: (guard: Guard) => Promise<void>) {
    const scope = eventKey(binding, 'queue'), selected = tasks.get(scope)
    if (lifecycle.signal.aborted || (selected?.depth ?? 0) >= 48 || !selected && tasks.size >= 256) {
      return Promise.reject(new Error('群管理收件队列已满'))
    }
    const work = (selected?.work ?? Promise.resolve()).catch(() => {}).then(async () => {
      const guard = guardFor(binding)
      await guard.ensureCurrent()
      await run(guard)
    })
    const next = { depth: (selected?.depth ?? 0) + 1, work }
    tasks.set(scope, next)
    void work.finally(() => {
      const live = tasks.get(scope)
      if (live === next) tasks.delete(scope)
      else if (live) live.depth--
    }).catch(() => {})
    return work
  }

  async function read(binding: AgentBindingSnapshot) {
    const raw = await ports.store.get(key(binding, 'policy'))
    const overrides = raw === null ? {} : readAgentGroupPolicyValues(JSON.parse(raw))
    const base = ports.base(binding)
    const values = effectiveAgentGroupPolicy(base, overrides)
    const revision = sha(JSON.stringify([agentBindingToken(binding), base, raw]))
    return { raw, overrides, values, revision }
  }

  async function update(binding: AgentBindingSnapshot, revision: string, input: unknown, reset: boolean, guard: EditContext) {
    const previous = await read(binding)
    if (previous.revision !== revision) return undefined
    const patch = readAgentGroupPolicyValues(input)
    if (Object.values(patch.rules ?? {}).some(value => !ports.allowsText(JSON.stringify(value)))) throw new Error('群管理规则含受限内容')
    const all = { ...previous.overrides, ...patch }
    if (patch.rules) all.rules = { ...previous.overrides.rules, ...patch.rules }
    await guard.ensureCurrent()
    if (!guard.isCurrent() || !ports.policyCurrent(binding)) return undefined
    const applied = await ports.store.eval(compare, { keys: [key(binding, 'policy')], arguments: [previous.raw ?? '', reset ? '' : JSON.stringify(all)] })
    if (applied !== 1) return undefined
    return read(binding)
  }

  async function corpus(binding: AgentBindingSnapshot): Promise<CorpusEntry[]> {
    const raw = await ports.store.get(key(binding, 'samples'))
    return (raw === null ? [...ports.seedSamples?.(binding) ?? []] : normalizedCorpus(raw)).filter(row => ports.allowsText(row.text))
  }

  async function changeCorpus(binding: AgentBindingSnapshot, guard: EditContext, change: (rows: CorpusEntry[]) => CorpusEntry[]) {
    const id = key(binding, 'samples')
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = await ports.store.get(id)
      const current = raw === null ? [...ports.seedSamples?.(binding) ?? []] : normalizedCorpus(raw)
      const next = change(current.filter(row => ports.allowsText(row.text))).slice(-1000)
      await guard.ensureCurrent()
      if (!guard.isCurrent() || !ports.policyCurrent(binding)) throw new Error('广告样本权限已改变')
      if (await ports.store.eval(compare, { keys: [id], arguments: [raw ?? '', JSON.stringify(next)] }) === 1) return next
    }
    throw new Error('广告样本已变更')
  }

  async function addSample(binding: AgentBindingSnapshot, message: IncomingMessage, actor: string, guard: EditContext) {
    const text = message.text.trim().slice(0, 4000), digest = sha(text.replace(/\s+/gu, '').toLowerCase()).slice(0, 16)
    if (text.length < 6 || !ports.allowsText(text)) return undefined
    await changeCorpus(binding, guard, rows => rows.some(row => row.id === digest) ? rows : [...rows, {
      id: digest, text, groupId: binding.target.id, userId: message.sender.id, addedBy: actor,
      source: actor === 'auto' ? 'auto' : 'manual', addedAt: new Date(now()).toISOString(),
    }])
    return digest
  }

  async function handleCorpus(message: IncomingMessage, binding: AgentBindingSnapshot, guard: Guard,
    match: RegExpExecArray, authorized: () => Promise<void>, reply: (text: string) => Promise<void>) {
    const action = match[1], argument = (match[2] ?? '').trim()
    await authorized()
    if (action === '广告样本') {
      const remove = /^(?:删除|移除)\s+#?([a-f\d]{16})$/iu.exec(argument)
      if (remove) {
        let removed = false
        await changeCorpus(binding, { ...guard, ensureCurrent: authorized }, rows => {
          removed = rows.some(row => row.id === remove[1])
          return rows.filter(row => row.id !== remove[1])
        })
        return reply(removed ? '已删除广告样本。' : '未找到广告样本。')
      }
      if (argument && !['列表', '统计'].includes(argument)) return reply('用法：.广告样本 列表｜统计｜删除 <编号>')
      const rows = await corpus(binding)
      const details = argument === '统计' ? '自动收集 ' + rows.filter(row => row.source === 'auto').length + ' 条。'
        : rows.slice(-12).reverse().map(row => row.id + ' ' + row.text.replace(/\s+/gu, ' ').slice(0, 80)).join('\n')
      return reply('广告样本共 ' + rows.length + ' 条。\n' + details)
    }
    const quoted = message.quote?.messageId && await ports.source(binding.target, message.quote.messageId, guard)
    if (!quoted || !quoted.text.trim()) return reply('请引用本群中可核验的广告消息。')
    const ensureCurrent = async () => {
      await authorized()
      if (!sameSource(quoted, await ports.source(binding.target, quoted.messageId!, guard))) throw new Error('引用广告来源已改变')
    }
    if (action === '广告入库') {
      const id = await addSample(binding, quoted, message.sender.id, { ...guard, ensureCurrent })
      return reply(id ? '广告样本已入库，编号 ' + id + '。' : '这条消息无法作为广告样本。')
    }
    const text = quoted.text.trim().slice(0, 4000).replace(/\s+/gu, '').toLowerCase()
    const id = sha(text).slice(0, 16)
    let removed = false
    await changeCorpus(binding, { ...guard, ensureCurrent }, rows => {
      const exact = rows.find(row => row.id === id)
      const matched = exact ?? rows.find(row => {
        const stored = row.text.replace(/\s+/gu, '').toLowerCase()
        return Math.min(text.length, stored.length) >= 16 && (text.includes(stored) || stored.includes(text))
      })
      removed = !!matched
      return matched ? rows.filter(row => row.id !== matched.id) : rows
    })
    return reply(removed ? '已删除与引用匹配的广告样本。' : '没有与引用匹配的广告样本。')
  }

  async function command(message: IncomingMessage, binding: AgentBindingSnapshot, guard: Guard) {
    const input = message.text.trim(), sourceId = message.messageId
    if (!sourceId || Math.abs(now() - message.occurredAt) > commandAge || input.length > 4000 ||
        !message.parts.every(part => part.kind === 'text' || part.kind === 'mention' && part.user !== 'everyone')) return
    const fresh = await ports.source(binding.target, sourceId, guard)
    if (!sameSource(message, fresh) || !fresh) return
    const sourceGuard: Guard = { ...guard, async ensureCurrent() {
      await guard.ensureCurrent()
      const live = await ports.source(binding.target, sourceId, guard)
      if (!sameSource(fresh, live)) throw new Error('群管命令来源已改变')
    } }
    if (await ports.store.set(eventKey(binding, 'command') + ':' + sha(sourceId), '1', { NX: true, EX: 86400 }) !== 'OK') return
    const reply = async (text: string) => { await ports.send(binding, [{ kind: 'text', text }], sourceGuard, sourceId) }
    const snapshot = await read(binding), settings = groupControlSettings(snapshot.values, binding.target.id)
    const authorized = async () => {
      await sourceGuard.ensureCurrent()
      if (!await ports.manager(binding, fresh.sender.id, (await read(binding)).values, sourceGuard)) throw new Error('需要本群管理权限')
      await guard.ensureCurrent()
    }
    const confirmManager = async () => {
      if (await ports.manager(binding, message.sender.id, snapshot.values, sourceGuard)) return true
      await reply('只有群主、群管理或已配置的管理者可以修改本群规则。')
      return false
    }

    const samples = corpusHead.exec(input)
    if (samples) {
      if (await confirmManager()) await handleCorpus(fresh, binding, sourceGuard, samples, authorized,
        async text => { await ports.send(binding, [{ kind: 'text', text }], { ...sourceGuard, ensureCurrent: authorized }, sourceId) })
      return
    }
    const target = message.mentions.length === 1 && fresh.mentions.some(user => user.id === message.mentions[0]!.id) ? message.mentions[0]!.id : undefined
    const amended = target && /群管\s+白名单\s+(?:添加|增加|移除|删除|删)\s*$/u.test(input) ? input + ' ' + target
      : input.replace(/(\s白名单)\s+(?:查看列表|列表)$/u, '$1')
    const reset = /^[#＃.。]\s*群管\s+(?:恢复默认|重置)$/u.test(amended)
    const parsed = reset ? undefined : parseGroupAdminCommand(amended)
    if (!reset && !parsed) return reply('发送 .群管 查看本群面板。')
    if (parsed?.ok === false) return reply(parsed.message)
    if (parsed?.type === 'view') {
      const text = buildGroupAdminPageText(buildGroupAdminPageData(settings, binding.target.id)) +
        '\n群内设置实时保存，可用 .群管 恢复默认。'
      if (/页面|面板/u.test(input) && ports.render && ports.bundle && ports.allowsText(text)) {
        let item: MessageBundleItem | undefined
        try { item = await ports.render(text, sourceGuard) } catch (error) { ports.report(error) }
        if (item && (await ports.bundle(binding, [item], sourceGuard)).state !== 'failed') return
      }
      return reply(text)
    }
    if (parsed?.type === 'feature' && parsed.action === 'help') return reply(buildFeatureHelp(parsed.feature, settings, binding.target.id))
    const effective = normalizeGroupModerationConfig(settings.groupModeration)
    if (parsed?.type === 'whitelist' && parsed.action === 'list') return reply(buildWhitelistText(effective.whitelist))
    if (parsed?.type === 'compound' && parsed.action === 'list') return reply(buildCompoundRulesText(effective.compoundRules))
    if (!await confirmManager()) return
    let patch: PolicyOverride = {}, summary = '已清空本群实时规则，采用控制台保存的默认值。'
    if (parsed?.type === 'whitelist') {
      const members = effective.whitelist.filter(id => id !== parsed.userId)
      if (parsed.action === 'add') members.push(parsed.userId)
      patch = { rules: { 'groupModeration.whitelist': members } }
      summary = '已更新本群群管白名单，共 ' + members.length + ' 人。'
    } else if (parsed?.type === 'compound') {
      const rules = effective.compoundRules
      if (!rules[parsed.index]) return reply('没有这条复合规则。可在控制台添加或发送 .群管 复合规则 查看。')
      const field = parsed.action === 'toggle' ? 'enabled' : parsed.field
      const value = parsed.action === 'toggle' ? parsed.enable : field === 'muteSeconds' ? Math.min(120, Number(parsed.value)) : parsed.value
      patch = { rules: { 'groupModeration.compoundRules': rules.map((rule, index) => index === parsed.index ? { ...rule, [field]: value } : rule) } }
      summary = '已更新复合规则 ' + (parsed.index + 1) + '。'
    } else if (parsed?.type === 'toggle') {
      patch = settingChanges(parsed.feature.module, [{ path: parsed.feature.path, value: parsed.enable }])
      summary = '已设置' + parsed.feature.label + '：' + flag(parsed.enable) + '。'
    } else if (parsed?.type === 'set') {
      const value = parsed.rule.path.endsWith('muteSeconds') && typeof parsed.value === 'number' ? Math.min(120, parsed.value) : parsed.value
      patch = settingChanges(parsed.rule.module, [{ path: parsed.rule.path, value }])
      summary = '已设置' + parsed.rule.label + '：' + String(value) + '。'
    } else if (parsed?.type === 'feature') {
      const changes = parsed.action === 'toggle' ? [{ path: parsed.feature.togglePath!, value: parsed.enable }] : parsed.changes
      const safe = changes.map(change => change.path.endsWith('muteSeconds') && typeof change.value === 'number' ? { ...change, value: Math.min(120, change.value) } : change)
      patch = settingChanges(parsed.feature.module, safe)
      summary = '已更新' + parsed.feature.label + '。发送 .群管 查看。'
    }
    const next = await update(binding, snapshot.revision, patch, reset, { ...guard, ensureCurrent: authorized })
    await reply(next ? summary : '规则刚刚变更，请重新读取后再保存。')
  }

  function pendingId(binding: AgentBindingSnapshot, id: string) { return eventKey(binding, 'guard') + ':' + id }
  const pendingTtl = (deadline: number, at: number) => String(Math.max(1000, deadline - at + 5 * 60_000))
  function entry(raw: string | null): Pending | undefined {
    if (!raw) return undefined
    const value = JSON.parse(raw) as Pending
    return qqId.test(value.id) && Number.isSafeInteger(value.deadline) && Number.isSafeInteger(value.joined) &&
      Number.isSafeInteger(value.wrong) && typeof value.question === 'string' && /^\d{1,3}$/u.test(value.answer) ? value : undefined
  }

  async function verification(message: IncomingMessage, binding: AgentBindingSnapshot, guard: Guard, answer: string) {
    const id = pendingId(binding, message.sender.id)
    const raw = await ports.store.get(id), pending = entry(raw)
    if (!pending || message.occurredAt < pending.joined || now() >= pending.deadline) return false
    const snapshot = await read(binding)
    const rules = { ...defaultAgentGroupRules, ...snapshot.values.rules }
    const sourceId = message.messageId
    if (!rules['groupGuard.enabled'] || !sourceId || Math.abs(now() - message.occurredAt) > commandAge ||
        !sameSource(message, await ports.source(binding.target, sourceId, guard)) ||
        !await ports.readyMember(binding, message.sender.id, guard)) return false
    if (pending.lastAttempt === sourceId) return true
    const passed = answer === pending.answer
    const next = { ...pending, wrong: pending.wrong + 1, lastAttempt: sourceId }
    const failed = next.wrong >= rules['groupGuard.maxWrongTimes']
    const keyName = passed ? 'passMessage' : failed ? 'failMessage' : 'retryMessage'
    await guard.ensureCurrent()
    if ((await read(binding)).revision !== snapshot.revision ||
        !sameSource(message, await ports.source(binding.target, sourceId, guard))) return true
    const attempts = eventKey(binding, 'answer') + ':' + sha(sourceId)
    if (await ports.store.set(attempts, '1', { NX: true, EX: 7200 }) !== 'OK') return true
    if (!guard.isCurrent() || await ports.store.eval(compare, {
      keys: [id], arguments: [raw!, passed || failed ? '' : JSON.stringify(next), pendingTtl(pending.deadline, now())],
    }) !== 1) return true
    await ports.send(binding, textParts(rules['groupGuard.' + keyName as keyof AgentGroupRules] as string, binding, pending.id, { question: pending.question }), guard, message.messageId)
    return true
  }

  async function membership(event: PlatformMembershipEvent, binding: AgentBindingSnapshot, guard: Guard) {
    if (!qqId.test(event.member.id) || Math.abs(now() - event.occurredAt) > 5 * 60_000) return
    const snapshot = await read(binding)
    const rules = { ...defaultAgentGroupRules, ...snapshot.values.rules }
    const { member: { id }, action } = event
    if (action === 'join' && !rules['groupGuard.enabled'] && !rules['groupNotice.enabled']) return
    const policyGuard: Guard = { ...guard, async ensureCurrent() {
      await guard.ensureCurrent()
      if ((await read(binding)).revision !== snapshot.revision) throw new Error('入群规则已改变')
      if (action === 'join' && !await ports.readyMember(binding, id, guard)) throw new Error('群成员已离开')
      await guard.ensureCurrent()
    } }
    const templateValues = () => ports.noticeValues?.(binding, id, policyGuard, action === 'join')
    const suffix = sha(JSON.stringify([action, id, event.occurredAt]))
    if (await ports.store.set(eventKey(binding, 'notice') + ':' + suffix, '1', { NX: true, EX: 86400 }) !== 'OK') return
    const pendingKey = pendingId(binding, id)
    if (action === 'leave') {
      const raw = await ports.store.get(pendingKey), current = entry(raw)
      if (current && current.joined <= event.occurredAt) {
        await guard.ensureCurrent()
        await ports.store.eval(compare, { keys: [pendingKey], arguments: [raw!, ''] })
      }
      if ((!current || current.joined <= event.occurredAt) && rules['groupNotice.enabled'] && rules['groupNotice.leaveEnabled'])
        await ports.send(binding, textParts(rules['groupNotice.leaveMessage'], binding, id, await templateValues()), policyGuard)
      return
    }
    const verify = rules['groupGuard.enabled'] && (rules['groupGuard.verifyInviteJoin'] || !event.invited)
    if (!await ports.readyMember(binding, id, guard)) return
    if (verify) {
      const timeout = rules['groupGuard.timeoutSeconds'], math = generateMathQuestion({ questionMaxNumber: rules['groupGuard.questionMaxNumber'], questionOperators: rules['groupGuard.questionOperators'] })
      const pending = { id, ...math, joined: event.occurredAt, deadline: now() + timeout * 1000, wrong: 0 }
      const raw = await ports.store.get(pendingKey), existing = entry(raw)
      await policyGuard.ensureCurrent()
      if (existing && existing.joined >= event.occurredAt || await ports.store.eval(compare, {
        keys: [pendingKey], arguments: [raw ?? '', JSON.stringify(pending), pendingTtl(pending.deadline, now())],
      }) !== 1) return
      const receipt = await ports.send(binding, textParts(rules['groupGuard.promptTemplate'], binding, id, {
        ...await templateValues(), timeout: String(timeout), question: math.question,
      }), policyGuard)
      if (receipt.state === 'failed') {
        await ports.store.eval(compare, { keys: [pendingKey], arguments: [JSON.stringify(pending), ''] })
      } else if (receipt.state === 'unknown') return
    }
    if (rules['groupNotice.enabled'] && rules['groupNotice.welcomeEnabled'] && (!verify || !rules['groupNotice.suppressWelcomeWhenGroupGuardEnabled']))
      await ports.send(binding, textParts(rules['groupNotice.welcomeMessage'], binding, id, await templateValues()), policyGuard)
  }

  async function tick(bindings: readonly AgentBindingSnapshot[]) {
    if (!ports.store.scanIterator) return
    const activeByPrefix = new Map<string, AgentBindingSnapshot>()
    for (const binding of bindings.filter(row => row.target.kind === 'group' && ports.current(row))) {
      const rules = { ...defaultAgentGroupRules, ...(await read(binding)).values.rules }
      if (rules['groupGuard.enabled'] !== true) continue
      activeByPrefix.set(eventKey(binding, 'guard') + ':', binding)
    }
    if (!activeByPrefix.size) return
    const iterator = await ports.store.scanIterator({ MATCH: 'agent:group-control:v1:guard:*', COUNT: 500 })
    for await (const batch of iterator) {
      for (const id of typeof batch === 'string' ? [batch] : batch) {
        const lastColon = id.lastIndexOf(':')
        if (lastColon <= 0) continue
        const prefix = id.slice(0, lastColon + 1)
        const binding = activeByPrefix.get(prefix)
        if (!binding || !qqId.test(id.slice(prefix.length)) || !ports.current(binding)) continue
        const raw = await ports.store.get(id), pending = entry(raw)
        if (!pending || now() < pending.deadline) continue
        await enqueue(binding, async guard => {
          const rules = { ...defaultAgentGroupRules, ...(await read(binding)).values.rules }
          const allowed = rules['groupGuard.enabled'] && now() - pending.deadline < 5 * 60_000 &&
            await ports.readyMember(binding, pending.id, guard)
          await guard.ensureCurrent()
          if (await ports.store.eval(compare, { keys: [id], arguments: [raw!, ''] }) === 1 && allowed)
            await ports.send(binding, textParts(rules['groupGuard.timeoutMessage'], binding, pending.id), guard)
        })
      }
    }
  }

  return {
    read, update, corpus, addSample, tick,
    async removeSample(binding: AgentBindingSnapshot, sample: string, guard: EditContext) {
      let removed = false
      await changeCorpus(binding, guard, rows => {
        removed = rows.some(row => row.id === sample)
        return rows.filter(row => row.id !== sample)
      })
      return removed
    },
    isCommand(message: IncomingMessage) { const input = message.text.trim(); return groupHead.test(input) || corpusHead.test(input) },
    handleCommand(message: IncomingMessage, binding: AgentBindingSnapshot) { return enqueue(binding, guard => command(message, binding, guard)) },
    handleMembership(event: PlatformMembershipEvent, binding: AgentBindingSnapshot) { return enqueue(binding, guard => membership(event, binding, guard)) },
    async tryVerification(message: IncomingMessage, binding: AgentBindingSnapshot) {
      const answer = /^(?:验证\s+)?(\d{1,3})$/u.exec(message.text.trim())?.[1]
      if (!answer || message.text.length > 20 || !message.parts.every(part => part.kind === 'text') || !qqId.test(message.sender.id) ||
          (await read(binding)).values.rules?.['groupGuard.enabled'] !== true) return false
      let consumed = false
      await enqueue(binding, async guard => { consumed = await verification(message, binding, guard, answer) })
      return consumed
    },
    async stop() { lifecycle.abort(); await Promise.allSettled([...tasks.values()].map(item => item.work)) },
  }
}
