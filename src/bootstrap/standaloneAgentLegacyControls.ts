import { createHash } from 'node:crypto'
import path from 'node:path'
import YAML from 'yaml'
import type { CorpusEntry } from '../contracts/groupAdmin.js'
import { adminRecord } from '../contracts/groupAdmin.js'
import { validateQqBindingAddress } from '../adapters/qqIdentity.js'
import { configuredGroupAdminIds, resolveGroupAdminSettings } from '../modules/groupAdmin/domain/groupAdminPolicy.js'
import { defaultAgentGroupRules, readAgentGroupPolicyValues } from '../modules/groupAdmin/domain/agentGroupPolicy.js'
import { normalizeGroupModerationConfig } from '../modules/groupAdmin/domain/groupModerationRules.js'
import { createAgentBindingDirectory } from '../modules/runtime/domain/agentBindings.js'
import { createStandaloneAgentCandidateValidator, readStandaloneAgentConfig } from './standaloneAgentConfig.js'
import { encodeConfigJson, readConfigJson } from './standaloneAgentConfigDocument.js'
import { exportStandaloneAgentConfigFile, isStandaloneAgentSourceSnapshotCurrent, readStandaloneAgentConfigImportFile,
  readStandaloneAgentSourceSnapshot } from './standaloneAgentConfigSources.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const qq = (value: unknown) => /^[1-9]\d{4,11}$/u.test(String(value ?? '')) ? String(value) : undefined
const ids = (value: unknown, max = 100) => Array.isArray(value) ? [...new Set(value.map(qq).filter(id => !!id))].slice(0, max) : []
const pathValue = (data: unknown, key: string) => key.split('.').reduce<unknown>((value, part) => adminRecord(value)[part], data)
const boundedText = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.length <= maximum &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)

function projectGroup(settings: Record<string, unknown>, groupId: string) {
  const resolved = resolveGroupAdminSettings(settings, groupId)
  const moderation = normalizeGroupModerationConfig(resolved.groupModeration)
  const raw = adminRecord(resolved.groupModeration)
  const rules: Record<string, unknown> = {}
  for (const [key, fallback] of Object.entries(defaultAgentGroupRules)) {
    const value = key.startsWith('groupModeration.') ? pathValue({ groupModeration: moderation }, key) : pathValue(resolved, key)
    if (Array.isArray(fallback)) {
      if (key === 'groupModeration.compoundRules') rules[key] = moderation.compoundRules.map(rule => ({ ...rule, muteSeconds: Math.min(120, rule.muteSeconds) }))
      else if (key === 'groupGuard.questionOperators') {
        if (Array.isArray(value)) {
          const operators = value.map(String).filter(operator => operator === 'add' || operator === 'sub')
          if (operators.length) rules[key] = operators
        }
      } else if (key === 'groupModeration.adTemplates') {
        rules[key] = moderation.adTemplates.filter(item => boundedText(item, 600)).slice(0, 100)
      } else if (key === 'groupModeration.admins') {
        rules[key] = ids([...moderation.globalAdmins, ...(moderation.groupAdmins.find(row => row.groupId === groupId)?.admins ?? [])])
      } else rules[key] = ids(value)
    } else if (typeof fallback === 'boolean') {
      if (typeof value === 'boolean') rules[key] = value
    } else if (typeof fallback === 'string') {
      if (boundedText(value, 600)) rules[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) rules[key] = value
  }
  function clamp(key: keyof typeof defaultAgentGroupRules, min: number, max: number) {
    if (typeof rules[key] === 'number') rules[key] = Math.max(min, Math.min(max, Math.floor(rules[key])))
  }
  clamp('groupModeration.actions.muteSeconds', 1, 120)
  clamp('groupModeration.burstMessage.muteSeconds', 0, 120)
  clamp('groupModeration.evidenceMaxChars', 100, 4000)
  clamp('groupGuard.timeoutSeconds', 30, 3600)
  clamp('groupGuard.questionMaxNumber', 1, 100)
  clamp('groupGuard.maxWrongTimes', 1, 5)
  return readAgentGroupPolicyValues({
    enabled: moderation.enabled && moderation.adScan.enabled,
    foldLongMessages: moderation.overlongMessage.enabled, maxLength: moderation.overlongMessage.maxLength,
    maxLines: moderation.overlongMessage.maxLines, forwardFolded: moderation.overlongMessage.forwardEnabled,
    rules: {
      ...rules,
      'groupModeration.enabled': raw.enabled === true,
      'groupModeration.floodEnabled': moderation.adScan.enabled && moderation.floodEnabled,
    },
  })
}

export function planStandaloneLegacyControls(options: {
  configPath: string
  sourceConfig: string
  sourceBindings: string
  connection: string
  candidate: string
  samples?: string
  knowledge?: string
  knowledgeBinding?: string
  dice?: string
  env: NodeJS.ProcessEnv
}) {
  if (path.extname(options.candidate).toLowerCase() !== '.json') throw new Error('迁移候选配置需要 JSON 文件名')
  const destination = readStandaloneAgentSourceSnapshot(options.configPath)
  if (destination.sources.format !== 'json') throw new Error('旧群管迁移需要 SQLite 目标配置')
  const target = readStandaloneAgentConfig(options.configPath, options.env, { requireCredentials: false })
  const currentConnection = target.connections.find(row => row.connection.id === options.connection)?.connection
  if (!currentConnection) throw new Error('目标连接需为已配置的 QQ 账号')
  const accountId = currentConnection.account.id
  const settingsSource = readStandaloneAgentConfigImportFile(options.sourceConfig)
  const bindingSource = readStandaloneAgentConfigImportFile(options.sourceBindings, true)
  const parse = (source: string) => YAML.parse(source, { maxAliasCount: 100 })
  const legacy = createAgentBindingDirectory(parse(bindingSource.source), hash(bindingSource.source), validateQqBindingAddress)
  if (!legacy.listConnections().some(row => row.account.platform === 'qq' && row.account.namespace === 'global' && row.account.id === accountId)) {
    throw new Error('目标 QQ 账号无法与旧配置核对')
  }
  const old = adminRecord(parse(settingsSource.source)), settings = { ...old, ...adminRecord(old.pluginSettings) }
  const host = readConfigJson(destination.sources.host)
  const oldGroupIds = new Set(configuredGroupAdminIds(settings))
  const groupAdmin = adminRecord(host.groupAdmin), commandConfig = adminRecord(host.chatCommands)
  const groups: Record<string, unknown>[] = Array.isArray(groupAdmin.groups) ? groupAdmin.groups.map(adminRecord) : []
  const sampleSeeds: Record<string, unknown>[] = Array.isArray(groupAdmin.sampleSeeds) ? groupAdmin.sampleSeeds.map(adminRecord) : []
  const knowledge = Array.isArray(commandConfig.knowledge) ? commandConfig.knowledge.map(adminRecord) : []
  const diceScenes = Array.isArray(commandConfig.diceScenes) ? commandConfig.diceScenes.map(adminRecord) : []
  const selected = target.listBindings().filter(row => row.connectionId === options.connection && !!legacy.resolve(row.target))
  const mapped = new Set<string>()
  let existingPolicies = 0, sampleCount = 0, knowledgeCount = 0
  const skippedSamples = { invalid: 0, unbound: 0, duplicateOrFull: 0, existingGroup: 0 }
  for (const binding of selected.filter(row => row.target.kind === 'group')) {
    const groupId = binding.target.id
    const index = groups.findIndex(row => row.connectionId === options.connection && row.groupId === groupId)
    const policy = projectGroup(settings, groupId)
    const current = index >= 0 ? groups[index]! : {}
    const next = { connectionId: options.connection, groupId, ...policy, ...current,
      rules: { ...policy.rules, ...adminRecord(current.rules) } }
    if (index >= 0) { groups[index] = next; existingPolicies++ }
    else groups.push(next)
    mapped.add(groupId)
  }
  const sampleSource = options.samples ? readStandaloneAgentConfigImportFile(options.samples) : undefined
  const samples = new Map<string, Map<string, CorpusEntry>>()
  for (const line of sampleSource?.source.split(/\r?\n/u).filter(text => text.trim()) ?? []) {
    let row: Record<string, unknown>
    try { row = adminRecord(JSON.parse(line)) } catch { skippedSamples.invalid++; continue }
    const groupId = qq(row.groupId), userId = qq(row.userId)
    if (groupId && !mapped.has(groupId)) { skippedSamples.unbound++; continue }
    if (!groupId || !userId || !boundedText(row.text, 4000) || row.text.trim().length < 6 ||
        typeof row.addedAt !== 'string' || !Number.isFinite(Date.parse(row.addedAt))) { skippedSamples.invalid++; continue }
    const text = row.text.trim(), id = hash(text.replace(/\s+/gu, '').toLowerCase()).slice(0, 16)
    const items = samples.get(groupId) ?? new Map<string, CorpusEntry>()
    if (items.size >= 1000 || items.has(id)) { skippedSamples.duplicateOrFull++; continue }
    items.set(id, { id, groupId, userId, text, addedAt: new Date(row.addedAt).toISOString(), addedBy: qq(row.addedBy) ?? 'auto', source: 'legacy' })
    samples.set(groupId, items)
  }
  for (const [groupId, items] of samples) {
    if (sampleSeeds.some(row => row.connectionId === options.connection && row.accountId === accountId && row.groupId === groupId)) {
      skippedSamples.existingGroup += items.size
      continue
    }
    sampleSeeds.push({ connectionId: options.connection, accountId, groupId, rows: [...items.values()] })
    sampleCount += items.size
  }
  const knowledgeSource = options.knowledge ? readStandaloneAgentConfigImportFile(options.knowledge) : undefined
  if (knowledgeSource || options.knowledgeBinding) {
    const binding = selected.find(row => row.id === options.knowledgeBinding)
    if (!knowledgeSource || !binding || legacy.resolve(binding.target)?.agentId !== binding.agentId ||
        knowledge.some(row => row.bindingId === binding.id)) throw new Error('静态知识接续需要同一已核对的账号、会话和角色')
    const entries = [...new Set(knowledgeSource.source.split(/\r?\n/u).map(line => line.trim()).filter(line => line && boundedText(line, 2000)))].slice(0, 1000)
    knowledgeCount = entries.length
    knowledge.push({ bindingId: binding.id, account: accountId, agentId: binding.agentId, dialogue: false, entries })
  }
  const diceSource = options.dice ? readStandaloneAgentConfigImportFile(options.dice) : undefined
  const diceReport = { scenes: 0, unmappedScenes: 0, existingScenes: 0, mappedScenesWithoutSettings: 0,
    archivedUserRecords: 0, otherUserKeys: 0, archivedLogReferences: 0 }
  if (diceSource) {
    const source = adminRecord(JSON.parse(diceSource.source))
    if (source.version !== 1 || !source.users || typeof source.users !== 'object' || Array.isArray(source.users) ||
        !source.groups || typeof source.groups !== 'object' || Array.isArray(source.groups)) throw new Error('旧骰娘数据格式无效')
    const users = Object.keys(adminRecord(source.users))
    diceReport.archivedUserRecords = users.length
    diceReport.otherUserKeys = users.filter(id => !qq(id)).length
    for (const [id, data] of Object.entries(adminRecord(source.groups))) {
      const row = adminRecord(data)
      diceReport.archivedLogReferences += Array.isArray(row.logs) && row.logs.length ? row.logs.length : row.log ? 1 : 0
      const binding = selected.find(item => item.target.kind === 'group' && item.target.id === id &&
        legacy.resolve(item.target)?.agentId === item.agentId && legacy.resolve(item.target)?.personaId === item.personaId)
      if (!binding) { diceReport.unmappedScenes++; continue }
      if (diceScenes.some(item => item.bindingId === binding.id)) { diceReport.existingScenes++; continue }
      const values = {
        ...(typeof row.enabled === 'boolean' ? { dice: row.enabled } : {}),
        ...(typeof row.replyEnabled === 'boolean' ? { diceReplies: row.replyEnabled } : {}),
        ...(typeof row.logAiSilent === 'boolean' ? { logAi: !row.logAiSilent } : {}),
        ...(Number.isSafeInteger(row.defaultDiceSides) && Number(row.defaultDiceSides) >= 2 && Number(row.defaultDiceSides) <= 10_000 ? { defaultDiceSides: row.defaultDiceSides } : {}),
        ...(typeof row.rule === 'string' && /^(?:[0-5]|coc7|nofumble|crit1)$/u.test(row.rule) ? { rule: row.rule } : {}),
        ...(row.system === 'dnd5e' || row.system === 'coc7' ? { system: row.system } : {}),
      }
      if (!Object.keys(values).length) { diceReport.mappedScenesWithoutSettings++; continue }
      diceScenes.push({ bindingId: binding.id, account: accountId, agentId: binding.agentId, personaId: binding.personaId, ...values })
      diceReport.scenes++
    }
  }
  const oldBlocklist = adminRecord(settings.userBlacklist)
  const scopedBlacklist = oldBlocklist.enabled === true && Array.isArray(oldBlocklist.users) && oldBlocklist.users.length > 0
  const currentBlacklist = adminRecord(host.userBlacklist), accounts = adminRecord(currentBlacklist.accounts)
  const copiesBlacklist = scopedBlacklist && !Object.hasOwn(accounts, accountId)
  if (copiesBlacklist) host.userBlacklist = { ...currentBlacklist, accounts: { ...accounts, [accountId]: ids(oldBlocklist.users, 200) } }
  const oldStyle = adminRecord(settings.expressionLearning), oldRoleStyle = adminRecord(settings.globalStyleLearning)
  const learning = selected.length > 0 && oldStyle.enabled === true && commandConfig.styleLearning === undefined
  const roleSummary = selected.length > 0 && oldRoleStyle.enabled === true && oldRoleStyle.autoSummaryEnabled === true && commandConfig.styleRoleSummary === undefined
  const oldReport = adminRecord(settings.mediaRelayAdminReport), reportGroup = qq(oldReport.groupId)
  const healthReport = host.healthReport === undefined && oldReport.enabled !== false && reportGroup && mapped.has(reportGroup) &&
    selected.some(row => row.target.kind === 'group' && row.target.id === reportGroup && legacy.resolve(row.target)?.agentId === row.agentId)
  if (healthReport) host.healthReport = { enabled: true, connectionId: options.connection, groupId: reportGroup,
    intervalHours: Math.min(168, Math.max(1, Math.floor(Number(oldReport.intervalHours) || 24))) }
  const oldRisk = adminRecord(settings.riskControl)
  const riskWords = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter(word => boundedText(word, 128) && word.trim()))].slice(0, 200) : []
  const risk = host.riskControl === undefined && oldRisk.censorEnabled === true && target.connections.length === 1
  if (risk) host.riskControl = { censorEnabled: true, censorMark: boundedText(oldRisk.censorMark, 8) && oldRisk.censorMark.trim() ? oldRisk.censorMark : '*',
    censorReplaceWords: riskWords(oldRisk.censorReplaceWords), censorBlockWords: riskWords(oldRisk.censorBlockWords) }
  const previouslyConfiguredAdmins = ids(adminRecord(settings.groupModeration).globalAdmins)
  const owners = target.bilibiliQuality.masters.filter(master => master.platform === 'qq' && master.namespace === 'global' &&
    previouslyConfiguredAdmins.includes(master.id)).map(master => master.id)
  const operatorCount = commandConfig.operators === undefined ? owners.length : 0
  host.groupAdmin = { ...groupAdmin, groups, ...(sampleSeeds.length ? { sampleSeeds } : {}) }
  if (knowledgeCount || learning || roleSummary || operatorCount || diceReport.scenes) host.chatCommands = { ...commandConfig, ...(knowledgeCount ? { knowledge } : {}),
    ...(learning ? { styleLearning: true, styleAccounts: [accountId] } : {}), ...(roleSummary ? { styleRoleSummary: true } : {}),
    ...(operatorCount ? { operators: owners } : {}), ...(diceReport.scenes ? { diceScenes } : {}) }
  const sources = { ...destination.sources, host: encodeConfigJson(host) }
  createStandaloneAgentCandidateValidator(options.configPath, options.env, { requireCredentials: false })(sources)
  const bundle = { revision: destination.revision, host, bindings: readConfigJson(sources.bindings),
    ...(sources.personas === undefined ? {} : { personas: readConfigJson(sources.personas) }) }
  exportStandaloneAgentConfigFile(options.candidate, JSON.stringify(bundle) + '\n', () => {
    if (!isStandaloneAgentSourceSnapshotCurrent(destination) ||
        [settingsSource, bindingSource, sampleSource, knowledgeSource, diceSource].some(source => source && !source.isCurrent())) {
      throw new Error('迁移来源或目标配置已改变')
    }
  })
  return { phase: 'planned', revision: destination.revision, sourceConfigSha256: hash(settingsSource.source),
    sourceBindingsSha256: hash(bindingSource.source), groupPolicies: mapped.size, existingPolicies,
    groupsWithoutBinding: [...oldGroupIds].filter(id => !mapped.has(id)).length, sampleCount, skippedSamples: Object.values(skippedSamples).reduce((a, b) => a + b, 0),
    sampleSkipReasons: skippedSamples, knowledgeCount, ...(diceSource ? { dice: { ...diceReport, sourceSha256: hash(diceSource.source) } } : {}),
    userBlacklist: copiesBlacklist ? ids(oldBlocklist.users, 200).length : scopedBlacklist ? 'existing_account_policy' : 'empty',
    learning, roleSummary, healthReport: healthReport === true, verifiedOperators: operatorCount }
}
