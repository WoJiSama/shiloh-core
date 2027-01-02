<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  NAlert,
  NAutoComplete,
  NButton,
  NCheckbox,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpin,
  NSwitch,
  NTag,
  type AutoCompleteOption
} from 'naive-ui'
import { WEB_SESSION_ID_PATTERN } from '../../../plugin-sdk/contracts/jarvisWeb'
import { publicError } from '../domains/resource'
import SaveBar from './SaveBar.vue'
import { confirmAction } from '../lib/confirmDialog'
import { usePluginLabels } from '../lib/pluginLabels'
import { useSafeMessage, useShilohText } from '../lib/shilohI18n'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import { ApiError } from '../lib/api'
import { fetchJarvisDevices } from '../lib/jarvisApi'
import {
  fetchJarvisPersonas,
  fetchMountedExtensions,
  testJarvisMobilePush,
  type CapabilityExtensionManifest,
  type JarvisMcpServerSetting,
  type JarvisPersonaBindingSettings,
  type JarvisPersonaOption,
  type JarvisSettingsData,
  type JarvisSettingsSnapshot,
  type MobilePushDeliveryReceipt,
  type QqGroupExtensionPolicy,
  type QqGroupParticipationMode,
  type QqKernelSettings
} from '../lib/preferencesApi'
import {
  fetchJarvisMcpServers,
  probeJarvisMcpServer,
  type McpKernelServerStatus
} from '../lib/memoryApi'
import type { GroupGovernanceRule, GroupGovernanceSettings } from '../lib/governanceApi'
import { quietHoursError, useJarvisSettingsStore } from '../lib/jarvisSettingsStore'
import { errorText, useOpsResource } from '../lib/operations'
import { workspace } from '../lib/workspace'
import { namedId, qqGroupName } from '../lib/workspaceNames'

type SettingsSection =
  | 'all'
  | 'personas'
  | 'qq'
  | 'mcp'
  | 'runtime'
  | 'governance'

const props = withDefaults(
  defineProps<{ section?: SettingsSection; layout?: 'stacked' | 'categorized' }>(),
  { section: 'all', layout: 'stacked' }
)
const emit = defineEmits<{ saved: [] }>()
const { s, fmt, isEn, locale } = useShilohText()
const toast = useSafeMessage()

const pageLabels = computed(() => isEn.value ? {
  deviceId: 'Device ID', devicePersona: 'Device persona', deviceHint: 'Choose a paired device or enter its ID',
  groupId: 'QQ group number', groupPersona: 'Group persona', groupHint: 'Choose a connected group or enter its QQ group number',
  sessionId: 'Session ID', sessionPersona: 'Session persona', sessionHint: 'Enter default or a web session ID',
  linkedPersona: 'Assigned persona', remove: 'Remove', removeBinding: 'Remove {binding} {number}',
  uniqueBinding: 'Enter a unique {label} for each binding.', invalidBinding: '{label} must start with a letter or number and can include periods, underscores, and hyphens.',
  missingPersona: 'Choose a persona for {id}.',
  qqMemorySync: 'Sync memories from the owner’s QQ direct messages', defaultParticipation: 'Default group participation',
  replyCooldown: 'Time between unsolicited replies (seconds)', wakeAliases: 'Name aliases (comma-separated)',
  replyHelp: 'Mentions, quoted replies, names at the start of a message and follow-ups get an immediate response. For a name elsewhere in a message, Hespera checks the recent conversation. Cooldowns and hourly limits apply only to unsolicited replies. When several go unanswered, Hespera slows down and favors reactions.',
  groupPolicy: 'Group policy {number}', groupNumber: 'Group number', enablePolicy: 'Enable group policy',
  groupParticipation: 'Group participation', sharedHistory: 'Share this group’s history across QQ accounts for the same persona',
  enabledExtensions: 'Enable extensions for this group', disabledExtensions: 'Disable extensions for this group',
  chooseExtensions: 'Choose extensions', removePolicy: 'Delete group policy',
  invalidCooldown: 'Enter a valid delay between unsolicited replies.', uniquePolicies: 'Enter a unique group number for each policy.',
  governanceEnabled: 'Enable event-driven group governance', governanceRule: 'Governance rule {number}',
  enableRule: 'Enable governance rule', dryRun: 'Dry run', dryRunHelp: 'Dry run records actions without muting members or recalling messages',
  joinVerification: 'Join verification', joinTimeout: 'Join verification timeout (seconds)',
  spamProtection: 'Flood protection', maximumMessages: 'Maximum messages per window', floodWindow: 'Flood detection window (seconds)',
  adProtection: 'Ad detection', keywords: 'Ad keywords (one per line)', keywordHint: 'Enter a phrase, exact: for a full match, or regex: for a limited pattern',
  exemptions: 'Flood and ad exemptions (one QQ account per line)', action: 'Moderation action', muteDuration: 'Mute duration (seconds)',
  removeRule: 'Delete rule', uniqueRules: 'Enter a unique group number for each governance rule.',
  requiredNumber: 'Enter a value for {label}.', numberRange: '{label} must be a whole number from {min} to {max}.',
} : {
  deviceId: '设备 ID', devicePersona: '设备绑定人设', deviceHint: '选择已配对设备，或输入设备 ID',
  groupId: 'QQ 群号', groupPersona: '群绑定人设', groupHint: '选择已接入群聊，或输入 QQ 群号',
  sessionId: '会话 ID', sessionPersona: '会话绑定人设', sessionHint: '例如 default 或工作台中的 web-… 会话 ID',
  linkedPersona: '绑定人设', remove: '移除', removeBinding: '移除{binding} {number}',
  uniqueBinding: '请为每条绑定填写唯一的{label}', invalidBinding: '{label}须以字母或数字开头，可包含点、下划线和连字符',
  missingPersona: '请为 {id} 选择人设',
  qqMemorySync: 'QQ 本人私聊记忆同步', defaultParticipation: '默认群聊参与模式',
  replyCooldown: '主动插话防刷屏冷却（秒）', wakeAliases: '唤醒别名（逗号分隔）',
  replyHelp: '@ 机器人、引用回复、句首叫名字或延续刚进行的对话均立即响应，不受冷却影响；名字在句中或句尾时会结合近期对话判断（如「咬咬 Hespera」）。防刷屏冷却与每小时上限仅限制无人点名时的主动插话，连续插话无人接茬时会自动收紧节奏并优先用表情表态。',
  groupPolicy: '群策略 {number}', groupNumber: '群号', enablePolicy: '启用群策略',
  groupParticipation: '群参与模式', sharedHistory: '同一角色跨 QQ 账号共享本群对话历史',
  enabledExtensions: '为本群启用的扩展', disabledExtensions: '为本群停用的扩展',
  chooseExtensions: '选择扩展包', removePolicy: '删除群策略',
  invalidCooldown: '请填写有效的主动插话防刷屏冷却', uniquePolicies: '请为每条群策略填写唯一的群号',
  governanceEnabled: '启用事件驱动群治理', governanceRule: '群治理规则 {number}',
  enableRule: '启用群治理规则', dryRun: '安全演练模式', dryRunHelp: '安全演练模式（仅记录审计日志，不执行禁言/撤回）',
  joinVerification: '入群验证', joinTimeout: '入群验证超时（秒）',
  spamProtection: '刷屏防护', maximumMessages: '窗口内最多消息数', floodWindow: '刷屏统计窗口（秒）',
  adProtection: '广告拦截', keywords: '广告关键词（每行一个）', keywordHint: '普通包含匹配、exact:整句 或 regex:受限正则',
  exemptions: '刷屏和广告白名单（每行一个 QQ 号）', action: '处置模式', muteDuration: '禁言时长（秒）',
  removeRule: '删除规则', uniqueRules: '请为每条群治理规则填写唯一的群号',
  requiredNumber: '请填写{label}', numberRange: '{label}须为 {min} 到 {max} 的整数',
})

class SettingsFieldError extends Error {}
function workbenchSectionError(cause: unknown) {
  return isEn.value && props.section !== 'all' && props.section !== 'runtime' && props.section !== 'mcp' && !(cause instanceof SettingsFieldError)
    ? publicError(locale.value, cause)
    : errorText(cause)
}

const runtimeCategories = computed(() => [
  { value: 'schedule' as const, label: s.value.settings.catSchedule },
  { value: 'voice' as const, label: s.value.settings.catVoice },
  { value: 'push' as const, label: s.value.settings.catPush }
])
type RuntimeCategory = 'schedule' | 'voice' | 'push'
const runtimeCategory = ref<RuntimeCategory>('schedule')
const categorized = computed(() => props.section === 'runtime' && props.layout === 'categorized')

function showsSection(section: Exclude<SettingsSection, 'all'>) {
  return props.section === 'all' || props.section === section
}

function showsRuntime(category: RuntimeCategory) {
  return showsSection('runtime') && (!categorized.value || runtimeCategory.value === category)
}

type Editable<T> = { -readonly [K in keyof T]: T[K] }
type NumberFields<T> = { -readonly [K in keyof T]: T[K] extends number ? T[K] | null : T[K] }
type ChannelDraft = Editable<JarvisSettingsData['pushChannels'][number]> & { rowKey: number }
type GroupPolicyDraft = Omit<
  Editable<QqGroupExtensionPolicy>,
  'enabledExtensions' | 'disabledExtensions'
> & {
  rowKey: number
  enabledExtensions?: string[]
  disabledExtensions?: string[]
}
type QqKernelDraft = Omit<Editable<QqKernelSettings>, 'groupCooldownMs' | 'groupPolicies'> & {
  groupCooldownSeconds: number | null
  wakeAliasesText: string
  groupPolicies: GroupPolicyDraft[]
}
type McpServerDraft = Omit<Editable<JarvisMcpServerSetting>, 'args' | 'envNames'> & {
  rowKey: number
  argsText: string
  envNamesText: string
}
type GovernanceRuleDraft = NumberFields<GroupGovernanceRule> & {
  rowKey: number
  adKeywordsText: string
  whitelistUserIdsText: string
}

type PersonaBindingRow = { rowKey: number; targetId: string; personaId: string }
type PersonaBindingKind = 'devicePersonas' | 'groupPersonas' | 'sessionPersonas'

interface SettingsDraft {
  doNotDisturb: boolean
  memoryEnabled: boolean
  memoryIdleMinutes: number | null
  quietHours: NumberFields<JarvisSettingsData['quietHours']>
  voice: Omit<Editable<JarvisSettingsData['voice']>, 'wakeWords'> & { wakeWords: string }
  pushChannels: ChannelDraft[]
  personaBindings: {
    defaultPersonaId: string
    devicePersonas: PersonaBindingRow[]
    groupPersonas: PersonaBindingRow[]
    sessionPersonas: PersonaBindingRow[]
  }
  qqOwnerMemorySync: boolean
  qqKernel: QqKernelDraft
  mcpServers: McpServerDraft[]
  groupGovernance: { enabled: boolean; rules: GovernanceRuleDraft[] }
}

const defaultGovernanceRule: GroupGovernanceRule = {
  groupId: '',
  enabled: true,
  dryRun: true,
  joinVerificationEnabled: false,
  joinTimeoutSeconds: 180,
  burstEnabled: false,
  burstMaxMessages: 6,
  burstWindowSeconds: 10,
  adGuardEnabled: false,
  adKeywords: [],
  actionMode: 'warn',
  muteDurationSeconds: 600
}
const governanceActionOptions = computed((): { value: GroupGovernanceRule['actionMode']; label: string }[] => [
  { value: 'warn', label: s.value.settings.govActionWarn },
  { value: 'mute', label: s.value.settings.govActionMute },
  { value: 'kick', label: s.value.settings.govActionKick }
])

const bindingSections = computed(() => [
  {
    kind: 'devicePersonas' as const,
    title: s.value.settings.bindDevicesTitle,
    add: s.value.settings.bindDevicesAdd,
    target: pageLabels.value.deviceId,
    persona: pageLabels.value.devicePersona,
    placeholder: pageLabels.value.deviceHint,
    empty: s.value.settings.bindDevicesEmpty
  },
  {
    kind: 'groupPersonas' as const,
    title: s.value.settings.bindGroupsTitle,
    add: s.value.settings.bindGroupsAdd,
    target: pageLabels.value.groupId,
    persona: pageLabels.value.groupPersona,
    placeholder: pageLabels.value.groupHint,
    empty: s.value.settings.bindGroupsEmpty
  },
  {
    kind: 'sessionPersonas' as const,
    title: s.value.settings.bindSessionsTitle,
    add: s.value.settings.bindSessionsAdd,
    target: pageLabels.value.sessionId,
    persona: pageLabels.value.sessionPersona,
    placeholder: pageLabels.value.sessionHint,
    empty: s.value.settings.bindSessionsEmpty
  }
])

const defaultQqKernel: QqKernelSettings = {
  enabled: true,
  ownerPrivateEnabled: true,
  groupChatEnabled: true,
  defaultGroupParticipation: 'lightweight_natural',
  groupCooldownMs: 45000,
  wakeAliases: ['Hespera'],
  defaultGroupExtensions: ['qq-media-relay', 'qq-dice'],
  groupPolicies: []
}
const qqKernelToggles = computed(() => [
  { key: 'enabled' as const, label: s.value.settings.qqToggleEnabled },
  { key: 'ownerPrivateEnabled' as const, label: s.value.settings.qqToggleOwnerPrivate },
  { key: 'groupChatEnabled' as const, label: s.value.settings.qqToggleGroupChat }
])
const groupParticipationOptions = computed((): { value: QqGroupParticipationMode; label: string }[] => [
  { value: 'lightweight_natural', label: s.value.settings.qqModeNatural },
  { value: 'addressed_only', label: s.value.settings.qqModeAddressed }
])
const { capabilityName, riskLabel } = usePluginLabels()
const riskTagTypes = {
  L0_READ: 'info',
  L1_SAFE_WRITE: 'warning',
  L2_CONFIRM_REQUIRED: 'error'
} as const
const mcpTransportOptions = computed(() =>
  (['http', 'sse', 'stdio'] as const).map((value) => ({
    value,
    label: s.value.settings.transportLabels[value]
  }))
)
const mcpRiskOptions = computed(() => Object.keys(riskTagTypes).map((value) => ({ value, label: riskLabel(value) })))
const mcpTrustLabels = computed(() => ({
  owner: s.value.settings.mcpTrustOwner,
  public: s.value.settings.mcpTrustPublic
}))
const mcpTrustOptions = computed(() => Object.entries(mcpTrustLabels.value).map(([value, label]) => ({ value, label })))
const mcpStates = computed(() => ({
  ready: { label: s.value.settings.mcpStateReady, type: 'success' as const },
  connecting: { label: s.value.settings.mcpStateConnecting, type: 'info' as const },
  retrying: { label: s.value.settings.mcpStateRetrying, type: 'warning' as const },
  unavailable: { label: s.value.settings.mcpStateUnavailable, type: 'error' as const },
  disabled: { label: s.value.settings.mcpStateDisabled, type: 'default' as const }
}))
const channelKinds: ChannelDraft['channel'][] = [
  'webhook',
  'bark',
  'ntfy',
  'apns',
  'fcm',
  'web_push'
]
const channelOptions = channelKinds.map((value) => ({ value, label: value }))

const draft = ref<SettingsDraft>()
const settingsSnapshot = shallowRef<JarvisSettingsSnapshot>()
const store = useJarvisSettingsStore()
const { loading, snapshot: liveSnapshot } = store
const baseline = ref('')
const dirty = computed(() => !!draft.value && JSON.stringify(draft.value) !== baseline.value)
const dirtyCount = computed(() => {
  if (!draft.value || !baseline.value) return 0
  try {
    const base = JSON.parse(baseline.value) as Record<string, unknown>
    const current = draft.value as unknown as Record<string, unknown>
    return Object.keys(current).filter(
      (key) => JSON.stringify(current[key]) !== JSON.stringify(base[key])
    ).length
  } catch {
    return dirty.value ? 1 : 0
  }
})
useUnsavedGuard(() => dirty.value)
const quietWarning = computed(() => {
  const hours = draft.value?.quietHours
  return hours && showsSection('runtime') ? quietHoursError(hours) : ''
})
watch(dirty, (changed) => {
  if (changed) saved.value = false
})
watch(liveSnapshot, (snapshot) => {
  if (snapshot && !dirty.value && !conflict.value) applySnapshot(snapshot)
})
const saving = ref(false)
const testingPush = ref(false)
const busy = computed(() => loading.value || saving.value || testingPush.value)
const conflict = ref(false)
const problem = ref('')
const saved = ref(false)
const pushReceipts = shallowRef<readonly MobilePushDeliveryReceipt[]>()
const pushError = ref('')
const mountedExtensions = shallowRef<CapabilityExtensionManifest[]>([])
const extensionsError = ref('')
const extensionIds = computed(() => mountedExtensions.value.map(({ id }) => id))
const defaultExtensionIds = computed(() => new Set(draft.value?.qqKernel.defaultGroupExtensions))
const extensionOptions = computed(() =>
  mountedExtensions.value.map(({ id, name }) => ({ value: id, label: name }))
)
const availablePersonas = shallowRef<readonly JarvisPersonaOption[]>([
  { id: 'default', name: 'Hespera' }
])
const knownDevices = useOpsResource((signal) =>
  showsSection('personas') ? fetchJarvisDevices({ signal }) : Promise.resolve([])
)
const groupIds = computed(() => {
  const ids = new Set<string>()
  for (const agent of workspace.data.value?.agents ?? []) {
    for (const {
      binding: { target }
    } of agent.conversations) {
      if (target.kind === 'group' && target.account.platform === 'qq') ids.add(target.id)
    }
  }
  return [...ids]
})
const deviceOptions = computed(() =>
  (knownDevices.data.value ?? []).map(({ deviceId, name }) => ({
    value: deviceId,
    label: deviceId,
    displayLabel: namedId(deviceId, name)
  }))
)
const groupOptions = computed(() =>
  groupIds.value.map((id) => ({ value: id, label: id, displayLabel: namedId(id, qqGroupName(id)) }))
)
function targetOptions(kind: 'devicePersonas' | 'groupPersonas', value: string) {
  const query = value.trim().toLocaleLowerCase()
  const options = kind === 'devicePersonas' ? deviceOptions.value : groupOptions.value
  return options.filter(({ displayLabel }) => displayLabel.toLocaleLowerCase().includes(query))
}
function renderTargetLabel(option: AutoCompleteOption) {
  return String(option.displayLabel ?? option.label)
}
const personaSelectOptions = computed(() => {
  const map = new Map<string, string>()
  for (const item of availablePersonas.value) map.set(item.id, `${item.name} (${item.id})`)
  const bindings = draft.value?.personaBindings
  if (bindings) {
    if (bindings.defaultPersonaId && !map.has(bindings.defaultPersonaId)) {
      map.set(bindings.defaultPersonaId, bindings.defaultPersonaId)
    }
    for (const row of [
      ...bindings.devicePersonas,
      ...bindings.groupPersonas,
      ...bindings.sessionPersonas
    ]) {
      if (row.personaId && !map.has(row.personaId)) map.set(row.personaId, row.personaId)
    }
  }
  return Array.from(map, ([value, label]) => ({ value, label }))
})
const loadingExtensions = ref(false)
const mcpStatuses = shallowRef<readonly McpKernelServerStatus[]>()
const mcpStatusError = ref('')
const loadingMcpServers = ref(false)
const probingMcpServer = ref<string>()
let extensionsController: AbortController | undefined
let personasController: AbortController | undefined
let mcpController: AbortController | undefined
let includeQqKernel = false
let includePhase8 = false
let includePersonaBindings = false
let nextRowKey = 0
let leaving = false

watch(
  () => draft.value?.qqKernel,
  () => {
    includeQqKernel = true
  },
  { deep: true, flush: 'sync' }
)
watch(
  () => draft.value?.mcpServers,
  () => {
    includePhase8 = true
  },
  { deep: true, flush: 'sync' }
)
watch(
  () => draft.value?.personaBindings,
  () => {
    includePersonaBindings = true
  },
  { deep: true, flush: 'sync' }
)

function applySnapshot(snapshot: JarvisSettingsSnapshot) {
  const { groupCooldownMs, ...qqKernel } = snapshot.qqKernel ?? defaultQqKernel
  settingsSnapshot.value = snapshot
  draft.value = {
    doNotDisturb: snapshot.doNotDisturb ?? false,
    memoryEnabled: snapshot.memoryConsolidation?.enabled ?? true,
    memoryIdleMinutes: (snapshot.memoryConsolidation?.idleThresholdMs ?? 600000) / 60000,
    quietHours: { ...snapshot.quietHours },
    voice: { ...snapshot.voice, wakeWords: snapshot.voice.wakeWords.join('\n') },
    pushChannels: snapshot.pushChannels.map((channel) => ({ ...channel, rowKey: ++nextRowKey })),
    personaBindings: {
      defaultPersonaId: snapshot.personaBindings?.defaultPersonaId ?? 'default',
      devicePersonas: Object.entries(snapshot.personaBindings?.devicePersonas ?? {}).map(
        ([targetId, personaId]) => ({ rowKey: ++nextRowKey, targetId, personaId })
      ),
      groupPersonas: Object.entries(snapshot.personaBindings?.groupPersonas ?? {}).map(
        ([targetId, personaId]) => ({ rowKey: ++nextRowKey, targetId, personaId })
      ),
      sessionPersonas: Object.entries(snapshot.personaBindings?.sessionPersonas ?? {}).map(
        ([targetId, personaId]) => ({ rowKey: ++nextRowKey, targetId, personaId })
      )
    },
    qqOwnerMemorySync: snapshot.qqOwnerMemorySync,
    qqKernel: {
      ...qqKernel,
      groupCooldownSeconds: groupCooldownMs / 1000,
      wakeAliasesText: qqKernel.wakeAliases.join(', '),
      groupPolicies: qqKernel.groupPolicies.map((policy) => ({
        ...policy,
        rowKey: ++nextRowKey,
        enabledExtensions: policy.enabledExtensions && [...policy.enabledExtensions],
        disabledExtensions: policy.disabledExtensions && [...policy.disabledExtensions]
      }))
    },
    mcpServers: (snapshot.mcpServers ?? []).map(({ args, envNames, ...server }) => ({
      ...server,
      rowKey: ++nextRowKey,
      argsText: (args ?? [])
        .map((arg) => (arg && !/[\s"]/u.test(arg) ? arg : `"${arg.replace(/["\\]/gu, '\\$&')}"`))
        .join('\n'),
      envNamesText: (envNames ?? []).join(', ')
    })),
    groupGovernance: {
      enabled: snapshot.groupGovernance?.enabled ?? false,
      rules: (snapshot.groupGovernance?.rules ?? []).map(governanceRuleDraft)
    }
  }
  baseline.value = JSON.stringify(draft.value)
  includeQqKernel = snapshot.qqKernel !== undefined
  includePhase8 = snapshot.mcpServers !== undefined
  includePersonaBindings = snapshot.personaBindings !== undefined
}

function governanceRuleDraft(rule: GroupGovernanceRule): GovernanceRuleDraft {
  return {
    ...rule, rowKey: ++nextRowKey, adKeywordsText: rule.adKeywords.join('\n'),
    whitelistUserIdsText: (rule.whitelistUserIds ?? []).join('\n')
  }
}

function addGovernanceRule() {
  draft.value?.groupGovernance.rules.push(governanceRuleDraft(defaultGovernanceRule))
}

async function removeGovernanceRule(index: number) {
  const rule = draft.value?.groupGovernance.rules[index]
  if (!rule) return
  const confirmed = await confirmAction({
    title: s.value.settings.deleteRuleTitle,
    message: fmt(s.value.settings.deleteRuleMsg, { id: rule.groupId || `#${index + 1}` }),
    confirmText: s.value.common.delete,
    cancelText: s.value.common.cancel,
    danger: true
  })
  if (confirmed) draft.value?.groupGovernance.rules.splice(index, 1)
}

async function removeGroupPolicy(index: number) {
  const policy = draft.value?.qqKernel.groupPolicies[index]
  if (!policy) return
  const confirmed = await confirmAction({
    title: s.value.settings.deletePolicyTitle,
    message: fmt(s.value.settings.deletePolicyMsg, { id: policy.groupId || `#${index + 1}` }),
    confirmText: s.value.common.delete,
    cancelText: s.value.common.cancel,
    danger: true
  })
  if (confirmed) draft.value?.qqKernel.groupPolicies.splice(index, 1)
}

async function removeChannel(index: number) {
  const channel = draft.value?.pushChannels[index]
  if (!channel) return
  const confirmed = await confirmAction({
    title: s.value.settings.deleteChannelTitle,
    message: fmt(s.value.settings.deleteChannelMsg, {
      name: channel.name || channel.id || `#${index + 1}`
    }),
    confirmText: s.value.common.delete,
    cancelText: s.value.common.cancel,
    danger: true
  })
  if (confirmed) draft.value?.pushChannels.splice(index, 1)
}

async function removeMcpServer(index: number) {
  const server = draft.value?.mcpServers[index]
  if (!server) return
  const confirmed = await confirmAction({
    title: s.value.settings.deleteMcpTitle,
    message: fmt(s.value.settings.deleteMcpMsg, {
      name: server.name || `#${index + 1}`
    }),
    confirmText: s.value.common.delete,
    cancelText: s.value.common.cancel,
    danger: true
  })
  if (confirmed) draft.value?.mcpServers.splice(index, 1)
}

function discardDraft() {
  if (settingsSnapshot.value) {
    applySnapshot(settingsSnapshot.value)
    problem.value = ''
    saved.value = false
  }
}

async function reloadWithConfirm() {
  if (dirty.value || conflict.value) {
    const confirmed = await confirmAction({
      title: s.value.common.unsavedConfirmTitle,
      message: s.value.common.unsavedConfirmMessage,
      confirmText: s.value.common.unsavedConfirmOk,
      cancelText: s.value.common.cancel,
      danger: true
    })
    if (!confirmed) return
  }
  await load(true)
}

function addPersonaBindingRow(kind: PersonaBindingKind) {
  const bindings = draft.value?.personaBindings
  if (!bindings) return
  bindings[kind].push({
    rowKey: ++nextRowKey,
    targetId: '',
    personaId: bindings.defaultPersonaId || 'default'
  })
}

function personaBindingsFrom(
  bindings: SettingsDraft['personaBindings']
): JarvisPersonaBindingSettings {
  function bindingMap(kind: PersonaBindingKind, label: string) {
    const rows = new Map<string, string>()
    for (const row of bindings[kind]) {
      const id = row.targetId.trim()
      const personaId = row.personaId.trim()
      if (!id || rows.has(id)) throw new SettingsFieldError(fmt(pageLabels.value.uniqueBinding, { label }))
      const validId =
        kind === 'sessionPersonas'
          ? WEB_SESSION_ID_PATTERN.test(id)
          : kind === 'groupPersonas' || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(id)
      if (!validId) {
        throw new SettingsFieldError(fmt(pageLabels.value.invalidBinding, { label }))
      }
      if (!personaId) throw new SettingsFieldError(fmt(pageLabels.value.missingPersona, { id }))
      rows.set(id, personaId)
    }
    return Object.fromEntries(rows)
  }
  return {
    defaultPersonaId: bindings.defaultPersonaId.trim() || 'default',
    devicePersonas: bindingMap('devicePersonas', pageLabels.value.deviceId),
    groupPersonas: bindingMap('groupPersonas', pageLabels.value.groupId),
    sessionPersonas: bindingMap('sessionPersonas', pageLabels.value.sessionId)
  }
}

function setDefaultGroupExtensions(ids: readonly string[], enabled: boolean) {
  const qqKernel = draft.value?.qqKernel
  if (!qqKernel) return
  const current = qqKernel.defaultGroupExtensions
  qqKernel.defaultGroupExtensions = enabled
    ? [...new Set([...current, ...ids])]
    : current.filter((id) => !ids.includes(id))
}

function addGroupPolicy() {
  const qqKernel = draft.value?.qqKernel
  if (!qqKernel) return
  qqKernel.groupPolicies.push({
    rowKey: ++nextRowKey,
    groupId: '',
    enabled: true,
    participationMode: qqKernel.defaultGroupParticipation
  })
}

function setGroupExtensionOverride(
  policy: GroupPolicyDraft,
  field: 'enabledExtensions' | 'disabledExtensions',
  ids: string[]
) {
  policy[field] = ids.length ? ids : undefined
  const oppositeField = field === 'enabledExtensions' ? 'disabledExtensions' : 'enabledExtensions'
  const oppositeIds = policy[oppositeField]
  if (oppositeIds?.some((id) => ids.includes(id))) {
    const remaining = oppositeIds.filter((id) => !ids.includes(id))
    policy[oppositeField] = remaining.length ? remaining : undefined
  }
}

function addChannel() {
  draft.value?.pushChannels.push({
    rowKey: ++nextRowKey,
    id: '',
    name: '',
    channel: 'webhook',
    targetId: '',
    url: '',
    enabled: true
  })
}

function addMcpServer() {
  draft.value?.mcpServers.push({
    rowKey: ++nextRowKey,
    name: '',
    enabled: false,
    transport: 'http',
    argsText: '',
    envNamesText: '',
    trustDomain: 'owner',
    defaultRiskTier: 'L2_CONFIRM_REQUIRED'
  })
}

function numberField(value: number | null, label: string) {
  if (value === null || !Number.isFinite(value)) throw new SettingsFieldError(fmt(pageLabels.value.requiredNumber, { label }))
  return value
}

function envName(value: string | undefined, label: string) {
  const name = value?.trim()
  if (name && !/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`${label}需要填写环境变量名`)
  return name || undefined
}

function endpoint(value: string, label: string) {
  const url = value.trim()
  try {
    const parsed = new URL(url)
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password)
      return url
  } catch {
    // A missing or malformed URL uses the same field message.
  }
  throw new Error(`${label}需要填写 HTTP 或 HTTPS 地址，凭据使用环境变量`)
}

function boundedInteger(value: number | null, min: number, max: number, label: string) {
  const number = numberField(value, label)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new SettingsFieldError(fmt(pageLabels.value.numberRange, { label, min, max }))
  }
  return number
}

function groupGovernanceFrom(settings: SettingsDraft['groupGovernance']): GroupGovernanceSettings {
  const ids = new Set<string>()
  return {
    enabled: settings.enabled,
    rules: settings.rules.map(({ rowKey, groupId, adKeywordsText, whitelistUserIdsText, ...rule }) => {
      const id = groupId.trim()
      if (!id || ids.has(id)) throw new SettingsFieldError(pageLabels.value.uniqueRules)
      ids.add(id)
      return {
        ...rule,
        groupId: id,
        joinTimeoutSeconds: boundedInteger(rule.joinTimeoutSeconds, 30, 1800, pageLabels.value.joinTimeout),
        burstMaxMessages: boundedInteger(rule.burstMaxMessages, 3, 30, pageLabels.value.maximumMessages),
        burstWindowSeconds: boundedInteger(rule.burstWindowSeconds, 3, 120, pageLabels.value.floodWindow),
        muteDurationSeconds: boundedInteger(rule.muteDurationSeconds, 60, 86400, pageLabels.value.muteDuration),
        adKeywords: adKeywordsText.split(/\r?\n/u).map((keyword) => keyword.trim()).filter(Boolean),
        ...(!whitelistUserIdsText.trim() && rule.whitelistUserIds === undefined ? {} : {
          whitelistUserIds: whitelistUserIdsText.split(/\r?\n/u).map((id) => id.trim()).filter(Boolean)
        })
      }
    })
  }
}

function mcpEnvName(name: string) {
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(name)) {
    throw new Error('MCP 凭据请填写大写环境变量名，例如 MCP_GITHUB_TOKEN')
  }
  return name
}

function mcpServersFrom(servers: McpServerDraft[]): JarvisMcpServerSetting[] {
  const names = new Set<string>()
  return servers.map((server) => {
    const {
      rowKey,
      name,
      baseUrl,
      authHeaderName,
      authTokenEnv,
      command,
      cwd,
      argsText,
      envNamesText,
      ...settings
    } = server
    const serverName = name.trim()
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/u.test(serverName) || names.has(serverName)) {
      throw new Error('MCP 服务名称须唯一，以字母或下划线开头，可包含数字和连字符，最多 40 个字符')
    }
    names.add(serverName)
    if (settings.transport === 'stdio') {
      if (!command?.trim()) throw new Error('请填写 MCP 启动命令')
      const args = Array.from(
        argsText.matchAll(/"((?:[^"\\]|\\.)*)"(?=\s|$)|\S+/gu),
        ([arg, quoted]) => (quoted === undefined ? arg : quoted.replace(/\\(["\\])/gu, '$1'))
      )
      const envNames = [
        ...new Set(
          envNamesText
            .split(/[,，]/u)
            .map((value) => value.trim())
            .filter(Boolean)
        )
      ].map(mcpEnvName)
      return {
        ...settings,
        name: serverName,
        command: command.trim(),
        cwd,
        args: args.length ? args : undefined,
        envNames: envNames.length ? envNames : undefined
      }
    }
    const url = endpoint(baseUrl ?? '', 'MCP 服务地址')
    if (url.includes('#')) throw new Error('请移除 MCP 服务地址中的片段标识')
    const tokenEnv = authTokenEnv?.trim()
    return {
      ...settings,
      name: serverName,
      baseUrl: url,
      authHeaderName: authHeaderName?.trim() || undefined,
      authTokenEnv: tokenEnv ? mcpEnvName(tokenEnv) : undefined
    }
  })
}

function qqKernelFrom(form: QqKernelDraft): QqKernelSettings {
  const { groupCooldownSeconds, wakeAliasesText, groupPolicies, ...settings } = form
  const groupCooldownMs = Math.round(numberField(groupCooldownSeconds, pageLabels.value.replyCooldown) * 1000)
  if (!Number.isSafeInteger(groupCooldownMs) || groupCooldownMs < 0) {
    throw new SettingsFieldError(pageLabels.value.invalidCooldown)
  }
  const groupIds = new Set<string>()
  return {
    ...settings,
    groupCooldownMs,
    wakeAliases:
      wakeAliasesText === settings.wakeAliases.join(', ')
        ? settings.wakeAliases
        : wakeAliasesText
            .split(/[,，]/u)
            .map((alias) => alias.trim())
            .filter(Boolean),
    groupPolicies: groupPolicies.map(({ rowKey, groupId, ...policy }) => {
      const id = groupId.trim()
      if (!id || groupIds.has(id)) throw new SettingsFieldError(pageLabels.value.uniquePolicies)
      groupIds.add(id)
      return { ...policy, groupId: id }
    })
  }
}

function runtimeSettingsFrom(form: SettingsDraft) {
  const { doNotDisturb, quietHours, voice, pushChannels } = form
  const sleepFrom = boundedInteger(quietHours.sleepFrom, 0, 23, '起始小时')
  const sleepTo = boundedInteger(quietHours.sleepTo, 0, 23, '结束小时')
  const channelIds = new Set<string>()
  return {
    doNotDisturb,
    quietHours: {
      enabled: quietHours.enabled,
      sleepFrom,
      sleepTo,
      timezoneOffsetHours: numberField(quietHours.timezoneOffsetHours, '时区偏移')
    },
    voice: {
      enabled: voice.enabled,
      apiUrl: voice.apiUrl?.trim() ? endpoint(voice.apiUrl, '语音接口') : undefined,
      apiKeyEnv: envName(voice.apiKeyEnv, '语音密钥'),
      asrModel: voice.asrModel?.trim() || undefined,
      ttsModel: voice.ttsModel?.trim() || undefined,
      ttsVoice: voice.ttsVoice?.trim() || undefined,
      ttsFormat: voice.ttsFormat,
      wakeWords: voice.wakeWords
        .split('\n')
        .map((word) => word.trim())
        .filter(Boolean),
      requireWakeWord: voice.requireWakeWord,
      bargeInEnabled: voice.bargeInEnabled
    },
    pushChannels: pushChannels.map((item) => {
      const id = item.id.trim()
      const name = item.name.trim()
      if (!id || channelIds.has(id)) throw new Error('请为每个推送渠道填写唯一的 ID')
      if (!name) throw new Error('请填写推送渠道名称')
      channelIds.add(id)
      return {
        id,
        name,
        channel: item.channel,
        targetId: item.targetId || id,
        url: endpoint(item.url, '推送渠道'),
        headerName: item.headerName,
        tokenEnv: envName(item.tokenEnv, '推送 Token'),
        enabled: item.enabled
      }
    })
  }
}

function settingsFromDraft(
  form: SettingsDraft,
  snapshot: JarvisSettingsSnapshot
): JarvisSettingsData {
  const { schema, version, updatedAt, ...settings } = snapshot
  return {
    ...settings,
    ...(showsSection('runtime') ? runtimeSettingsFrom(form) : {}),
    ...(showsSection('runtime') && (snapshot.memoryConsolidation || !form.memoryEnabled || form.memoryIdleMinutes !== 10)
      ? { memoryConsolidation: {
          ...(snapshot.memoryConsolidation ?? {
            minMessagesToConsolidate: 6, maxMessagesPerPass: 40, extractFacts: true,
            updateRollingSummary: true, embedNewMemories: true
          }),
          enabled: form.memoryEnabled,
          idleThresholdMs: boundedInteger(
            Math.round(numberField(form.memoryIdleMinutes, '整理前空闲时间') * 60000),
            60000, 86400000, '整理前空闲时间（毫秒）'
          )
        } }
      : {}),
    ...(showsSection('personas') && includePersonaBindings
      ? { personaBindings: personaBindingsFrom(form.personaBindings) }
      : {}),
    ...(showsSection('qq') ? { qqOwnerMemorySync: form.qqOwnerMemorySync } : {}),
    ...(showsSection('qq') && includeQqKernel ? { qqKernel: qqKernelFrom(form.qqKernel) } : {}),
    ...(showsSection('mcp') && includePhase8
      ? { mcpServers: mcpServersFrom(form.mcpServers) }
      : {}),
    ...(showsSection('governance') &&
    (snapshot.groupGovernance ||
      props.section === 'governance' ||
      form.groupGovernance.enabled ||
      form.groupGovernance.rules.length)
      ? { groupGovernance: groupGovernanceFrom(form.groupGovernance) }
      : {})
  }
}

async function loadMountedExtensions() {
  if (extensionsController) return
  const controller = new AbortController()
  extensionsController = controller
  loadingExtensions.value = true
  extensionsError.value = ''
  try {
    const { available, extensions } = await fetchMountedExtensions({ signal: controller.signal })
    if (!controller.signal.aborted) mountedExtensions.value = available ? extensions : []
  } catch (cause) {
    if (!controller.signal.aborted) {
      mountedExtensions.value = []
      if (!(cause instanceof ApiError && cause.status === 404)) {
        extensionsError.value = fmt(s.value.settings.extensionsLoadError, { error: workbenchSectionError(cause) })
      }
    }
  } finally {
    extensionsController = undefined
    loadingExtensions.value = false
  }
}

async function loadPersonas() {
  personasController?.abort()
  const controller = new AbortController()
  personasController = controller
  try {
    const { available, personas } = await fetchJarvisPersonas({ signal: controller.signal })
    if (!controller.signal.aborted && available && personas.length) {
      availablePersonas.value = personas
    }
  } catch {
    // Keep fallback default persona option if catalog is unavailable.
  } finally {
    if (personasController === controller) personasController = undefined
  }
}

defineExpose({ refreshPersonas: loadPersonas })

async function loadMcpServers() {
  mcpController?.abort()
  const controller = new AbortController()
  mcpController = controller
  loadingMcpServers.value = true
  mcpStatusError.value = ''
  try {
    const { servers } = await fetchJarvisMcpServers({ signal: controller.signal })
    if (!controller.signal.aborted) mcpStatuses.value = servers
  } catch (cause) {
    if (!controller.signal.aborted) mcpStatusError.value = errorText(cause)
  } finally {
    if (mcpController === controller) {
      mcpController = undefined
      loadingMcpServers.value = false
    }
  }
}

async function probeMcpServer(name: string) {
  if (probingMcpServer.value || loadingMcpServers.value) return
  probingMcpServer.value = name
  mcpStatusError.value = ''
  try {
    await probeJarvisMcpServer(name)
    if (!leaving) await loadMcpServers()
  } catch (cause) {
    if (!leaving) mcpStatusError.value = errorText(cause)
  } finally {
    probingMcpServer.value = undefined
  }
}

async function load(force = false) {
  if (saving.value || testingPush.value) return
  saved.value = false
  problem.value = ''
  try {
    const snapshot = await store.load(force)
    if (leaving) return
    if (force || settingsSnapshot.value !== snapshot) applySnapshot(snapshot)
    conflict.value = false
    if (showsSection('qq') && (snapshot.qqKernel || props.section === 'qq')) {
      void loadMountedExtensions()
    }
    if (showsSection('personas') && (snapshot.personaBindings || props.section === 'personas')) {
      void loadPersonas()
    }
    if (showsSection('mcp') && (snapshot.mcpServers || props.section === 'mcp')) {
      void loadMcpServers()
    }
  } catch (cause) {
    if (!leaving) problem.value = workbenchSectionError(cause)
  }
}

async function save() {
  const current = settingsSnapshot.value
  if (!current || !draft.value || busy.value || conflict.value || quietWarning.value) return
  saving.value = true
  saved.value = false
  problem.value = ''
  try {
    const snapshot = await store.save(settingsFromDraft(draft.value, current), current)
    if (leaving) return
    applySnapshot(snapshot)
    saved.value = true
    toast.success(s.value.settings.savedHint)
    emit('saved')
    if (showsSection('mcp') && (snapshot.mcpServers || props.section === 'mcp')) {
      void loadMcpServers()
    }
  } catch (cause) {
    if (leaving) return
    if (
      cause instanceof ApiError &&
      (cause.status === 409 || cause.details.error === 'version_conflict')
    ) {
      conflict.value = true
    } else {
      problem.value = workbenchSectionError(cause)
    }
  } finally {
    saving.value = false
  }
}

async function sendTestPush() {
  if (busy.value) return
  pushReceipts.value = undefined
  if (dirty.value) {
    pushError.value = s.value.settings.dirtyPushHint
    return
  }
  testingPush.value = true
  pushError.value = ''
  try {
    const receipts = await testJarvisMobilePush({
      title: s.value.settings.testPushTitle,
      body: s.value.settings.testPushBody,
      severity: 'info'
    })
    if (!leaving) pushReceipts.value = receipts
  } catch (cause) {
    if (!leaving) pushError.value = errorText(cause)
  } finally {
    testingPush.value = false
  }
}

function receiptStatus(receipt: MobilePushDeliveryReceipt) {
  if (receipt.delivered) return '已送达'
  if (receipt.deferredForQuietHours) return '安静时段内已延后'
  if (receipt.deduplicated) return '重复推送已跳过'
  return receipt.error || '发送失败'
}

onMounted(() => void load())
onBeforeUnmount(() => {
  leaving = true
  extensionsController?.abort()
  personasController?.abort()
  mcpController?.abort()
})
</script>

<template>
  <NForm
    class="jarvis-settings"
    :class="{ 'workbench-settings': section === 'personas' || section === 'qq' || section === 'governance' }"
    size="small"
    :show-feedback="false"
    :disabled="busy"
    @submit.prevent="save"
  >
    <slot
      name="summary"
      :bindings="liveSnapshot?.personaBindings"
      :personas="availablePersonas"
      :loaded="Boolean(liveSnapshot)"
    />
    <NSpin v-if="loading && !draft" size="small" class="settings-loading" />
    <div v-if="draft" class="settings-body" :class="{ categorized }">
      <nav v-if="categorized" class="settings-categories" :aria-label="s.settings.categoriesAria">
        <button
          v-for="category in runtimeCategories"
          :key="category.value"
          type="button"
          :aria-pressed="runtimeCategory === category.value"
          @click="runtimeCategory = category.value"
        >
          {{ category.label }}
        </button>
      </nav>
      <div class="settings-blocks">
        <section v-if="showsSection('governance')" class="settings-section" :aria-label="s.settings.secGovernance">
          <h3 v-if="section === 'all'">{{ s.settings.secGovernance }}</h3>
          <div class="settings-heading">
            <NFormItem :label="pageLabels.governanceEnabled">
              <NSwitch
                v-model:value="draft.groupGovernance.enabled"
                :aria-label="pageLabels.governanceEnabled"
              />
            </NFormItem>
            <NButton size="small" secondary :disabled="busy" @click="addGovernanceRule">
              {{ s.settings.addGovernanceRule }}
            </NButton>
          </div>
          <p v-if="!draft.groupGovernance.rules.length" class="muted">{{ s.settings.noGovernanceRules }}</p>
          <div
            v-for="(rule, index) in draft.groupGovernance.rules"
            :key="rule.rowKey"
            class="settings-entry"
            role="group"
            :aria-label="fmt(pageLabels.governanceRule, { number: index + 1 })"
          >
            <div class="settings-grid">
              <NFormItem :label="pageLabels.groupNumber">
                <NAutoComplete
                  v-model:value="rule.groupId"
                  :options="targetOptions('groupPersonas', rule.groupId)"
                  :render-label="renderTargetLabel"
                  :get-show="() => true"
                  :input-props="{ 'aria-label': pageLabels.groupNumber, inputmode: 'numeric', maxlength: 160 }"
                  :placeholder="pageLabels.groupHint"
                />
              </NFormItem>
              <NFormItem :label="pageLabels.enableRule">
                <NSwitch v-model:value="rule.enabled" :aria-label="pageLabels.enableRule" />
              </NFormItem>
            </div>
            <NFormItem :label="pageLabels.dryRunHelp">
              <NSwitch v-model:value="rule.dryRun" :aria-label="pageLabels.dryRun" />
            </NFormItem>
            <div class="settings-grid">
              <NFormItem :label="pageLabels.joinVerification">
                <NSwitch v-model:value="rule.joinVerificationEnabled" :aria-label="pageLabels.joinVerification" />
              </NFormItem>
              <NFormItem :label="pageLabels.joinTimeout">
                <NInputNumber
                  v-model:value="rule.joinTimeoutSeconds"
                  :min="30"
                  :max="1800"
                  :precision="0"
                  :input-props="{ 'aria-label': pageLabels.joinTimeout }"
                />
              </NFormItem>
              <NFormItem :label="pageLabels.spamProtection">
                <NSwitch v-model:value="rule.burstEnabled" :aria-label="pageLabels.spamProtection" />
              </NFormItem>
              <div class="settings-grid governance-thresholds">
                <NFormItem :label="pageLabels.maximumMessages">
                  <NInputNumber
                    v-model:value="rule.burstMaxMessages"
                    :min="3"
                    :max="30"
                    :precision="0"
                    :input-props="{ 'aria-label': pageLabels.maximumMessages }"
                  />
                </NFormItem>
                <NFormItem :label="pageLabels.floodWindow">
                  <NInputNumber
                    v-model:value="rule.burstWindowSeconds"
                    :min="3"
                    :max="120"
                    :precision="0"
                    :input-props="{ 'aria-label': pageLabels.floodWindow }"
                  />
                </NFormItem>
              </div>
              <NFormItem :label="pageLabels.adProtection">
                <NSwitch v-model:value="rule.adGuardEnabled" :aria-label="pageLabels.adProtection" />
              </NFormItem>
              <NFormItem :label="pageLabels.keywords">
                <NInput
                  v-model:value="rule.adKeywordsText"
                  type="textarea"
                  :placeholder="pageLabels.keywordHint"
                  :input-props="{ 'aria-label': pageLabels.keywords }"
                />
              </NFormItem>
              <NFormItem :label="pageLabels.exemptions">
                <NInput
                  v-model:value="rule.whitelistUserIdsText"
                  type="textarea"
                  :input-props="{ 'aria-label': pageLabels.exemptions }"
                />
              </NFormItem>
              <NFormItem :label="pageLabels.action">
                <NSelect
                  v-model:value="rule.actionMode"
                  :options="governanceActionOptions"
                  :virtual-scroll="false"
                  :aria-label="pageLabels.action"
                />
              </NFormItem>
              <NFormItem :label="pageLabels.muteDuration">
                <NInputNumber
                  v-model:value="rule.muteDurationSeconds"
                  :min="60"
                  :max="86400"
                  :precision="0"
                  :input-props="{ 'aria-label': pageLabels.muteDuration }"
                />
              </NFormItem>
            </div>
            <NButton
              size="small"
              tertiary
              type="error"
              :disabled="busy"
              @click="removeGovernanceRule(index)"
            >
              {{ pageLabels.removeRule }}
            </NButton>
          </div>
        </section>
        <section
          v-if="showsRuntime('schedule')"
          class="settings-section"
          aria-labelledby="quiet-hours-title"
        >
          <h3 id="quiet-hours-title">{{ s.settings.secQuietHours }}</h3>
          <NFormItem label="免打扰">
            <NSwitch v-model:value="draft.doNotDisturb" aria-label="免打扰" />
          </NFormItem>
          <p class="field-help">免打扰开启后暂停主动联系。也可以设置每天的安静时段。</p>
          <NFormItem label="启用安静时段">
            <NSwitch v-model:value="draft.quietHours.enabled" aria-label="启用安静时段" />
          </NFormItem>
          <div class="settings-grid">
            <NFormItem label="起始小时">
              <NInputNumber
                v-model:value="draft.quietHours.sleepFrom"
                :min="0"
                :max="23"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '起始小时' }"
              />
            </NFormItem>
            <NFormItem label="结束小时">
              <NInputNumber
                v-model:value="draft.quietHours.sleepTo"
                :min="0"
                :max="23"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '结束小时' }"
              />
            </NFormItem>
            <NFormItem label="时区偏移（小时）">
              <NInputNumber
                v-model:value="draft.quietHours.timezoneOffsetHours"
                :step="0.25"
                :input-props="{ 'aria-label': '时区偏移（小时）' }"
              />
            </NFormItem>
          </div>
          <NAlert v-if="quietWarning" type="warning">{{ quietWarning }}</NAlert>
        </section>

        <section v-if="showsRuntime('schedule')" class="settings-section" aria-labelledby="memory-consolidation-title">
          <h3 id="memory-consolidation-title">{{ s.settings.secMemory }}</h3>
          <NFormItem label="自动整理会话记忆">
            <NSwitch v-model:value="draft.memoryEnabled" aria-label="自动整理会话记忆" />
          </NFormItem>
          <NFormItem label="整理前空闲时间（分钟）">
            <NInputNumber v-model:value="draft.memoryIdleMinutes" :min="1" :max="1440"
              :input-props="{ 'aria-label': '整理前空闲时间（分钟）' }" />
          </NFormItem>
          <p class="field-help">会话达到空闲时间和消息数要求后，按配置提取事实、更新摘要。可在记忆页手动整理。</p>
        </section>
        <section
          v-if="showsSection('qq')"
          class="settings-section"
          aria-labelledby="qq-kernel-title"
        >
          <h3 id="qq-kernel-title">{{ s.settings.secQq }}</h3>
          <div class="settings-grid">
            <NFormItem v-for="item in qqKernelToggles" :key="item.key" :label="item.label">
              <NSwitch v-model:value="draft.qqKernel[item.key]" :aria-label="item.label" />
            </NFormItem>
          </div>
          <NFormItem :label="pageLabels.qqMemorySync">
            <NSwitch v-model:value="draft.qqOwnerMemorySync" :aria-label="pageLabels.qqMemorySync" />
          </NFormItem>
          <NFormItem :label="pageLabels.defaultParticipation">
            <NSelect
              v-model:value="draft.qqKernel.defaultGroupParticipation"
              :options="groupParticipationOptions"
              :virtual-scroll="false"
              :aria-label="pageLabels.defaultParticipation"
            />
          </NFormItem>
          <div class="settings-grid">
            <NFormItem :label="pageLabels.replyCooldown">
              <NInputNumber
                v-model:value="draft.qqKernel.groupCooldownSeconds"
                :min="0"
                :input-props="{ 'aria-label': pageLabels.replyCooldown }"
              />
            </NFormItem>
            <NFormItem :label="pageLabels.wakeAliases">
              <NInput
                v-model:value="draft.qqKernel.wakeAliasesText"
                :placeholder="s.settings.wakeAliasPlaceholder"
                :input-props="{ 'aria-label': pageLabels.wakeAliases }"
              />
            </NFormItem>
          </div>

          <p class="muted">{{ pageLabels.replyHelp }}</p>

          <header class="settings-heading">
            <h4 id="default-group-extensions-title">{{ s.settings.subDefaultExtensions }}</h4>
            <div v-if="mountedExtensions.length" class="settings-actions">
              <NButton
                size="tiny"
                secondary
                :disabled="busy || extensionIds.every((id) => defaultExtensionIds.has(id))"
                @click="setDefaultGroupExtensions(extensionIds, true)"
                >{{ s.settings.enableAll }}</NButton
              >
              <NButton
                size="tiny"
                secondary
                :disabled="busy || !extensionIds.some((id) => defaultExtensionIds.has(id))"
                @click="setDefaultGroupExtensions(extensionIds, false)"
                >{{ s.settings.disableAll }}</NButton
              >
            </div>
            <NButton
              v-else
              size="tiny"
              secondary
              :disabled="busy"
              :loading="loadingExtensions"
              @click="loadMountedExtensions"
              >{{ s.settings.loadExtensions }}</NButton
            >
          </header>
          <div
            v-if="mountedExtensions.length"
            class="qq-extension-list"
            role="group"
            aria-labelledby="default-group-extensions-title"
          >
            <div
              v-for="extension in mountedExtensions"
              :key="extension.id"
              class="qq-extension-row"
            >
              <NCheckbox
                :aria-label="capabilityName(extension.name)"
                :aria-description="riskLabel(extension.defaultRiskTier)"
                :checked="defaultExtensionIds.has(extension.id)"
                :disabled="busy"
                @update:checked="setDefaultGroupExtensions([extension.id], $event)"
              >
                {{ capabilityName(extension.name) }}
              </NCheckbox>
              <NTag size="small" :bordered="false" :type="riskTagTypes[extension.defaultRiskTier]">
                {{ riskLabel(extension.defaultRiskTier) }}
              </NTag>
            </div>
          </div>
          <NAlert v-if="extensionsError" type="error">{{ extensionsError }}</NAlert>
          <p v-else-if="!loadingExtensions && !mountedExtensions.length" class="muted">{{ s.settings.noExtensions }}</p>

          <header class="settings-heading">
            <h4>{{ s.settings.subGroupPolicies }}</h4>
            <NButton size="tiny" secondary :disabled="busy" @click="addGroupPolicy"
              >{{ s.settings.addGroupPolicy }}</NButton
            >
          </header>
          <div
            v-for="(policy, index) in draft.qqKernel.groupPolicies"
            :key="policy.rowKey"
            class="settings-entry"
            role="group"
            :aria-label="fmt(pageLabels.groupPolicy, { number: index + 1 })"
          >
            <div class="settings-grid">
              <NFormItem :label="pageLabels.groupNumber">
                <NInput
                  v-model:value="policy.groupId"
                  :input-props="{ 'aria-label': pageLabels.groupNumber, inputmode: 'numeric' }"
                />
              </NFormItem>
              <NFormItem :label="pageLabels.enablePolicy">
                <NSwitch v-model:value="policy.enabled" :aria-label="pageLabels.enablePolicy" />
              </NFormItem>
            </div>
            <NFormItem :label="pageLabels.groupParticipation">
              <NSelect
                v-model:value="policy.participationMode"
                :options="groupParticipationOptions"
                :virtual-scroll="false"
                :aria-label="pageLabels.groupParticipation"
              />
            </NFormItem>
            <NFormItem :label="pageLabels.sharedHistory">
              <NSwitch
                :value="policy.shareHistoryAcrossAccounts === true"
                :aria-label="pageLabels.sharedHistory"
                @update:value="policy.shareHistoryAcrossAccounts = $event"
              />
            </NFormItem>
            <NFormItem :label="pageLabels.enabledExtensions">
              <NSelect
                multiple
                :value="policy.enabledExtensions ?? null"
                :options="extensionOptions"
                :virtual-scroll="false"
                :placeholder="pageLabels.chooseExtensions"
                :aria-label="pageLabels.enabledExtensions"
                @update:value="setGroupExtensionOverride(policy, 'enabledExtensions', $event)"
              />
            </NFormItem>
            <NFormItem :label="pageLabels.disabledExtensions">
              <NSelect
                multiple
                :value="policy.disabledExtensions ?? null"
                :options="extensionOptions"
                :virtual-scroll="false"
                :placeholder="pageLabels.chooseExtensions"
                :aria-label="pageLabels.disabledExtensions"
                @update:value="setGroupExtensionOverride(policy, 'disabledExtensions', $event)"
              />
            </NFormItem>
            <NButton
              size="tiny"
              secondary
              type="error"
              :disabled="busy"
              @click="removeGroupPolicy(index)"
              >{{ pageLabels.removePolicy }}</NButton
            >
          </div>
        </section>

        <section
          v-if="showsSection('personas')"
          class="settings-section"
          aria-labelledby="persona-bindings-title"
        >
          <h3 id="persona-bindings-title">{{ s.settings.secPersonas }}</h3>
          <NFormItem class="default-persona" :label="s.settings.globalDefaultPersona">
            <NSelect
              v-model:value="draft.personaBindings.defaultPersonaId"
              :options="personaSelectOptions"
              :virtual-scroll="false"
              :aria-label="s.settings.globalDefaultPersona"
            />
          </NFormItem>
          <div v-for="binding in bindingSections" :key="binding.kind" class="binding-section">
            <header class="settings-heading">
              <h4>{{ binding.title }}</h4>
              <NButton
                size="small"
                secondary
                :disabled="busy"
                @click="addPersonaBindingRow(binding.kind)"
              >
                {{ binding.add }}
              </NButton>
            </header>
            <p v-if="!draft.personaBindings[binding.kind].length" class="muted">
              {{ binding.empty }}
            </p>
            <div
              v-for="(row, index) in draft.personaBindings[binding.kind]"
              :key="row.rowKey"
              class="settings-entry"
            >
              <div class="settings-grid">
                <NFormItem :label="binding.target">
                  <NInput
                    v-if="binding.kind === 'sessionPersonas'"
                    v-model:value="row.targetId"
                    :placeholder="binding.placeholder"
                    :input-props="{ 'aria-label': `${binding.target} ${index + 1}` }"
                  />
                  <NAutoComplete
                    v-else
                    v-model:value="row.targetId"
                    :options="targetOptions(binding.kind, row.targetId)"
                    :render-label="renderTargetLabel"
                    :get-show="() => true"
                    :placeholder="binding.placeholder"
                    :input-props="{ 'aria-label': `${binding.target} ${index + 1}` }"
                  />
                </NFormItem>
                <NFormItem :label="pageLabels.linkedPersona">
                  <NSelect
                    v-model:value="row.personaId"
                    :options="personaSelectOptions"
                    :virtual-scroll="false"
                    :aria-label="`${binding.persona} ${index + 1}`"
                  />
                </NFormItem>
              </div>
              <NButton
                size="small"
                tertiary
                type="error"
                :aria-label="fmt(pageLabels.removeBinding, { binding: binding.title, number: index + 1 })"
                :disabled="busy"
                @click="draft.personaBindings[binding.kind].splice(index, 1)"
                >{{ pageLabels.remove }}</NButton
              >
            </div>
          </div>
        </section>

        <section
          v-if="showsSection('mcp')"
          class="settings-section"
          aria-labelledby="mcp-settings-title"
        >
          <h3 id="mcp-settings-title">{{ s.settings.secMcp }}</h3>
          <header class="settings-heading">
            <h4>{{ s.settings.subMcpStatus }}</h4>
            <NButton
              size="small"
              secondary
              :loading="loadingMcpServers"
              :disabled="busy || Boolean(probingMcpServer)"
              @click="loadMcpServers"
            >
              {{ s.settings.refreshStatus }}
            </NButton>
          </header>
          <NAlert v-if="mcpStatusError" type="error">{{ mcpStatusError }}</NAlert>
          <p v-else-if="mcpStatuses && !mcpStatuses.length && !loadingMcpServers" class="muted">
            {{ s.settings.noMcpServers }}
          </p>
          <ul v-if="mcpStatuses?.length" class="mcp-status-list">
            <li v-for="server in mcpStatuses" :key="server.name" class="settings-entry mcp-status">
              <header class="settings-heading">
                <strong>{{ server.name }}</strong>
                <NButton
                  size="tiny"
                  secondary
                  :loading="probingMcpServer === server.name"
                  :disabled="busy || loadingMcpServers || Boolean(probingMcpServer)"
                  @click="probeMcpServer(server.name)"
                  >{{ s.settings.probeServer }}</NButton
                >
              </header>
              <div class="settings-actions">
                <NTag size="small" :bordered="false">{{
                  server.source === 'host' ? '宿主' : '配置'
                }}</NTag>
                <NTag size="small" :type="mcpStates[server.state].type">{{
                  mcpStates[server.state].label
                }}</NTag>
                <small class="muted">{{ mcpTrustLabels[server.trustDomain] }}</small>
                <NTag size="small" :bordered="false" :type="riskTagTypes[server.defaultRiskTier]">{{ riskLabel(server.defaultRiskTier) }}</NTag>
                <small class="muted">{{ server.toolCount }} 个工具</small>
              </div>
            </li>
          </ul>

          <header class="settings-heading">
            <h4>{{ s.settings.subMcpConfig }}</h4>
            <NButton
              size="small"
              secondary
              :disabled="busy || draft.mcpServers.length >= 8"
              @click="addMcpServer"
            >
              {{ s.settings.addMcpServer }}
            </NButton>
          </header>
          <div
            v-for="(server, index) in draft.mcpServers"
            :key="server.rowKey"
            class="settings-entry"
            role="group"
            :aria-label="`MCP 服务 ${index + 1}`"
          >
            <div class="settings-grid">
              <NFormItem label="服务名称">
                <NInput
                  v-model:value="server.name"
                  :maxlength="40"
                  placeholder="例如 github"
                  :input-props="{ 'aria-label': '服务名称' }"
                />
              </NFormItem>
              <NFormItem label="启用 MCP 服务">
                <NSwitch v-model:value="server.enabled" aria-label="启用 MCP 服务" />
              </NFormItem>
            </div>
            <NFormItem label="传输方式">
              <NSelect
                v-model:value="server.transport"
                :options="mcpTransportOptions"
                aria-label="传输方式"
                :virtual-scroll="false"
              />
            </NFormItem>
            <template v-if="server.transport === 'stdio'">
              <NFormItem label="启动命令">
                <NInput
                  v-model:value="server.command"
                  :maxlength="512"
                  :input-props="{ 'aria-label': '启动命令' }"
                />
              </NFormItem>
              <NFormItem label="命令参数">
                <NInput
                  v-model:value="server.argsText"
                  type="textarea"
                  :autosize="{ minRows: 2, maxRows: 5 }"
                  placeholder="空格或换行分隔，含空格的参数用双引号包住"
                  :input-props="{ 'aria-label': '命令参数' }"
                />
              </NFormItem>
              <NFormItem label="转发的环境变量名">
                <NInput
                  v-model:value="server.envNamesText"
                  placeholder="例如 OPENAI_API_KEY, MCP_GITHUB_TOKEN"
                  :input-props="{
                    'aria-label': '转发的环境变量名',
                    autocomplete: 'off',
                    spellcheck: false
                  }"
                />
              </NFormItem>
              <small class="muted">多个变量名用逗号分隔。密钥值由服务端读取。</small>
            </template>
            <template v-else>
              <NFormItem label="服务地址">
                <NInput
                  v-model:value="server.baseUrl"
                  placeholder="输入 HTTP 或 HTTPS 地址"
                  :input-props="{ 'aria-label': '服务地址' }"
                />
              </NFormItem>
              <NFormItem label="认证请求头名称">
                <NInput
                  v-model:value="server.authHeaderName"
                  :maxlength="128"
                  placeholder="例如 Authorization"
                  :input-props="{ 'aria-label': '认证请求头名称' }"
                />
              </NFormItem>
              <NFormItem label="认证令牌环境变量名">
                <NInput
                  v-model:value="server.authTokenEnv"
                  :maxlength="128"
                  placeholder="例如 MCP_GITHUB_TOKEN"
                  :input-props="{
                    'aria-label': '认证令牌环境变量名',
                    autocomplete: 'off',
                    spellcheck: false
                  }"
                />
              </NFormItem>
              <small class="muted">请填写服务端环境变量名。设置仅保存变量名。</small>
            </template>
            <div class="settings-grid">
              <NFormItem label="信任域">
                <NSelect
                  v-model:value="server.trustDomain"
                  :options="mcpTrustOptions"
                  aria-label="信任域"
                  :virtual-scroll="false"
                />
              </NFormItem>
              <NFormItem label="默认风险等级">
                <NSelect
                  v-model:value="server.defaultRiskTier"
                  :options="mcpRiskOptions"
                  aria-label="默认风险等级"
                  :virtual-scroll="false"
                />
              </NFormItem>
            </div>
            <NButton
              size="tiny"
              secondary
              type="error"
              :disabled="busy"
              @click="removeMcpServer(index)"
            >
              删除
            </NButton>
          </div>
        </section>

        <section
          v-if="showsRuntime('voice')"
          class="settings-section"
          aria-labelledby="voice-settings-title"
        >
          <h3 id="voice-settings-title">{{ s.settings.secVoice }}</h3>
          <NFormItem label="启用全双工语音">
            <NSwitch v-model:value="draft.voice.enabled" aria-label="启用全双工语音" />
          </NFormItem>
          <NFormItem label="语音接口地址">
            <NInput
              v-model:value="draft.voice.apiUrl"
              :input-props="{ 'aria-label': '语音接口地址' }"
            />
          </NFormItem>
          <NFormItem label="语音密钥环境变量名">
            <NInput
              v-model:value="draft.voice.apiKeyEnv"
              :placeholder="s.settings.voiceKeyPlaceholder"
              :input-props="{
                'aria-label': '语音密钥环境变量名',
                autocomplete: 'off',
                spellcheck: false
              }"
            />
          </NFormItem>
          <small class="muted">请填写服务端环境变量名。设置仅保存变量名。</small>
          <div class="settings-grid">
            <NFormItem label="ASR 模型">
              <NInput
                v-model:value="draft.voice.asrModel"
                :input-props="{ 'aria-label': 'ASR 模型' }"
              />
            </NFormItem>
            <NFormItem label="TTS 模型">
              <NInput
                v-model:value="draft.voice.ttsModel"
                :input-props="{ 'aria-label': 'TTS 模型' }"
              />
            </NFormItem>
          </div>
          <NFormItem label="TTS 音色">
            <NInput
              v-model:value="draft.voice.ttsVoice"
              :input-props="{ 'aria-label': 'TTS 音色' }"
            />
          </NFormItem>
          <NFormItem label="唤醒词">
            <NInput
              v-model:value="draft.voice.wakeWords"
              type="textarea"
              placeholder="每行一个唤醒词"
              :autosize="{ minRows: 2, maxRows: 5 }"
              :input-props="{ 'aria-label': '唤醒词' }"
            />
          </NFormItem>
          <div class="settings-grid">
            <NFormItem label="强制唤醒词">
              <NSwitch v-model:value="draft.voice.requireWakeWord" aria-label="强制唤醒词" />
            </NFormItem>
            <NFormItem label="启用打断">
              <NSwitch v-model:value="draft.voice.bargeInEnabled" aria-label="启用打断" />
            </NFormItem>
          </div>
        </section>

        <section
          v-if="showsRuntime('push')"
          class="settings-section"
          aria-labelledby="push-channels-title"
        >
          <header class="settings-heading">
            <h3 id="push-channels-title">{{ s.settings.secPush }}</h3>
            <NButton size="small" secondary :disabled="busy" @click="addChannel">{{ s.settings.addChannel }}</NButton>
          </header>
          <p v-if="!draft.pushChannels.length" class="muted">{{ s.settings.noPushChannels }}</p>
          <div
            v-for="(channel, index) in draft.pushChannels"
            :key="channel.rowKey"
            class="settings-entry"
          >
            <div class="settings-grid">
              <NFormItem label="渠道 ID">
                <NInput v-model:value="channel.id" :input-props="{ 'aria-label': '渠道 ID' }" />
              </NFormItem>
              <NFormItem label="名称">
                <NInput v-model:value="channel.name" :input-props="{ 'aria-label': '渠道名称' }" />
              </NFormItem>
              <NFormItem label="类型">
                <NSelect
                  v-model:value="channel.channel"
                  :options="channelOptions"
                  aria-label="渠道类型"
                />
              </NFormItem>
              <NFormItem label="启用渠道">
                <NSwitch v-model:value="channel.enabled" aria-label="启用渠道" />
              </NFormItem>
            </div>
            <NFormItem label="推送 URL">
              <NInput v-model:value="channel.url" :input-props="{ 'aria-label': '推送 URL' }" />
            </NFormItem>
            <NFormItem label="Token 环境变量名">
              <NInput
                v-model:value="channel.tokenEnv"
                :placeholder="s.settings.pushTokenPlaceholder"
                :input-props="{
                  'aria-label': 'Token 环境变量名',
                  autocomplete: 'off',
                  spellcheck: false
                }"
              />
            </NFormItem>
            <NButton
              size="tiny"
              secondary
              type="error"
              :disabled="busy"
              @click="removeChannel(index)"
              >删除渠道</NButton
            >
          </div>
          <div class="settings-heading">
            <small class="muted">测试使用已保存的推送渠道。</small>
            <NButton
              size="small"
              secondary
              :loading="testingPush"
              :disabled="busy"
              @click="sendTestPush"
              >{{ s.settings.sendTestPush }}</NButton
            >
          </div>
          <NAlert v-if="pushError" type="error">{{ pushError }}</NAlert>
          <div v-if="pushReceipts" role="status">
            <small v-if="!pushReceipts.length" class="muted">没有渠道返回测试回执。</small>
            <ul v-else class="push-receipts">
              <li v-for="(receipt, index) in pushReceipts" :key="index">
                {{ receipt.channel }} · {{ receipt.targetId }} · {{ receiptStatus(receipt) }}
              </li>
            </ul>
          </div>
        </section>
      </div>
    </div>

    <div class="settings-footer">
      <NAlert v-if="conflict" type="warning">{{ s.settings.conflictAlert }}</NAlert>
      <NAlert v-if="problem" type="error">{{ problem }}</NAlert>
      <div class="settings-actions">
        <NButton
          v-if="draft"
          attr-type="submit"
          type="primary"
          :loading="saving"
          :disabled="busy || conflict || Boolean(quietWarning)"
          >{{ s.settings.saveBtn }}</NButton
        >
        <NButton secondary :loading="loading" :disabled="busy" @click="reloadWithConfirm"
          >{{ s.common.reload }}</NButton
        >
        <small v-if="saved" class="muted" role="status">{{ s.settings.saved }}</small>
      </div>
      <SaveBar
        v-if="draft"
        :dirty="dirtyCount"
        :saving="saving"
        :disabled="busy || conflict || Boolean(quietWarning)"
        :saved="saved ? s.settings.savedHint : undefined"
        @save="save"
        @discard="discardDraft"
      />
    </div>
  </NForm>
</template>

<style scoped>
.jarvis-settings,
.settings-body,
.settings-blocks,
.settings-section,
.binding-section,
.settings-entry,
.settings-footer {
  display: grid;
  gap: var(--sp-4);
  min-width: 0;
}
.jarvis-settings {
  --runtime-menu-width: 190px;
  gap: var(--sp-6);
}
.settings-blocks {
  gap: var(--sp-6);
}
.workbench-settings,
.workbench-settings :is(.settings-body, .settings-blocks, .settings-section, .binding-section, .settings-footer) {
  gap: 12px;
}
.workbench-settings .settings-entry {
  padding: 12px;
  border-color: var(--sh-border);
  border-radius: var(--sh-radius-md);
  background: var(--sh-subtle);
}
.workbench-settings .settings-section {
  padding-bottom: 12px;
}
.workbench-settings .settings-section h3 {
  color: var(--sh-text-2);
  font-size: 14px;
}
.categorized {
  grid-template-columns: var(--runtime-menu-width) minmax(0, 1fr);
  gap: var(--sp-6);
  align-items: start;
}
.settings-categories {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  padding: var(--sp-2);
  background: var(--c-surface);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
}
.settings-categories button {
  padding: var(--sp-2) var(--sp-3);
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--c-muted);
  background: transparent;
  font: inherit;
  cursor: pointer;
  text-align: start;
}
.settings-categories button:hover {
  background: var(--c-soft);
  color: var(--c-text);
}
.settings-categories button[aria-pressed='true'] {
  background: var(--c-selected);
  color: var(--c-accent);
}
.categorized + .settings-footer {
  margin-inline-start: calc(var(--runtime-menu-width) + var(--sp-6));
}
.settings-section {
  padding-bottom: var(--sp-5);
  border-bottom: 1px solid var(--c-border);
}
.settings-section h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
}
.settings-section h4 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.settings-section p {
  margin: 0;
}
.qq-extension-list {
  display: grid;
  gap: var(--sp-2);
  justify-items: start;
}
.qq-extension-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  overflow-wrap: anywhere;
}
.settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3) var(--sp-5);
}
.default-persona {
  max-width: 400px;
}
.settings-section :deep(.n-input-number) {
  width: 100%;
}
.settings-heading,
.settings-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.settings-heading {
  justify-content: space-between;
}
.settings-entry {
  justify-items: start;
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-surface);
}
.settings-entry > :is(.settings-grid, .n-form-item) {
  width: 100%;
}
.settings-loading {
  justify-self: center;
}
.push-receipts {
  margin: 0;
  padding-inline-start: var(--sp-5);
  overflow-wrap: anywhere;
}
.mcp-status-list {
  display: grid;
  gap: var(--sp-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.mcp-status > .settings-heading {
  width: 100%;
  overflow-wrap: anywhere;
}
@media (max-width: 1024px) {
  .governance-thresholds {
    grid-template-columns: minmax(0, 1fr);
  }
  .categorized {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-categories {
    flex-direction: row;
    flex-wrap: wrap;
    padding: 0;
    background: transparent;
    border: 0;
  }
  .settings-categories button {
    border-radius: 999px;
    border: 1px solid var(--c-border);
  }
  .categorized + .settings-footer {
    margin-inline-start: 0;
  }
}
@media (max-width: 768px) {
  .settings-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-entry {
    padding: var(--sp-3);
  }
}
</style>
