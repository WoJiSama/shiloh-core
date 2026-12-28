import type { CompoundRuleConfig, CorpusEntry } from '../../../../../packages/core/contracts/groupAdmin.js'
import { DEFAULT_GROUP_MODERATION_CONFIG } from './groupModerationRules.js'

export const defaultAgentGroupPolicy = Object.freeze({
  enabled: true,
  foldLongMessages: false,
  maxLength: 1500,
  maxLines: 0,
  forwardFolded: true,
})
export const defaultAgentGroupRules = {
  'groupModeration.enabled': true,
  'groupModeration.adScan.enabled': true,
  'groupModeration.floodEnabled': true,
  'groupModeration.floodMaxLevel': 5,
  'groupModeration.floodWindowSeconds': 10,
  'groupModeration.floodMaxMessages': 8,
  'groupModeration.floodConfidence': 0.9,
  'groupModeration.inspectLowLevelOnly': false,
  'groupModeration.minActiveLevel': 5,
  'groupModeration.actions.recallEnabled': false,
  'groupModeration.actions.muteEnabled': false,
  'groupModeration.actions.muteSeconds': 120,
  'groupModeration.thresholds.report': 0.7,
  'groupModeration.thresholds.recall': 0.85,
  'groupModeration.thresholds.mute': 0.9,
  'groupModeration.whitelist': [] as string[],
  'groupModeration.ignoredBotIds': [] as string[],
  'groupModeration.admins': [] as string[],
  'groupModeration.globalAdmins': [] as string[],
  'groupModeration.modelReviewEnabled': false,
  'groupModeration.modelThreshold': 0.55,
  'groupModeration.adTemplateSimilarityThreshold': 0.58,
  'groupModeration.adTemplateWeight': 0.55,
  'groupModeration.adTemplates': DEFAULT_GROUP_MODERATION_CONFIG.adTemplates,
  'groupModeration.adCorpusAutoCollect': true,
  'groupModeration.publicReportEnabled': true,
  'groupModeration.mentionConfiguredAdminsInGroup': false,
  'groupModeration.forwardEvidenceToAdmins': false,
  'groupModeration.evidenceMaxChars': 1200,
  'groupModeration.reportTemplate': DEFAULT_GROUP_MODERATION_CONFIG.reportTemplate,
  'groupModeration.burstMessage.enabled': false,
  'groupModeration.burstMessage.maxMessages': 6,
  'groupModeration.burstMessage.windowSeconds': 5,
  'groupModeration.burstMessage.totalLength': 0,
  'groupModeration.burstMessage.totalLines': 0,
  'groupModeration.burstMessage.muteSeconds': 30,
  'groupModeration.burstMessage.forwardEnabled': true,
  'groupModeration.compoundRules': [] as CompoundRuleConfig[],
  'groupGuard.enabled': false,
  'groupGuard.verifyInviteJoin': true,
  'groupGuard.timeoutSeconds': 300,
  'groupGuard.questionMaxNumber': 10,
  'groupGuard.questionOperators': ['add', 'sub'] as string[],
  'groupGuard.maxWrongTimes': 1,
  'groupGuard.promptTemplate': '{at} 欢迎入群，请在 {timeout} 秒内回答：{question}',
  'groupGuard.passMessage': '验证通过',
  'groupGuard.retryMessage': '回答错误，请重新回答：{question}',
  'groupGuard.failMessage': '入群验证未通过，请联系群管理员',
  'groupGuard.timeoutMessage': '用户 {userId} 入群验证超时，请联系群管理员',
  'groupNotice.enabled': false,
  'groupNotice.welcomeEnabled': true,
  'groupNotice.leaveEnabled': true,
  'groupNotice.suppressWelcomeWhenGroupGuardEnabled': true,
  'groupNotice.welcomeMessage': '{at} 欢迎入群',
  'groupNotice.leaveMessage': '用户 {userId} 退出了群聊',
}
export type AgentGroupRules = typeof defaultAgentGroupRules
type BasePolicy = { -readonly [K in keyof typeof defaultAgentGroupPolicy]: (typeof defaultAgentGroupPolicy)[K] extends boolean ? boolean : number }
export type AgentGroupPolicy = BasePolicy & { rules?: Partial<AgentGroupRules> }
type Override = Partial<AgentGroupPolicy> & { connectionId: string; groupId: string }

const ranges: Partial<Record<keyof AgentGroupRules, readonly [number, number]>> = {
  'groupModeration.floodMaxLevel': [0, 100], 'groupModeration.floodWindowSeconds': [3, 600],
  'groupModeration.floodMaxMessages': [3, 100], 'groupModeration.minActiveLevel': [0, 100],
  'groupModeration.actions.muteSeconds': [1, 120], 'groupModeration.evidenceMaxChars': [100, 4000],
  'groupModeration.burstMessage.maxMessages': [3, 100], 'groupModeration.burstMessage.windowSeconds': [2, 600],
  'groupModeration.burstMessage.totalLength': [0, 50000], 'groupModeration.burstMessage.totalLines': [0, 20000],
  'groupModeration.burstMessage.muteSeconds': [0, 120], 'groupGuard.timeoutSeconds': [30, 3600],
  'groupGuard.questionMaxNumber': [1, 100], 'groupGuard.maxWrongTimes': [1, 5],
}
const compoundRanges = {
  burstCount: [2, 100], windowSeconds: [2, 600], maxLength: [0, 20000], totalLength: [0, 50000],
  maxLines: [0, 2000], totalLines: [0, 20000], muteSeconds: [0, 120],
} as const
const invalidRules = () => new Error('群管理规则包含无效字段或数值')
const safeText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)

function readCompoundRules(input: unknown) {
  if (!Array.isArray(input) || input.length > 5) throw invalidRules()
  return input.map(rule => {
    const raw = fields(rule, ['name', 'enabled', 'recall', 'forward', ...Object.keys(compoundRanges)])
    if (!safeText(raw.name, 40) || !raw.name.trim() || ['enabled', 'recall', 'forward'].some(key => typeof raw[key] !== 'boolean') ||
      Object.entries(compoundRanges).some(([key, [min, max]]) => typeof raw[key] !== 'number' || !Number.isSafeInteger(raw[key]) || raw[key] < min || raw[key] > max)) throw invalidRules()
    return { ...raw } as unknown as CompoundRuleConfig
  })
}

export function readAgentGroupRules(input: unknown): Partial<AgentGroupRules> {
  const raw = fields(input, Object.keys(defaultAgentGroupRules))
  for (const [name, value] of Object.entries(raw)) {
    const key = name as keyof AgentGroupRules
    const sample = defaultAgentGroupRules[key], range = ranges[key]
    if (key === 'groupModeration.compoundRules') raw[key] = readCompoundRules(value)
    else if (Array.isArray(sample)) {
      const valid = key === 'groupGuard.questionOperators' ? (item: unknown) => item === 'add' || item === 'sub'
        : key === 'groupModeration.adTemplates' ? (item: unknown) => safeText(item, 600) && !!item.trim()
        : (item: unknown) => typeof item === 'string' && /^[1-9]\d{4,11}$/u.test(item)
      if (!Array.isArray(value) || value.length > 100 || !value.every(valid) || key === 'groupGuard.questionOperators' && !value.length) throw invalidRules()
      raw[key] = [...new Set(value)]
    } else if (typeof sample === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value) || (range ? !Number.isSafeInteger(value) || value < range[0] || value > range[1] : value < 0 || value > 1)) throw invalidRules()
    } else if (typeof sample === 'string' ? !safeText(value, 600) : typeof value !== 'boolean') throw invalidRules()
  }
  return raw as Partial<AgentGroupRules>
}

export function effectiveAgentGroupPolicy(base: AgentGroupPolicy, override: Partial<AgentGroupPolicy>): AgentGroupPolicy {
  const rules = base.rules || override.rules ? { ...base.rules, ...override.rules } : undefined
  return { ...base, ...override, ...(rules ? { rules } : {}) }
}

function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(name => !names.includes(name))) throw new Error('群管理设置包含无效字段')
  return { ...value }
}

export function readAgentGroupPolicyValues(value: unknown, extra: readonly string[] = []): Partial<AgentGroupPolicy> {
  const raw = fields(value, [...Object.keys(defaultAgentGroupPolicy), 'rules', ...extra])
  const result: Partial<AgentGroupPolicy> = {}
  for (const key of ['enabled', 'foldLongMessages', 'forwardFolded'] as const) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'boolean') throw new Error('群管理开关需要布尔值')
    result[key] = raw[key]
  }
  for (const [key, min, max] of [['maxLength', 100, 20000], ['maxLines', 0, 2000]] as const) {
    const input = raw[key]
    if (input === undefined) continue
    if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) throw new Error('群管理长度上限无效')
    result[key] = input
  }
  if (raw.rules !== undefined) result.rules = readAgentGroupRules(raw.rules)
  return result
}

export function readAgentGroupPolicy(value: unknown) {
  const raw = fields(value ?? {}, [...Object.keys(defaultAgentGroupPolicy), 'rules', 'groups', 'operators', 'sampleSeeds'])
  const defaults = Object.freeze({ ...defaultAgentGroupPolicy, ...readAgentGroupPolicyValues(raw, ['groups', 'operators', 'sampleSeeds']) })
  const operators = readAgentGroupRules({ 'groupModeration.admins': raw.operators ?? [] })['groupModeration.admins']!
  const input = raw.groups ?? []
  if (!Array.isArray(input) || input.length > 256) throw new Error('单群审核配置数量无效')
  const groups: Override[] = []
  const scopes = new Set<string>()
  for (const entry of input) {
    const settings = readAgentGroupPolicyValues(entry, ['connectionId', 'groupId'])
    const { connectionId, groupId } = entry as Record<string, unknown>
    if (typeof connectionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(connectionId) ||
        typeof groupId !== 'string' || !/^[1-9]\d{4,11}$/u.test(groupId)) throw new Error('单群审核配置需要连接 ID 和群号')
    const scope = connectionId + '/' + groupId
    if (scopes.has(scope)) throw new Error('同一连接下的群管理设置不能重复')
    scopes.add(scope)
    groups.push({ connectionId, groupId, ...settings })
  }
  const samples = new Map<string, readonly CorpusEntry[]>(), seeds = raw.sampleSeeds ?? []
  if (!Array.isArray(seeds) || seeds.length > 256) throw new Error('旧广告样本来源无效')
  for (const entry of seeds) {
    const { connectionId, accountId, groupId, rows } = fields(entry, ['connectionId', 'accountId', 'groupId', 'rows'])
    if (typeof connectionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(connectionId) ||
        typeof accountId !== 'string' || !/^[1-9]\d{4,11}$/u.test(accountId) ||
        typeof groupId !== 'string' || !/^[1-9]\d{4,11}$/u.test(groupId) || !Array.isArray(rows) || rows.length > 1000) {
      throw new Error('旧广告样本需要完整账号和群绑定')
    }
    const scope = JSON.stringify([connectionId, accountId, groupId])
    if (samples.has(scope)) throw new Error('旧广告样本绑定重复')
    const ids = new Set<string>()
    const checked = rows.map(value => {
      const row = fields(value, ['id', 'text', 'groupId', 'userId', 'addedBy', 'source', 'addedAt'])
      if (typeof row.id !== 'string' || !/^[a-f0-9]{16}$/u.test(row.id) || ids.has(row.id) ||
          !safeText(row.text, 4000) || row.text.trim().length < 6 || row.groupId !== groupId ||
          typeof row.userId !== 'string' || !/^[1-9]\d{4,11}$/u.test(row.userId) ||
          typeof row.addedBy !== 'string' || !/^(?:auto|[1-9]\d{4,11})$/u.test(row.addedBy) ||
          row.source !== 'legacy' || typeof row.addedAt !== 'string' || row.addedAt.length > 32 || !Number.isFinite(Date.parse(row.addedAt))) {
        throw new Error('旧广告样本行无效')
      }
      ids.add(row.id)
      return Object.freeze(row as unknown as CorpusEntry)
    })
    samples.set(scope, Object.freeze(checked))
  }
  return { defaults, groups, operators, samples, effective(connectionId: string, groupId: string): AgentGroupPolicy {
    const group = groups.find(row => row.connectionId === connectionId && row.groupId === groupId)
    if (!group) return defaults
    const { connectionId: _connection, groupId: _group, ...overrides } = group
    return effectiveAgentGroupPolicy(defaults, overrides)
  } }
}
