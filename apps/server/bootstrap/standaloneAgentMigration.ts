import fs from 'node:fs'
import path from 'node:path'
import { types } from 'node:util'
import YAML from 'yaml'
import type { CommitmentData } from '../../../packages/core/contracts/commitments.js'
import type { AgentBindingSnapshot, ConversationAddress } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentDeferredActionGrant } from '../../../packages/core/contracts/agentDeferredAction.js'
import type { ReminderData, ReminderPending } from '../../../packages/core/contracts/reminder.js'
import { qqId, validateQqBindingAddress } from '../../../plugins/channel-qq/adapters/qqIdentity.js'
import { computeNextDailyRun } from '../modules/commitments/domain/commitments.js'
import { COMMITMENT_LOCK_KEY, COMMITMENT_PENDING_KEY, commitmentDetailKey, decodeCommitment, decodeCommitmentPendingList, encodeCommitment } from '../modules/commitments/infrastructure/commitmentStore.js'
import { sanitizeFinalReplyText } from '../../../packages/plugin-sdk/modules/conversation/domain/replySanitizer.js'
import { REMINDER_LOCK_KEY, REMINDER_PENDING_KEY, decodeReminder, decodeReminderPendingList, reminderDetailKey, reminderText } from '../modules/qqTools/infrastructure/reminderLedger.js'
import { agentBindingIdentity, agentBindingToken, agentConversationKey, conversationAddressKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import { createAgentBindingConfig } from '../modules/runtime/infrastructure/agentBindingConfig.js'
import { agentRedisPrefix, connectAgentRedis } from '../modules/runtime/infrastructure/agentRedis.js'
import { stageLegacyDeferredReminders, type LegacyDeferredReminderSelection } from '../modules/runtime/infrastructure/agentDeferredActionMigration.js'
import type { readStandaloneAgentConfig } from './standaloneAgentConfig.js'
import { stageStandaloneGroupTeaching } from './standaloneGroupTeachingMigration.js'
import { stageStandaloneAgentArchiveMigration } from './standaloneAgentArchiveMigration.js'
import type { AgentHistoryConfig } from '../../../packages/core/contracts/agentHistory.js'
import { createForbiddenWordGuard } from '../modules/conversation/domain/forbiddenWordGuard.js'

type Redis = Pick<Awaited<ReturnType<typeof connectAgentRedis>>, 'get' | 'mGet' | 'exists' | 'eval'>
type Check = { key: string; value: string | null; write?: string | null }
type Skipped = { unscoped: number; binding: number; inFlight: number; unsupported: number; unavailable: number }

const deferredOptionsError = () => new Error('延期提醒迁移选择、工具映射或授权参数无效')
function deferredOptionRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw deferredOptionsError()
  const row: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !keys.includes(key) || !field || !Object.hasOwn(field, 'value')) throw deferredOptionsError()
    row[key] = field.value
  }
  return row
}
function deferredOptionToken(input: unknown, max = 256): string {
  if (typeof input !== 'string' || !input || input.length > max || input.trim() !== input || /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(input)) throw deferredOptionsError()
  return input
}
function deferredOptionTime(input: unknown): number {
  if (typeof input !== 'number' || !validTimestamp(input)) throw deferredOptionsError()
  return input
}
function deferredOptionHash(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-f0-9]{64}$/u.test(input)) throw deferredOptionsError()
  return input
}
function deferredMigrationGrant(input: unknown): AgentDeferredActionGrant {
  const row = deferredOptionRecord(input, ['version', 'id', 'ruleId', 'ruleRevision', 'bindingIdentity', 'scopeKey', 'creator', 'actionHash', 'dueAt', 'source', 'issuedAt', 'expiresAt'])
  const creator = deferredOptionRecord(row.creator, ['platform', 'namespace', 'id'])
  const source = deferredOptionRecord(row.source, ['kind', 'id', 'sourceHash', 'authorizedBy', 'at', 'messageId'])
  if (row.version !== 1 || source.kind !== 'migration' && source.kind !== 'message' ||
      Object.keys(row).length !== 12 || Object.keys(creator).length !== 3 ||
      Object.keys(source).length !== (source.kind === 'migration' ? 5 : 3) ||
      source.kind === 'migration' && Object.hasOwn(source, 'messageId') ||
      source.kind === 'message' && ['id', 'sourceHash', 'authorizedBy'].some(key => Object.hasOwn(source, key))) throw deferredOptionsError()
  return Object.freeze({ version: 1, id: deferredOptionToken(row.id), ruleId: deferredOptionToken(row.ruleId, 128), ruleRevision: deferredOptionToken(row.ruleRevision),
    bindingIdentity: deferredOptionToken(row.bindingIdentity, 8192), scopeKey: deferredOptionToken(row.scopeKey, 8192),
    creator: Object.freeze({ platform: deferredOptionToken(creator.platform, 128), namespace: deferredOptionToken(creator.namespace, 128), id: deferredOptionToken(creator.id) }),
    actionHash: deferredOptionHash(row.actionHash), dueAt: deferredOptionTime(row.dueAt), issuedAt: deferredOptionTime(row.issuedAt), expiresAt: deferredOptionTime(row.expiresAt),
    source: Object.freeze(source.kind === 'migration' ? { kind: source.kind, id: deferredOptionToken(source.id), sourceHash: deferredOptionHash(source.sourceHash),
      authorizedBy: deferredOptionToken(source.authorizedBy), at: deferredOptionTime(source.at) } : { kind: source.kind, messageId: deferredOptionToken(source.messageId), at: deferredOptionTime(source.at) }),
  })
}
function deferredReminderSelections(options: object): readonly LegacyDeferredReminderSelection[] | undefined {
  if (!options || types.isProxy(options)) throw deferredOptionsError()
  const field = Object.getOwnPropertyDescriptor(options, 'deferredReminders')
  if (!field) return undefined
  if (!Object.hasOwn(field, 'value')) throw deferredOptionsError()
  const input: unknown = field.value
  if (input === undefined) return undefined
  if (!Array.isArray(input) || types.isProxy(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > 1000 || Reflect.ownKeys(input).length !== input.length + 1) throw deferredOptionsError()
  const seen = new Set<string>()
  return Object.freeze(Array.from({ length: input.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(input, String(index))
    if (!entry || !Object.hasOwn(entry, 'value')) throw deferredOptionsError()
    const row = deferredOptionRecord(entry.value, ['id', 'mapping', 'grant', 'freezeUncertain']), id = deferredOptionToken(row.id)
    if (seen.has(id) || row.freezeUncertain !== undefined && typeof row.freezeUncertain !== 'boolean') throw deferredOptionsError()
    seen.add(id)
    let mapping: LegacyDeferredReminderSelection['mapping']
    if (row.mapping !== undefined) {
      const selected = deferredOptionRecord(row.mapping, ['from', 'to', 'definitionId', 'executor'])
      if (Object.keys(selected).length !== 4 || selected.executor !== 'builtin' && selected.executor !== 'custom' && selected.executor !== 'mcp') throw deferredOptionsError()
      mapping = Object.freeze({ from: deferredOptionToken(selected.from, 128), to: deferredOptionToken(selected.to, 128), definitionId: deferredOptionToken(selected.definitionId, 512), executor: selected.executor })
    }
    const normalized: LegacyDeferredReminderSelection = Object.freeze({ id, ...(mapping ? { mapping } : {}),
      ...(row.grant === undefined ? {} : { grant: deferredMigrationGrant(row.grant) }), ...(row.freezeUncertain === undefined ? {} : { freezeUncertain: row.freezeUncertain }) })
    if (JSON.stringify(normalized).length > 32_768) throw deferredOptionsError()
    return normalized
  }))
}

function validateMigrationOptions(input: unknown): void {
  const row = deferredOptionRecord(input, ['sourceBindings', 'sourceConfig', 'sourceDataDir', 'moveGroupTeaching', 'moveMessageArchive', 'sourceArchiveDir', 'deferredReminders', 'connectionId', 'kind', 'conversationId', 'apply'])
  if (typeof row.apply !== 'boolean' || row.kind !== 'group' && row.kind !== 'private') throw new Error('离线迁移参数无效')
  for (const key of ['sourceBindings', 'connectionId', 'conversationId']) deferredOptionToken(row[key], 4096)
  for (const key of ['sourceConfig', 'sourceDataDir', 'sourceArchiveDir']) if (row[key] !== undefined) deferredOptionToken(row[key], 4096)
  for (const key of ['moveGroupTeaching', 'moveMessageArchive']) if (row[key] !== undefined && typeof row[key] !== 'boolean') throw new Error('离线迁移参数无效')
  if (row.sourceArchiveDir !== undefined && row.moveMessageArchive !== true) throw new Error('显式归档目录须同时启用原文归档接续')
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value + 8 * 3_600_000).getTime())
}

const changeError = '迁移期间账本有变更，迁移未写入，请重新预览'

function appendTransferChecks(merged: Map<string, Check>, checks: readonly Check[]): void {
  for (const check of checks) {
    const previous = merged.get(check.key)
    if (previous && (previous.value !== check.value ||
        (previous.write !== undefined && check.write !== undefined && previous.write !== check.write))) throw new Error(changeError)
    if (!previous || check.write !== undefined) merged.set(check.key, check)
  }
}

/** A later stage reads prior planned writes, while the final CAS still checks the original Redis bytes. */
function appendSequentialTransferChecks(merged: Map<string, Check>, checks: readonly Check[]): void {
  for (const check of checks) {
    const previous = merged.get(check.key)
    if (!previous) { merged.set(check.key, check); continue }
    const planned = previous.write === undefined ? previous.value : previous.write
    if (planned !== check.value) throw new Error(changeError)
    if (check.write !== undefined) merged.set(check.key, { key: check.key, value: previous.value, write: check.write })
  }
}

function readSourceConfigRaw(file: string, optional: boolean): string | null {
  try { return fs.readFileSync(file, 'utf8') }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('无法读取源插件的 message.yaml')
  }
}

function convertReminder(raw: string, item: ReminderPending, binding: AgentBindingSnapshot, skipped: Skipped): CommitmentData | undefined {
  let reminder: ReminderData
  let persisted: Record<string, unknown>
  try {
    reminder = decodeReminder(raw)
    persisted = JSON.parse(raw) as Record<string, unknown>
  } catch { skipped.unavailable++; return }

  const { target } = binding
  const groupId = target.kind === 'group' ? target.id : null
  if (reminder.group_id !== groupId || (groupId === null && reminder.user_id !== target.id)) return
  if (reminder.bot_id && reminder.bot_id !== target.account.id) return
  if (!reminder.bot_id || !reminder.bindingIdentity) { skipped.unscoped++; return }
  if (reminder.bindingIdentity !== agentBindingIdentity(binding)) { skipped.binding++; return }
  if (reminder.status === 'sending' || reminder.status === 'unknown' || reminder.extra_attempted ||
      (persisted.delivery != null && reminder.delivery?.state !== 'failed')) { skipped.inFlight++; return }
  if (persisted.extra_action != null) { skipped.unsupported++; return }
  if (reminder.id !== item.id || reminder.status !== 'pending' || reminder.trigger_time !== item.trigger_time ||
      !validTimestamp(item.trigger_time) || qqId(reminder.user_id) !== reminder.user_id ||
      !Number.isInteger(reminder.retry_count) || reminder.retry_count < 0 || reminder.retry_count >= 3) {
    skipped.unavailable++
    return
  }
  const text = reminderText(reminder)
  if (!sanitizeFinalReplyText(text)) { skipped.unsupported++; return }
  return {
    id: reminder.id, scope: binding, bindingIdentity: reminder.bindingIdentity, group_id: groupId ?? '', bot_id: target.account.id,
    creator_id: reminder.user_id, creator_name: reminder.user_id, intent: reminder.content, static_message: text, importedReminder: true,
    schedule: { kind: 'once', time: item.trigger_time }, deliver: 'static', expiry_at: 0, next_run_at: item.trigger_time,
    status: 'active', last_run_at: 0, last_result: '', retry_count: reminder.retry_count, created_at: reminder.created_at, revision: 1,
  }
}

// Check both ledgers and every source/destination value before doing any writes.
const transfer = `
if redis.acl_check_cmd then
  for i, key in ipairs(KEYS) do
    local j = (i - 1) * 4
    if ARGV[j+3] == 'delete' and not redis.acl_check_cmd('DEL', key) then return -1 end
    if ARGV[j+3] == 'set' and not redis.acl_check_cmd('SET', key, ARGV[j+4]) then return -1 end
  end
end
for i, key in ipairs(KEYS) do
  local j = (i - 1) * 4
  if ARGV[j+1] == 'missing' then
    if redis.call('EXISTS', key) ~= 0 then return 0 end
  elseif redis.call('GET', key) ~= ARGV[j+2] then return 0 end
end
for i, key in ipairs(KEYS) do
  local j = (i - 1) * 4
  if ARGV[j+3] == 'delete' then redis.call('DEL', key)
  elseif ARGV[j+3] == 'set' then redis.call('SET', key, ARGV[j+4]) end
end
return 1`

export async function commitStandaloneTransfer(redis: Pick<Redis, 'eval'>,
  transferChecks: readonly { key: string; value: string | null; write?: string | null }[]) {
  if (!transferChecks.some(check => check.write !== undefined)) return
  const args = transferChecks.flatMap(({ value, write }) => [value === null ? 'missing' : 'value', value ?? '',
    write === undefined ? 'keep' : write === null ? 'delete' : 'set', write ?? ''])
  const result = Number(await redis.eval(transfer, { keys: transferChecks.map(check => check.key), arguments: args }))
  if (result === -1) throw new Error('Redis 账号缺少迁移所需的账本写入权限')
  if (result !== 1) throw new Error(changeError)
}

async function migrateStandaloneQqState(options: {
  redis: Redis
  instance: string
  binding: AgentBindingSnapshot
  sourceBinding: AgentBindingSnapshot
  sourceDataDir: string
  isCurrent(): boolean
  allowsReminders: boolean
  moveGroupTeaching?: boolean
  archive?: { sourceArchiveDir: string; history: AgentHistoryConfig; allowsText(text: string): boolean }
  deferredReminders?: readonly LegacyDeferredReminderSelection[]
  apply: boolean
}) {
  const { redis, binding } = options
  const group = binding.target.kind === 'group'
  if (options.moveGroupTeaching && !group) throw new Error('群教学迁移只用于群会话')
  const prefix = agentRedisPrefix(options.instance)
  const scopeKey = agentConversationKey(binding)
  const addressKey = conversationAddressKey(binding.target)
  const identity = agentBindingIdentity(binding)
  const lease = `${prefix}agent:host-lease`
  const idleKeys = [lease, REMINDER_LOCK_KEY, prefix + COMMITMENT_LOCK_KEY, ...(group ? [COMMITMENT_LOCK_KEY] : [])]
  if (await redis.exists(idleKeys)) throw new Error('迁移要求停止独立宿主并等待承诺账本解锁')
  const destinationPendingKey = prefix + COMMITMENT_PENDING_KEY
  const [sourceIndex, destinationIndex, reminderIndex] = await Promise.all([
    group ? redis.get(COMMITMENT_PENDING_KEY) : null, redis.get(destinationPendingKey), redis.get(REMINDER_PENDING_KEY),
  ])
  if (!options.isCurrent()) throw new Error('来源或目标的迁移配置及角色绑定已改变')
  const now = Date.now()
  const staged = new Map<string, Check>()
  appendTransferChecks(staged, idleKeys.map(key => ({ key, value: null })))
  const report = { commitments: 0, reminders: 0,
    skipped: { unscoped: 0, binding: 0, inFlight: 0, unsupported: 0, unavailable: 0 } }
  const checks: Check[] = []
  const sourceRemovals: Check[] = []
  let pending: ReturnType<typeof decodeCommitmentPendingList>
  let destinationPending: typeof pending
  let reminders: ReminderPending[]
  try {
    pending = decodeCommitmentPendingList(sourceIndex)
    destinationPending = decodeCommitmentPendingList(destinationIndex)
    if (options.deferredReminders !== undefined && destinationIndex !== null) destinationPending = JSON.parse(destinationIndex) as typeof pending
    reminders = decodeReminderPendingList(reminderIndex)
  } catch { throw new Error('来源或目标的提醒或承诺索引损坏') }
  if (new Set(pending.map(item => item.id)).size !== pending.length ||
      new Set(destinationPending.map(item => item.id)).size !== destinationPending.length ||
      new Set(reminders.map(item => item.id)).size !== reminders.length) throw new Error('提醒或承诺索引含有重复记录')
  const destinationIds = new Set(destinationPending.map(item => item.id))
  async function moveTask(id: string, due: number, sourceKey: string, before: string, after: string): Promise<void> {
    const destinationKey = prefix + commitmentDetailKey(id)
    if (destinationIds.has(id) || await redis.exists(destinationKey)) throw new Error('目标已有相同承诺或提醒编号，迁移未覆盖')
    checks.push({ key: destinationKey, value: null, write: after })
    sourceRemovals.push({ key: sourceKey, value: before, write: null })
    destinationIds.add(id)
    destinationPending.push({ id, next_run_at: due })
  }
  const moved = new Set<string>()
  const detailValues = pending.length ? await redis.mGet(pending.map(item => commitmentDetailKey(item.id))) : []
  for (const [index, item] of pending.entries()) {
    const detail = commitmentDetailKey(item.id)
    const raw = detailValues[index]
    if (!raw) { report.skipped.unavailable++; continue }
    let task: CommitmentData
    try { task = decodeCommitment(raw) } catch { report.skipped.unavailable++; continue }
    if (!task.scope) {
      if (task.group_id === binding.target.id && (!task.bot_id || task.bot_id === binding.target.account.id)) report.skipped.unscoped++
      continue
    }
    if (conversationAddressKey(task.scope.target) !== addressKey) continue
    if (agentConversationKey(task.scope) !== scopeKey || task.bindingIdentity !== identity) { report.skipped.binding++; continue }
    if (task.run_id || task.execution_state) { report.skipped.inFlight++; continue }
    const due = task.next_run_at
    const validSchedule = task.schedule.kind === 'daily' ? computeNextDailyRun(task.schedule.time, now) !== null : validTimestamp(task.schedule.time)
    if (task.status !== 'active' || task.id !== item.id || !validTimestamp(due) ||
        due !== item.next_run_at || !validSchedule || qqId(task.creator_id) !== task.creator_id ||
        (task.expiry_at !== 0 && (!validTimestamp(task.expiry_at) || task.expiry_at <= now))) { report.skipped.unavailable++; continue }
    const eligibleStatic = task.deliver === 'static' && !!task.static_message?.trim()
    if (!options.allowsReminders || !eligibleStatic) {
      report.skipped.unsupported++
      continue
    }
    await moveTask(task.id, item.next_run_at, detail, raw, raw)
    moved.add(task.id)
  }
  report.commitments = moved.size
  if (moved.size > 0) {
    checks.push({ key: COMMITMENT_PENDING_KEY, value: sourceIndex, write: JSON.stringify(pending.filter(item => !moved.has(item.id))) })
  }

  const movedReminders = new Set<string>()
  const deferredIds = new Set(options.deferredReminders?.map(item => item.id))
  const reminderValues = reminders.length ? await redis.mGet(reminders.map(item => reminderDetailKey(item.id))) : []
  for (const [index, item] of reminders.entries()) {
    // Explicit extra-action selections cannot fall through into ordinary reminder conversion.
    if (deferredIds.has(item.id)) continue
    const raw = reminderValues[index]
    if (!raw) { report.skipped.unavailable++; continue }
    const task = convertReminder(raw, item, binding, report.skipped)
    if (!task) continue
    if (!options.allowsReminders) { report.skipped.unsupported++; continue }
    await moveTask(task.id, task.next_run_at, reminderDetailKey(task.id), raw, encodeCommitment(task))
    movedReminders.add(task.id)
  }
  report.reminders = movedReminders.size
  if (movedReminders.size > 0) {
    const original = options.deferredReminders !== undefined && reminderIndex !== null ? JSON.parse(reminderIndex) as ReminderPending[] : reminders
    checks.push({ key: REMINDER_PENDING_KEY, value: reminderIndex, write: JSON.stringify(original.filter(item => !movedReminders.has(item.id))) })
  }
  if (moved.size || movedReminders.size) {
    destinationPending.sort((a, b) => a.next_run_at - b.next_run_at)
    checks.push({ key: destinationPendingKey, value: destinationIndex, write: JSON.stringify(destinationPending) })
  }

  if (!options.isCurrent()) throw new Error('来源或目标的迁移配置及角色绑定已改变')
  checks.push(...sourceRemovals)
  appendTransferChecks(staged, checks)
  const deferred = options.deferredReminders === undefined ? undefined : await stageLegacyDeferredReminders({
    async read(key) {
      const previous = staged.get(key)
      return previous ? previous.write === undefined ? previous.value : previous.write : redis.get(key)
    }, sourceIndexKey: REMINDER_PENDING_KEY, destinationIndexKey: destinationPendingKey,
    sourceDetailKey: reminderDetailKey, destinationDetailKey: id => prefix + commitmentDetailKey(id),
    sourceBinding: options.sourceBinding, binding,
    // Disabled or text/private destinations can archive terminal/frozen records, but cannot activate extra actions.
    destinationMode: !group ? 'private' : options.allowsReminders ? 'simulation' : 'text',
    selections: options.deferredReminders, idleKeys, now, isCurrent: options.isCurrent,
  })
  if (deferred) appendSequentialTransferChecks(staged, deferred.checks)
  const teaching = options.moveGroupTeaching ? await stageStandaloneGroupTeaching({ redis, prefix, binding,
    sourceDataDir: options.sourceDataDir, now, checks: staged }) : undefined
  const archive = options.archive ? await stageStandaloneAgentArchiveMigration({ redis, prefix, binding, sourceBinding: options.sourceBinding,
    sourceArchiveDir: options.archive.sourceArchiveDir, history: options.archive.history, now, checks: staged,
    isCurrent: options.isCurrent, allowsText: options.archive.allowsText }) : undefined
  if (!options.isCurrent() || teaching?.isCurrent() === false || archive?.isCurrent() === false) throw new Error('迁移期间来源配置或归档有变更，迁移未写入')
  const transferChecks = [...staged.values()]
  if (options.apply && transferChecks.some(check => check.write !== undefined)) {
    await commitStandaloneTransfer(redis, transferChecks)
  }
  return { ...report, ...(teaching ? { groupTeaching: teaching.report } : {}), ...(deferred ? { deferredReminders: deferred.report } : {}),
    ...(archive ? { messageArchive: archive.report } : {}) }
}

export async function runStandaloneQqMigration(config: ReturnType<typeof readStandaloneAgentConfig>, options: {
  sourceBindings: string
  sourceConfig?: string
  sourceDataDir?: string
  moveGroupTeaching?: boolean
  moveMessageArchive?: boolean
  sourceArchiveDir?: string
  /** Explicit per-record tool mapping and host-issued migration grant; omitted records remain in the old ledger. */
  deferredReminders?: readonly LegacyDeferredReminderSelection[]
  connectionId: string
  kind: 'group' | 'private'
  conversationId: string
  apply: boolean
}) {
  validateMigrationOptions(options)
  const deferredReminders = deferredReminderSelections(options)
  const deferredSelectionSnapshot = JSON.stringify(deferredReminders)
  const { connectionId, kind, conversationId, apply } = options
  const connection = config.connections.find(({ connection }) => connection.id === connectionId)?.connection
  if (!connection || qqId(conversationId) !== conversationId) throw new Error('迁移需要当前宿主的连接 ID 和有效群号或好友 QQ 号')
  if (kind === 'private' && !config.privateChatEnabled) throw new Error('迁移好友会话前须启用目标宿主的 privateChat')
  const target: ConversationAddress = { account: connection.account, kind, id: conversationId }
  if (options.moveGroupTeaching && (kind !== 'group' || config.groupMemory.enabled !== true)) {
    throw new Error('群教学迁移只用于已启用 groupMemory 的群会话')
  }
  if (options.moveMessageArchive && config.history.enabled !== true) throw new Error('旧原文归档接续需要目标 history.enabled=true')
  const source = createAgentBindingConfig(path.resolve(options.sourceBindings), validateQqBindingAddress)
  const old = source()?.resolve(target)
  const binding = config.resolvePersona(target)?.binding
  if (!old || !binding || old.connectionId !== connectionId || agentBindingIdentity(old) !== agentBindingIdentity(binding)) {
    throw new Error('来源和目标必须显式绑定到同一 QQ 账号、会话、连接、角色及人设')
  }
  const sourceToken = agentBindingToken(old)
  const destinationToken = agentBindingToken(binding)
  const sourceConfigPath = path.resolve(options.sourceConfig ?? path.join(path.dirname(options.sourceBindings), 'message.yaml'))
  const sourceArchiveConfigRaw = options.moveMessageArchive
    ? readSourceConfigRaw(sourceConfigPath, options.sourceConfig === undefined) : undefined
  const sourceDataDir = path.resolve(options.sourceDataDir ?? path.join(path.dirname(sourceConfigPath), '..', 'data'))
  let sourceArchiveDir: string | undefined
  if (options.moveMessageArchive) {
    const document: unknown = sourceArchiveConfigRaw == null ? {} : YAML.parse(sourceArchiveConfigRaw)
    const settings = document && typeof document === 'object' && !Array.isArray(document) ? (document as Record<string, unknown>).pluginSettings : undefined
    const archive = settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as Record<string, unknown>).messageArchive : undefined
    if (archive !== undefined && (!archive || typeof archive !== 'object' || Array.isArray(archive))) throw new Error('旧原文归档配置无效')
    const directory = archive === undefined ? undefined : (archive as Record<string, unknown>).baseDir
    if (directory !== undefined && (typeof directory !== 'string' || !directory.trim() || /[\u0000-\u001f\u007f]/u.test(directory))) throw new Error('旧原文归档目录配置无效')
    sourceArchiveDir = options.sourceArchiveDir === undefined ? path.resolve(path.dirname(sourceConfigPath), '..', directory as string ?? 'data/message_archive')
      : path.resolve(options.sourceArchiveDir)
  }
  const words = createForbiddenWordGuard({ warn() {} })
  const redis = await connectAgentRedis(config.redisUrl)
  try {
    const report = await migrateStandaloneQqState({
      redis, instance: config.instance, binding, sourceBinding: old,
      sourceDataDir, apply, allowsReminders: config.simulation.enabled !== false,
      moveGroupTeaching: options.moveGroupTeaching === true,
      ...(sourceArchiveDir ? { archive: { sourceArchiveDir, history: config.history, allowsText: (text: string) => !words.findForbiddenWord(text, config.forbiddenWords) } } : {}),
      ...(deferredReminders === undefined ? {} : { deferredReminders }),
      isCurrent() {
        const from = source()?.resolve(target)
        const to = config.resolvePersona(target)?.binding
        return config.isConfigCurrent() && !!from && !!to && agentBindingToken(from) === sourceToken && agentBindingToken(to) === destinationToken &&
          JSON.stringify(deferredReminderSelections(options)) === deferredSelectionSnapshot &&
          (sourceArchiveConfigRaw === undefined || readSourceConfigRaw(sourceConfigPath, options.sourceConfig === undefined) === sourceArchiveConfigRaw)
      },
    })
    return { mode: apply ? 'applied' : 'preview', instance: config.instance, connectionId,
      ...(kind === 'group' ? { groupId: conversationId } : { friendId: conversationId }), ...report }
  } finally {
    await redis.close()
  }
}
