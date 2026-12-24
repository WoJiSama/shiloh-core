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
import { WEB_SESSION_ID_PATTERN } from '../../../../src/contracts/jarvisWeb'
import type { JarvisJournalSettings } from '../../../../src/contracts/jarvisSettings'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import { ApiError } from '../lib/api'
import { fetchJarvisDevices } from '../lib/jarvisApi'
import {
  fetchJarvisPersonas,
  fetchMountedExtensions,
  testJarvisMobilePush,
  type ButlerBriefingSettings,
  type ButlerMemoryConsolidationSettings,
  type CapabilityExtensionManifest,
  type GeofenceZone,
  type JarvisMcpServerSetting,
  type JarvisPersonaBindingSettings,
  type JarvisPersonaOption,
  type JarvisSettingsData,
  type JarvisSettingsSnapshot,
  type MobilePushDeliveryReceipt,
  type QqGroupExtensionPolicy,
  type QqGroupParticipationMode,
  type QqKernelSettings
} from '../lib/jarvisPhase5Api'
import {
  fetchJarvisMcpServers,
  probeJarvisMcpServer,
  runJarvisBriefing,
  type ButlerBriefingReport,
  type McpKernelServerStatus
} from '../lib/jarvisPhase8Api'
import type {
  GoalTrackingSettings,
  GroupGovernanceRule,
  GroupGovernanceSettings,
  WeeklyReflectionSettings
} from '../lib/jarvisPhase9Api'
import { quietHoursError, useJarvisSettingsStore } from '../lib/jarvisSettingsStore'
import { errorText, useOpsResource } from '../lib/operations'
import { workspace } from '../lib/workspace'
import { namedId, qqGroupName } from '../lib/workspaceNames'

type SettingsSection =
  | 'all'
  | 'personas'
  | 'qq'
  | 'memory'
  | 'mcp'
  | 'runtime'
  | 'goals'
  | 'reflection'
  | 'governance'
  | 'autonomy'

const props = withDefaults(
  defineProps<{ section?: SettingsSection; layout?: 'stacked' | 'categorized' }>(),
  { section: 'all', layout: 'stacked' }
)
const emit = defineEmits<{ saved: [] }>()

const runtimeCategories = [
  { value: 'schedule', label: '安静时段与晨报' },
  { value: 'persona', label: '人格拓展与同步' },
  { value: 'voice', label: '语音与唤醒' },
  { value: 'zones', label: '地理围栏' },
  { value: 'push', label: '主动推送渠道' }
] as const
type RuntimeCategory = (typeof runtimeCategories)[number]['value']
const runtimeCategory = ref<RuntimeCategory>('schedule')
const categorized = computed(() => props.section === 'runtime' && props.layout === 'categorized')

function showsSection(section: Exclude<SettingsSection, 'all'>) {
  return props.section === 'all' || props.section === section
}

function showsRuntime(category: RuntimeCategory) {
  return showsSection('runtime') && (!categorized.value || runtimeCategory.value === category)
}

const showsGoals = computed(() => showsSection('goals') || props.section === 'autonomy')
const showsReflection = computed(() => showsSection('reflection') || props.section === 'autonomy')
const showsJournal = computed(() => showsSection('memory') || props.section === 'autonomy')

type Editable<T> = { -readonly [K in keyof T]: T[K] }
type NumberFields<T> = { -readonly [K in keyof T]: T[K] extends number ? T[K] | null : T[K] }
type ZoneDraft = NumberFields<GeofenceZone> & { rowKey: number }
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
type MemoryConsolidationDraft = Omit<
  NumberFields<ButlerMemoryConsolidationSettings>,
  'idleThresholdMs'
> & {
  idleThresholdMinutes: number | null
}
type McpServerDraft = Omit<Editable<JarvisMcpServerSetting>, 'args' | 'envNames'> & {
  rowKey: number
  argsText: string
  envNamesText: string
}
type GovernanceRuleDraft = NumberFields<GroupGovernanceRule> & {
  rowKey: number
  adKeywordsText: string
}

type PersonaBindingRow = { rowKey: number; targetId: string; personaId: string }
type PersonaBindingKind = 'devicePersonas' | 'groupPersonas' | 'sessionPersonas'

interface SettingsDraft {
  quietHours: NumberFields<JarvisSettingsData['quietHours']>
  voice: Omit<Editable<JarvisSettingsData['voice']>, 'wakeWords'> & { wakeWords: string }
  zones: ZoneDraft[]
  pushChannels: ChannelDraft[]
  personaExtensions: Required<Editable<JarvisSettingsData['personaExtensions']>>
  personaBindings: {
    defaultPersonaId: string
    devicePersonas: PersonaBindingRow[]
    groupPersonas: PersonaBindingRow[]
    sessionPersonas: PersonaBindingRow[]
  }
  qqOwnerMemorySync: boolean
  qqKernel: QqKernelDraft
  memoryConsolidation: MemoryConsolidationDraft
  briefing: NumberFields<ButlerBriefingSettings>
  mcpServers: McpServerDraft[]
  goalTracking: NumberFields<GoalTrackingSettings>
  weeklyReflection: NumberFields<WeeklyReflectionSettings>
  groupGovernance: { enabled: boolean; rules: GovernanceRuleDraft[] }
  journal: NumberFields<JarvisJournalSettings>
}

const defaultJournal: JarvisJournalSettings = {
  enabled: false,
  hour: 22,
  deliver: false,
  respectQuietHours: true
}
const defaultGoalTracking: GoalTrackingSettings = {
  enabled: false,
  maxRunsPerDay: 4,
  defaultIntervalHours: 12,
  respectQuietHours: true,
  notifyOnFindings: true
}
const defaultWeeklyReflection: WeeklyReflectionSettings = {
  enabled: false,
  dayOfWeek: 0,
  hour: 20,
  respectQuietHours: true,
  deliverReport: true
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
const weekdayOptions = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'].map(
  (label, value) => ({ label, value })
)
const governanceActionOptions: { value: GroupGovernanceRule['actionMode']; label: string }[] = [
  { value: 'warn', label: '警告提示' },
  { value: 'mute', label: '禁言/撤回' },
  { value: 'kick', label: '移出升级（禁言+提醒本人）' }
]

const bindingSections = [
  {
    kind: 'devicePersonas',
    title: '设备节点绑定',
    add: '添加设备绑定',
    target: '设备 ID',
    persona: '设备绑定人设',
    placeholder: '选择已配对设备，或输入设备 ID',
    empty: '暂无设备绑定'
  },
  {
    kind: 'groupPersonas',
    title: 'QQ 群聊绑定',
    add: '添加群绑定',
    target: 'QQ 群号',
    persona: '群绑定人设',
    placeholder: '选择已接入群聊，或输入 QQ 群号',
    empty: '暂无群聊绑定'
  },
  {
    kind: 'sessionPersonas',
    title: 'Web 会话绑定',
    add: '添加会话绑定',
    target: '会话 ID',
    persona: '会话绑定人设',
    placeholder: '例如 default 或工作台中的 web-… 会话 ID',
    empty: '暂无会话绑定，会话跟随全局默认'
  }
] as const

const personaOptions = [
  { key: 'mood', label: '情绪底色' },
  { key: 'rhythm', label: '作息节律' },
  { key: 'lifeInterests', label: '生活兴趣' }
] as const
const defaultQqKernel: QqKernelSettings = {
  enabled: true,
  ownerPrivateEnabled: true,
  groupChatEnabled: true,
  retireLegacyPersonaLoop: true,
  defaultGroupParticipation: 'addressed_only',
  groupCooldownMs: 45000,
  wakeAliases: ['希洛', 'shiloh'],
  defaultGroupExtensions: ['qq-media-relay', 'qq-dice'],
  groupPolicies: []
}
const millisecondsPerMinute = 60_000
const defaultMemoryConsolidation: ButlerMemoryConsolidationSettings = {
  enabled: true,
  idleThresholdMs: 600_000,
  minMessagesToConsolidate: 6,
  maxMessagesPerPass: 40,
  updateRollingSummary: true,
  extractFacts: true,
  embedNewMemories: true
}
const defaultBriefing: ButlerBriefingSettings = {
  enabled: false,
  morningEnabled: true,
  morningHour: 8,
  eveningEnabled: true,
  eveningHour: 21,
  includeDevices: true,
  includeCommitments: true,
  includeTasks: true,
  respectQuietHours: true
}
const memoryToggles = [
  { key: 'updateRollingSummary', label: '更新滚动摘要' },
  { key: 'extractFacts', label: '提取长期事实' },
  { key: 'embedNewMemories', label: '为新记忆生成向量' }
] as const
const briefingToggles = [
  { key: 'includeDevices', label: '包含设备状态' },
  { key: 'includeCommitments', label: '包含待办与提醒' },
  { key: 'includeTasks', label: '包含近期任务' },
  { key: 'respectQuietHours', label: '遵守安静时段' }
] as const
const qqKernelToggles = [
  { key: 'enabled', label: '启用 QQ 渠道 AgentKernel 接管' },
  { key: 'ownerPrivateEnabled', label: 'QQ 本人私聊管家（共享记忆 / 控设备 / QQ 内审批）' },
  { key: 'groupChatEnabled', label: 'QQ 群聊安全隔离接入（public 域）' },
  { key: 'retireLegacyPersonaLoop', label: '彻底退役旧拟人硬编码循环' }
] as const
const groupParticipationOptions: { value: QqGroupParticipationMode; label: string }[] = [
  { value: 'addressed_only', label: '仅 @ / 回复 / 唤醒词触发（推荐）' },
  { value: 'lightweight_natural', label: '轻度自然参与（带冷却防刷屏）' }
]
const riskTagTypes = {
  L0_READ: 'info',
  L1_SAFE_WRITE: 'warning',
  L2_CONFIRM_REQUIRED: 'error'
} as const
const mcpTransportOptions = (['http', 'sse', 'stdio'] as const).map((value) => ({
  value,
  label: value
}))
const mcpRiskOptions = Object.keys(riskTagTypes).map((value) => ({ value, label: value }))
const mcpTrustLabels = { owner: '本人私域', public: '公开群聊' } as const
const mcpTrustOptions = Object.entries(mcpTrustLabels).map(([value, label]) => ({ value, label }))
const mcpStates = {
  ready: { label: '就绪', type: 'success' },
  connecting: { label: '连接中', type: 'info' },
  retrying: { label: '重试中', type: 'warning' },
  unavailable: { label: '不可用', type: 'error' },
  disabled: { label: '已停用', type: 'default' }
} as const
const zoneKinds: { value: GeofenceZone['kind']; label: string }[] = [
  { value: 'home', label: '家' },
  { value: 'work', label: '工作地点' },
  { value: 'commute', label: '通勤' },
  { value: 'custom', label: '自定义' }
]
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
const extensionIds = computed(() => mountedExtensions.value.map(({ id }) => id))
const defaultExtensionIds = computed(() => new Set(draft.value?.qqKernel.defaultGroupExtensions))
const extensionOptions = computed(() =>
  mountedExtensions.value.map(({ id, name }) => ({ value: id, label: name }))
)
const availablePersonas = shallowRef<readonly JarvisPersonaOption[]>([
  { id: 'default', name: '希洛' }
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
const briefingReport = shallowRef<ButlerBriefingReport>()
const briefingError = ref('')
const generatingBriefing = ref(false)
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
  () => [draft.value?.memoryConsolidation, draft.value?.briefing, draft.value?.mcpServers],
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
  const { idleThresholdMs, ...memoryConsolidation } =
    snapshot.memoryConsolidation ?? defaultMemoryConsolidation
  settingsSnapshot.value = snapshot
  draft.value = {
    quietHours: { ...snapshot.quietHours },
    voice: { ...snapshot.voice, wakeWords: snapshot.voice.wakeWords.join('\n') },
    zones: snapshot.zones.map((zone) => ({ ...zone, rowKey: ++nextRowKey })),
    pushChannels: snapshot.pushChannels.map((channel) => ({ ...channel, rowKey: ++nextRowKey })),
    personaExtensions: { groupCulture: true, ...snapshot.personaExtensions },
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
    memoryConsolidation: {
      ...memoryConsolidation,
      idleThresholdMinutes: idleThresholdMs / millisecondsPerMinute
    },
    briefing: { ...(snapshot.briefing ?? defaultBriefing) },
    mcpServers: (snapshot.mcpServers ?? []).map(({ args, envNames, ...server }) => ({
      ...server,
      rowKey: ++nextRowKey,
      argsText: (args ?? [])
        .map((arg) => (arg && !/[\s"]/u.test(arg) ? arg : `"${arg.replace(/["\\]/gu, '\\$&')}"`))
        .join('\n'),
      envNamesText: (envNames ?? []).join(', ')
    })),
    goalTracking: { ...(snapshot.goalTracking ?? defaultGoalTracking) },
    weeklyReflection: { ...(snapshot.weeklyReflection ?? defaultWeeklyReflection) },
    groupGovernance: {
      enabled: snapshot.groupGovernance?.enabled ?? false,
      rules: (snapshot.groupGovernance?.rules ?? []).map(governanceRuleDraft)
    },
    journal: { ...(snapshot.journal ?? defaultJournal) }
  }
  baseline.value = JSON.stringify(draft.value)
  includeQqKernel = snapshot.qqKernel !== undefined
  includePhase8 =
    snapshot.memoryConsolidation !== undefined ||
    snapshot.briefing !== undefined ||
    snapshot.mcpServers !== undefined
  includePersonaBindings = snapshot.personaBindings !== undefined
}

function governanceRuleDraft(rule: GroupGovernanceRule): GovernanceRuleDraft {
  return { ...rule, rowKey: ++nextRowKey, adKeywordsText: rule.adKeywords.join(', ') }
}

function addGovernanceRule() {
  draft.value?.groupGovernance.rules.push(governanceRuleDraft(defaultGovernanceRule))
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
      if (!id || rows.has(id)) throw new Error(`请为每条绑定填写唯一的${label}`)
      const validId =
        kind === 'sessionPersonas'
          ? WEB_SESSION_ID_PATTERN.test(id)
          : kind === 'groupPersonas' || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(id)
      if (!validId) {
        throw new Error(`${label}须以字母或数字开头，可包含点、下划线和连字符`)
      }
      if (!personaId) throw new Error(`请为 ${id} 选择人设`)
      rows.set(id, personaId)
    }
    return Object.fromEntries(rows)
  }
  return {
    defaultPersonaId: bindings.defaultPersonaId.trim() || 'default',
    devicePersonas: bindingMap('devicePersonas', '设备 ID'),
    groupPersonas: bindingMap('groupPersonas', 'QQ 群号'),
    sessionPersonas: bindingMap('sessionPersonas', '会话 ID')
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

function addZone() {
  draft.value?.zones.push({
    rowKey: ++nextRowKey,
    id: '',
    name: '',
    kind: 'custom',
    latitude: null,
    longitude: null,
    radiusMeters: 100
  })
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
  if (value === null || !Number.isFinite(value)) throw new Error(`请填写${label}`)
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
    throw new Error(`${label}须为 ${min} 到 ${max} 的整数`)
  }
  return number
}

function goalTrackingFrom(settings: SettingsDraft['goalTracking']): GoalTrackingSettings {
  return {
    ...settings,
    maxRunsPerDay: boundedInteger(settings.maxRunsPerDay, 1, 12, '每日最多巡检次数'),
    defaultIntervalHours: boundedInteger(settings.defaultIntervalHours, 1, 168, '默认巡检间隔')
  }
}

function weeklyReflectionFrom(
  settings: SettingsDraft['weeklyReflection']
): WeeklyReflectionSettings {
  return {
    ...settings,
    dayOfWeek: boundedInteger(settings.dayOfWeek, 0, 6, '每周复盘日'),
    hour: boundedInteger(settings.hour, 0, 23, '复盘触发小时')
  }
}

function groupGovernanceFrom(settings: SettingsDraft['groupGovernance']): GroupGovernanceSettings {
  const ids = new Set<string>()
  return {
    enabled: settings.enabled,
    rules: settings.rules.map(({ rowKey, groupId, adKeywordsText, ...rule }) => {
      const id = groupId.trim()
      if (!id || ids.has(id)) throw new Error('请为每条群治理规则填写唯一的群号')
      ids.add(id)
      return {
        ...rule,
        groupId: id,
        joinTimeoutSeconds: boundedInteger(rule.joinTimeoutSeconds, 30, 1800, '入群验证超时'),
        burstMaxMessages: boundedInteger(rule.burstMaxMessages, 3, 30, '窗口内最多消息数'),
        burstWindowSeconds: boundedInteger(rule.burstWindowSeconds, 3, 120, '刷屏统计窗口'),
        muteDurationSeconds: boundedInteger(rule.muteDurationSeconds, 60, 86400, '禁言时长'),
        adKeywords:
          adKeywordsText === rule.adKeywords.join(', ')
            ? rule.adKeywords
            : adKeywordsText
                .split(/[,，]/u)
                .map((keyword) => keyword.trim())
                .filter(Boolean)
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

function memorySettingsFrom(form: MemoryConsolidationDraft): ButlerMemoryConsolidationSettings {
  const {
    idleThresholdMinutes,
    minMessagesToConsolidate,
    maxMessagesPerPass,
    ...memoryConsolidation
  } = form
  const minutes = numberField(idleThresholdMinutes, '空闲阈值')
  if (minutes < 1 || minutes > 1440) throw new Error('空闲阈值须为 1 到 1440 分钟')
  const minMessages = boundedInteger(minMessagesToConsolidate, 2, 100, '整理所需最少消息数')
  const maxMessages = boundedInteger(maxMessagesPerPass, 4, 200, '单次处理消息上限')
  if (maxMessages < minMessages) throw new Error('单次处理消息上限须大于或等于最少消息数')
  return {
    ...memoryConsolidation,
    idleThresholdMs: Math.round(minutes * millisecondsPerMinute),
    minMessagesToConsolidate: minMessages,
    maxMessagesPerPass: maxMessages
  }
}

function briefingSettingsFrom(form: SettingsDraft['briefing']): ButlerBriefingSettings {
  return {
    ...form,
    morningHour: boundedInteger(form.morningHour, 0, 23, '晨报小时'),
    eveningHour: boundedInteger(form.eveningHour, 0, 23, '复盘小时')
  }
}

function qqKernelFrom(form: QqKernelDraft): QqKernelSettings {
  const { groupCooldownSeconds, wakeAliasesText, groupPolicies, ...settings } = form
  const groupCooldownMs = Math.round(numberField(groupCooldownSeconds, '主动插话防刷屏冷却') * 1000)
  if (!Number.isSafeInteger(groupCooldownMs) || groupCooldownMs < 0) {
    throw new Error('请填写有效的主动插话防刷屏冷却')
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
      if (!id || groupIds.has(id)) throw new Error('请为每条群策略填写唯一的群号')
      groupIds.add(id)
      return { ...policy, groupId: id }
    })
  }
}

function runtimeSettingsFrom(form: SettingsDraft) {
  const { quietHours, voice, zones, pushChannels, qqOwnerMemorySync } = form
  const sleepFrom = boundedInteger(quietHours.sleepFrom, 0, 23, '起始小时')
  const sleepTo = boundedInteger(quietHours.sleepTo, 0, 23, '结束小时')
  const zoneIds = new Set<string>()
  const channelIds = new Set<string>()
  return {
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
    zones: zones.map((zone) => {
      const id = zone.id.trim()
      const name = zone.name.trim()
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || zoneIds.has(id)) {
        throw new Error('围栏 ID 须唯一，以字母或数字开头，可包含点、下划线和连字符')
      }
      if (!name) throw new Error('请填写围栏名称')
      zoneIds.add(id)
      return {
        id,
        name,
        kind: zone.kind,
        latitude: numberField(zone.latitude, '围栏纬度'),
        longitude: numberField(zone.longitude, '围栏经度'),
        radiusMeters: numberField(zone.radiusMeters, '围栏半径'),
        exitHysteresisMeters: zone.exitHysteresisMeters
      }
    }),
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
    }),
    qqOwnerMemorySync,
    ...(includePhase8 ? { briefing: briefingSettingsFrom(form.briefing) } : {})
  }
}

function settingsFromDraft(
  form: SettingsDraft,
  snapshot: JarvisSettingsSnapshot
): JarvisSettingsData {
  const { schema, version, updatedAt, ...settings } = snapshot
  const { groupCulture, ...personaExtensions } = form.personaExtensions
  return {
    ...settings,
    ...(showsSection('runtime') ? runtimeSettingsFrom(form) : {}),
    personaExtensions: {
      ...(showsSection('runtime') ? personaExtensions : settings.personaExtensions),
      groupCulture:
        showsSection('runtime') || showsJournal.value
          ? groupCulture === true && settings.personaExtensions.groupCulture === undefined
            ? undefined
            : groupCulture
          : settings.personaExtensions.groupCulture
    },
    ...(showsSection('personas') && includePersonaBindings
      ? { personaBindings: personaBindingsFrom(form.personaBindings) }
      : {}),
    ...(showsSection('qq') && includeQqKernel ? { qqKernel: qqKernelFrom(form.qqKernel) } : {}),
    ...(showsSection('memory') && includePhase8
      ? { memoryConsolidation: memorySettingsFrom(form.memoryConsolidation) }
      : {}),
    ...(showsSection('mcp') && includePhase8
      ? { mcpServers: mcpServersFrom(form.mcpServers) }
      : {}),
    ...(showsGoals.value &&
    (snapshot.goalTracking ||
      props.section === 'goals' ||
      JSON.stringify(form.goalTracking) !== JSON.stringify(defaultGoalTracking))
      ? { goalTracking: goalTrackingFrom(form.goalTracking) }
      : {}),
    ...(showsReflection.value &&
    (snapshot.weeklyReflection ||
      props.section === 'reflection' ||
      JSON.stringify(form.weeklyReflection) !== JSON.stringify(defaultWeeklyReflection))
      ? { weeklyReflection: weeklyReflectionFrom(form.weeklyReflection) }
      : {}),
    ...(showsSection('governance') &&
    (snapshot.groupGovernance ||
      props.section === 'governance' ||
      form.groupGovernance.enabled ||
      form.groupGovernance.rules.length)
      ? { groupGovernance: groupGovernanceFrom(form.groupGovernance) }
      : {}),
    ...(showsJournal.value &&
    (snapshot.journal || JSON.stringify(form.journal) !== JSON.stringify(defaultJournal))
      ? {
          journal: {
            ...form.journal,
            hour: boundedInteger(form.journal.hour, 0, 23, '日记生成小时')
          }
        }
      : {})
  }
}

async function loadMountedExtensions() {
  if (extensionsController) return
  const controller = new AbortController()
  extensionsController = controller
  loadingExtensions.value = true
  try {
    const { available, extensions } = await fetchMountedExtensions({ signal: controller.signal })
    if (!controller.signal.aborted) mountedExtensions.value = available ? extensions : []
  } catch {
    if (!controller.signal.aborted) mountedExtensions.value = []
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

async function generateBriefing() {
  if (generatingBriefing.value) return
  generatingBriefing.value = true
  briefingReport.value = undefined
  briefingError.value = ''
  try {
    const { report } = await runJarvisBriefing({ kind: 'manual', deliver: false, force: true })
    if (!leaving) briefingReport.value = report
  } catch (cause) {
    if (!leaving) briefingError.value = errorText(cause)
  } finally {
    generatingBriefing.value = false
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
    if (!leaving) problem.value = errorText(cause)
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
      problem.value = errorText(cause)
    }
  } finally {
    saving.value = false
  }
}

async function sendTestPush() {
  if (busy.value) return
  testingPush.value = true
  pushReceipts.value = undefined
  pushError.value = ''
  try {
    const receipts = await testJarvisMobilePush({
      title: 'Shiloh Hub 测试推送',
      body: '这是一条推送渠道测试消息。',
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
      <nav v-if="categorized" class="settings-categories" aria-label="运行策略类别">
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
        <section v-if="showsGoals" class="settings-section" aria-label="目标主动追踪">
          <h3 v-if="section !== 'goals'">目标主动追踪</h3>
          <div class="settings-grid">
            <NFormItem label="启用目标主动追踪">
              <NSwitch v-model:value="draft.goalTracking.enabled" aria-label="启用目标主动追踪" />
            </NFormItem>
            <NFormItem label="遵守安静时段">
              <NSwitch
                v-model:value="draft.goalTracking.respectQuietHours"
                aria-label="遵守安静时段"
              />
            </NFormItem>
            <NFormItem label="每日最多巡检次数">
              <NInputNumber
                v-model:value="draft.goalTracking.maxRunsPerDay"
                :min="1"
                :max="12"
                :precision="0"
                :input-props="{ 'aria-label': '每日最多巡检次数' }"
              />
            </NFormItem>
            <NFormItem label="默认巡检间隔（小时）">
              <NInputNumber
                v-model:value="draft.goalTracking.defaultIntervalHours"
                :min="1"
                :max="168"
                :precision="0"
                :input-props="{ 'aria-label': '默认巡检间隔（小时）' }"
              />
            </NFormItem>
            <NFormItem label="有新进展时主动通知">
              <NSwitch
                v-model:value="draft.goalTracking.notifyOnFindings"
                aria-label="有新进展时主动通知"
              />
            </NFormItem>
          </div>
        </section>
        <section v-if="showsReflection" class="settings-section" aria-label="周度自省">
          <h3 v-if="section !== 'reflection'">周度自省</h3>
          <div class="settings-grid">
            <NFormItem label="启用周度管家自省">
              <NSwitch
                v-model:value="draft.weeklyReflection.enabled"
                aria-label="启用周度管家自省"
              />
            </NFormItem>
            <NFormItem label="遵守安静时段">
              <NSwitch
                v-model:value="draft.weeklyReflection.respectQuietHours"
                aria-label="遵守安静时段"
              />
            </NFormItem>
            <NFormItem label="每周复盘日">
              <NSelect
                v-model:value="draft.weeklyReflection.dayOfWeek"
                :options="weekdayOptions"
                :virtual-scroll="false"
                aria-label="每周复盘日"
              />
            </NFormItem>
            <NFormItem label="复盘触发小时">
              <NInputNumber
                v-model:value="draft.weeklyReflection.hour"
                :min="0"
                :max="23"
                :precision="0"
                :input-props="{ 'aria-label': '复盘触发小时' }"
              />
            </NFormItem>
            <NFormItem label="自动推送周报摘要">
              <NSwitch
                v-model:value="draft.weeklyReflection.deliverReport"
                aria-label="自动推送周报摘要"
              />
            </NFormItem>
          </div>
        </section>
        <section v-if="showsSection('governance')" class="settings-section" aria-label="群治理">
          <h3 v-if="section === 'all'">群治理</h3>
          <div class="settings-heading">
            <NFormItem label="启用事件驱动群治理">
              <NSwitch
                v-model:value="draft.groupGovernance.enabled"
                aria-label="启用事件驱动群治理"
              />
            </NFormItem>
            <NButton size="small" secondary :disabled="busy" @click="addGovernanceRule">
              新增群治理规则
            </NButton>
          </div>
          <p v-if="!draft.groupGovernance.rules.length" class="muted">暂无群治理规则</p>
          <div
            v-for="(rule, index) in draft.groupGovernance.rules"
            :key="rule.rowKey"
            class="settings-entry"
            role="group"
            :aria-label="`群治理规则 ${index + 1}`"
          >
            <div class="settings-grid">
              <NFormItem label="群号">
                <NAutoComplete
                  v-model:value="rule.groupId"
                  :options="targetOptions('groupPersonas', rule.groupId)"
                  :render-label="renderTargetLabel"
                  :get-show="() => true"
                  :input-props="{ 'aria-label': '群号', inputmode: 'numeric', maxlength: 160 }"
                  placeholder="选择已接入群聊，或输入 QQ 群号"
                />
              </NFormItem>
              <NFormItem label="启用群治理规则">
                <NSwitch v-model:value="rule.enabled" aria-label="启用群治理规则" />
              </NFormItem>
            </div>
            <NFormItem label="安全演练模式（仅记录审计日志，不执行禁言/撤回）">
              <NSwitch v-model:value="rule.dryRun" aria-label="安全演练模式" />
            </NFormItem>
            <div class="settings-grid">
              <NFormItem label="入群验证">
                <NSwitch v-model:value="rule.joinVerificationEnabled" aria-label="入群验证" />
              </NFormItem>
              <NFormItem label="入群验证超时（秒）">
                <NInputNumber
                  v-model:value="rule.joinTimeoutSeconds"
                  :min="30"
                  :max="1800"
                  :precision="0"
                  :input-props="{ 'aria-label': '入群验证超时（秒）' }"
                />
              </NFormItem>
              <NFormItem label="刷屏防护">
                <NSwitch v-model:value="rule.burstEnabled" aria-label="刷屏防护" />
              </NFormItem>
              <div class="settings-grid governance-thresholds">
                <NFormItem label="窗口内最多消息数">
                  <NInputNumber
                    v-model:value="rule.burstMaxMessages"
                    :min="3"
                    :max="30"
                    :precision="0"
                    :input-props="{ 'aria-label': '窗口内最多消息数' }"
                  />
                </NFormItem>
                <NFormItem label="刷屏统计窗口（秒）">
                  <NInputNumber
                    v-model:value="rule.burstWindowSeconds"
                    :min="3"
                    :max="120"
                    :precision="0"
                    :input-props="{ 'aria-label': '刷屏统计窗口（秒）' }"
                  />
                </NFormItem>
              </div>
              <NFormItem label="广告拦截">
                <NSwitch v-model:value="rule.adGuardEnabled" aria-label="广告拦截" />
              </NFormItem>
              <NFormItem label="广告关键词（逗号分隔）">
                <NInput
                  v-model:value="rule.adKeywordsText"
                  :input-props="{ 'aria-label': '广告关键词（逗号分隔）' }"
                />
              </NFormItem>
              <NFormItem label="处置模式">
                <NSelect
                  v-model:value="rule.actionMode"
                  :options="governanceActionOptions"
                  :virtual-scroll="false"
                  aria-label="处置模式"
                />
              </NFormItem>
              <NFormItem label="禁言时长（秒）">
                <NInputNumber
                  v-model:value="rule.muteDurationSeconds"
                  :min="60"
                  :max="86400"
                  :precision="0"
                  :input-props="{ 'aria-label': '禁言时长（秒）' }"
                />
              </NFormItem>
            </div>
            <NButton
              size="small"
              tertiary
              type="error"
              :disabled="busy"
              @click="draft.groupGovernance.rules.splice(index, 1)"
            >
              删除规则
            </NButton>
          </div>
        </section>
        <section
          v-if="showsRuntime('schedule')"
          class="settings-section"
          aria-labelledby="quiet-hours-title"
        >
          <h3 id="quiet-hours-title">安静时段</h3>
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

        <section
          v-if="showsRuntime('persona')"
          class="settings-section"
          aria-labelledby="persona-title"
        >
          <h3 id="persona-title">人格扩展（正事自动让路）</h3>
          <div class="settings-grid">
            <NFormItem v-for="item in personaOptions" :key="item.key" :label="item.label">
              <NSwitch v-model:value="draft.personaExtensions[item.key]" :aria-label="item.label" />
            </NFormItem>
            <NFormItem label="群文化与名场面感知">
              <NSwitch
                v-model:value="draft.personaExtensions.groupCulture"
                aria-label="群文化与名场面感知"
              />
            </NFormItem>
            <NFormItem label="QQ 本人私聊记忆同步">
              <NSwitch v-model:value="draft.qqOwnerMemorySync" aria-label="QQ 本人私聊记忆同步" />
            </NFormItem>
          </div>
        </section>

        <section
          v-if="showsSection('qq')"
          class="settings-section"
          aria-labelledby="qq-kernel-title"
        >
          <h3 id="qq-kernel-title">QQ 新内核与群聊扩展</h3>
          <div class="settings-grid">
            <NFormItem v-for="item in qqKernelToggles" :key="item.key" :label="item.label">
              <NSwitch v-model:value="draft.qqKernel[item.key]" :aria-label="item.label" />
            </NFormItem>
          </div>
          <NFormItem label="默认群聊参与模式">
            <NSelect
              v-model:value="draft.qqKernel.defaultGroupParticipation"
              :options="groupParticipationOptions"
              :virtual-scroll="false"
              aria-label="默认群聊参与模式"
            />
          </NFormItem>
          <div class="settings-grid">
            <NFormItem label="主动插话防刷屏冷却（秒）">
              <NInputNumber
                v-model:value="draft.qqKernel.groupCooldownSeconds"
                :min="0"
                :input-props="{ 'aria-label': '主动插话防刷屏冷却（秒）' }"
              />
            </NFormItem>
            <NFormItem label="唤醒别名（逗号分隔）">
              <NInput
                v-model:value="draft.qqKernel.wakeAliasesText"
                placeholder="希洛, shiloh"
                :input-props="{ 'aria-label': '唤醒别名（逗号分隔）' }"
              />
            </NFormItem>
          </div>

          <p class="muted">
            @
            机器人、引用回复、句首叫名字或延续刚进行的对话均立即响应，不受冷却影响；名字在句中或句尾时会结合近期对话判断（如「咬咬希洛」）。防刷屏冷却与每小时上限仅限制无人点名时的主动插话，连续插话无人接茬时会自动收紧节奏并优先用表情表态。
          </p>

          <header class="settings-heading">
            <h4 id="default-group-extensions-title">默认群聊扩展包</h4>
            <div v-if="mountedExtensions.length" class="settings-actions">
              <NButton
                size="tiny"
                secondary
                :disabled="busy || extensionIds.every((id) => defaultExtensionIds.has(id))"
                @click="setDefaultGroupExtensions(extensionIds, true)"
                >全部启用</NButton
              >
              <NButton
                size="tiny"
                secondary
                :disabled="busy || !extensionIds.some((id) => defaultExtensionIds.has(id))"
                @click="setDefaultGroupExtensions(extensionIds, false)"
                >全部停用</NButton
              >
            </div>
            <NButton
              v-else
              size="tiny"
              secondary
              :disabled="busy"
              :loading="loadingExtensions"
              @click="loadMountedExtensions"
              >加载扩展包</NButton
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
                :aria-label="extension.name"
                :aria-description="extension.defaultRiskTier"
                :checked="defaultExtensionIds.has(extension.id)"
                :disabled="busy"
                @update:checked="setDefaultGroupExtensions([extension.id], $event)"
              >
                {{ extension.name }}
              </NCheckbox>
              <NTag size="small" :bordered="false" :type="riskTagTypes[extension.defaultRiskTier]">
                {{ extension.defaultRiskTier }}
              </NTag>
            </div>
          </div>
          <p v-else-if="!loadingExtensions" class="muted">暂无可用的扩展包</p>

          <header class="settings-heading">
            <h4>单独群策略</h4>
            <NButton size="tiny" secondary :disabled="busy" @click="addGroupPolicy"
              >新增群策略</NButton
            >
          </header>
          <div
            v-for="(policy, index) in draft.qqKernel.groupPolicies"
            :key="policy.rowKey"
            class="settings-entry"
            role="group"
            :aria-label="`群策略 ${index + 1}`"
          >
            <div class="settings-grid">
              <NFormItem label="群号">
                <NInput
                  v-model:value="policy.groupId"
                  :input-props="{ 'aria-label': '群号', inputmode: 'numeric' }"
                />
              </NFormItem>
              <NFormItem label="启用群策略">
                <NSwitch v-model:value="policy.enabled" aria-label="启用群策略" />
              </NFormItem>
            </div>
            <NFormItem label="群参与模式">
              <NSelect
                v-model:value="policy.participationMode"
                :options="groupParticipationOptions"
                :virtual-scroll="false"
                aria-label="群参与模式"
              />
            </NFormItem>
            <NFormItem label="同一角色跨 QQ 账号共享本群对话历史">
              <NSwitch
                :value="policy.shareHistoryAcrossAccounts === true"
                aria-label="同一角色跨 QQ 账号共享本群对话历史"
                @update:value="policy.shareHistoryAcrossAccounts = $event"
              />
            </NFormItem>
            <NFormItem label="为本群启用的扩展">
              <NSelect
                multiple
                :value="policy.enabledExtensions ?? null"
                :options="extensionOptions"
                :virtual-scroll="false"
                placeholder="选择扩展包"
                aria-label="为本群启用的扩展"
                @update:value="setGroupExtensionOverride(policy, 'enabledExtensions', $event)"
              />
            </NFormItem>
            <NFormItem label="为本群停用的扩展">
              <NSelect
                multiple
                :value="policy.disabledExtensions ?? null"
                :options="extensionOptions"
                :virtual-scroll="false"
                placeholder="选择扩展包"
                aria-label="为本群停用的扩展"
                @update:value="setGroupExtensionOverride(policy, 'disabledExtensions', $event)"
              />
            </NFormItem>
            <NButton
              size="tiny"
              secondary
              type="error"
              :disabled="busy"
              @click="draft.qqKernel.groupPolicies.splice(index, 1)"
              >删除群策略</NButton
            >
          </div>
        </section>

        <section
          v-if="showsSection('personas')"
          class="settings-section"
          aria-labelledby="persona-bindings-title"
        >
          <h3 id="persona-bindings-title">人设绑定</h3>
          <NFormItem class="default-persona" label="全局默认人设">
            <NSelect
              v-model:value="draft.personaBindings.defaultPersonaId"
              :options="personaSelectOptions"
              :virtual-scroll="false"
              aria-label="全局默认人设"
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
                <NFormItem label="绑定人设">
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
                :aria-label="`移除${binding.title} ${index + 1}`"
                :disabled="busy"
                @click="draft.personaBindings[binding.kind].splice(index, 1)"
                >移除</NButton
              >
            </div>
          </div>
        </section>

        <section
          v-if="showsJournal"
          class="settings-section"
          aria-labelledby="journal-settings-title"
        >
          <h3 id="journal-settings-title">晚间日记</h3>
          <div class="settings-grid">
            <NFormItem label="自动生成晚间日记">
              <NSwitch v-model:value="draft.journal.enabled" aria-label="自动生成晚间日记" />
            </NFormItem>
            <NFormItem label="日记生成小时">
              <NInputNumber
                v-model:value="draft.journal.hour"
                :min="0"
                :max="23"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '日记生成小时' }"
              />
            </NFormItem>
            <NFormItem label="推送日记">
              <NSwitch v-model:value="draft.journal.deliver" aria-label="推送日记" />
            </NFormItem>
            <NFormItem label="日记遵守安静时段">
              <NSwitch
                v-model:value="draft.journal.respectQuietHours"
                aria-label="日记遵守安静时段"
              />
            </NFormItem>
            <NFormItem v-if="section !== 'all'" label="群文化与名场面感知">
              <NSwitch
                v-model:value="draft.personaExtensions.groupCulture"
                aria-label="群文化与名场面感知"
              />
            </NFormItem>
          </div>
        </section>

        <section
          v-if="showsSection('memory')"
          class="settings-section"
          aria-labelledby="memory-consolidation-title"
        >
          <h3 id="memory-consolidation-title">自动记忆沉淀</h3>
          <NFormItem label="启用空闲自动整理与事实沉淀">
            <NSwitch
              v-model:value="draft.memoryConsolidation.enabled"
              aria-label="启用空闲自动整理与事实沉淀"
            />
          </NFormItem>
          <NFormItem label="空闲阈值（分钟）">
            <NInputNumber
              v-model:value="draft.memoryConsolidation.idleThresholdMinutes"
              :min="1"
              :max="1440"
              :input-props="{ 'aria-label': '空闲阈值（分钟）' }"
            />
          </NFormItem>
          <div class="settings-grid">
            <NFormItem label="整理所需最少消息数">
              <NInputNumber
                v-model:value="draft.memoryConsolidation.minMessagesToConsolidate"
                :min="2"
                :max="100"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '整理所需最少消息数' }"
              />
            </NFormItem>
            <NFormItem label="单次处理消息上限">
              <NInputNumber
                v-model:value="draft.memoryConsolidation.maxMessagesPerPass"
                :min="4"
                :max="200"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '单次处理消息上限' }"
              />
            </NFormItem>
            <NFormItem v-for="item in memoryToggles" :key="item.key" :label="item.label">
              <NSwitch
                v-model:value="draft.memoryConsolidation[item.key]"
                :aria-label="item.label"
              />
            </NFormItem>
          </div>
        </section>

        <section
          v-if="showsRuntime('schedule')"
          class="settings-section"
          aria-labelledby="briefing-settings-title"
        >
          <h3 id="briefing-settings-title">管家晨报与晚间复盘</h3>
          <NFormItem label="启用每日自动简报推送">
            <NSwitch v-model:value="draft.briefing.enabled" aria-label="启用每日自动简报推送" />
          </NFormItem>
          <div class="settings-grid">
            <NFormItem label="启用晨报">
              <NSwitch v-model:value="draft.briefing.morningEnabled" aria-label="启用晨报" />
            </NFormItem>
            <NFormItem label="晨报小时">
              <NInputNumber
                v-model:value="draft.briefing.morningHour"
                :min="0"
                :max="23"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '晨报小时' }"
              />
            </NFormItem>
            <NFormItem label="启用晚间复盘">
              <NSwitch v-model:value="draft.briefing.eveningEnabled" aria-label="启用晚间复盘" />
            </NFormItem>
            <NFormItem label="复盘小时">
              <NInputNumber
                v-model:value="draft.briefing.eveningHour"
                :min="0"
                :max="23"
                :validator="Number.isInteger"
                :input-props="{ 'aria-label': '复盘小时' }"
              />
            </NFormItem>
            <NFormItem v-for="item in briefingToggles" :key="item.key" :label="item.label">
              <NSwitch v-model:value="draft.briefing[item.key]" :aria-label="item.label" />
            </NFormItem>
          </div>
          <div class="settings-heading">
            <small class="muted">预览使用已保存的简报设置。</small>
            <NButton
              size="small"
              secondary
              :loading="generatingBriefing"
              :disabled="busy"
              @click="generateBriefing"
            >
              立即生成简报预览
            </NButton>
          </div>
          <NAlert v-if="briefingError" type="error">{{ briefingError }}</NAlert>
          <div v-if="briefingReport" class="briefing-preview" aria-live="polite">
            <strong>{{ briefingReport.title }}</strong>
            <pre>{{ briefingReport.content }}</pre>
          </div>
        </section>

        <section
          v-if="showsSection('mcp')"
          class="settings-section"
          aria-labelledby="mcp-settings-title"
        >
          <h3 id="mcp-settings-title">MCP 工具生态</h3>
          <header class="settings-heading">
            <h4>运行状态</h4>
            <NButton
              size="small"
              secondary
              :loading="loadingMcpServers"
              :disabled="busy || Boolean(probingMcpServer)"
              @click="loadMcpServers"
            >
              刷新状态
            </NButton>
          </header>
          <NAlert v-if="mcpStatusError" type="error">{{ mcpStatusError }}</NAlert>
          <p v-else-if="mcpStatuses && !mcpStatuses.length && !loadingMcpServers" class="muted">
            暂无 MCP 服务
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
                  >探活</NButton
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
                <NTag size="small" :bordered="false" :type="riskTagTypes[server.defaultRiskTier]">{{
                  server.defaultRiskTier
                }}</NTag>
                <small class="muted">{{ server.toolCount }} 个工具</small>
              </div>
            </li>
          </ul>

          <header class="settings-heading">
            <h4>服务配置</h4>
            <NButton
              size="small"
              secondary
              :disabled="busy || draft.mcpServers.length >= 8"
              @click="addMcpServer"
            >
              添加 MCP 服务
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
              @click="draft.mcpServers.splice(index, 1)"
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
          <h3 id="voice-settings-title">全双工语音设置</h3>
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
              placeholder="例如 JARVIS_VOICE_API_KEY"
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
          v-if="showsRuntime('zones')"
          class="settings-section"
          aria-labelledby="zones-title"
        >
          <header class="settings-heading">
            <h3 id="zones-title">地理围栏</h3>
            <NButton size="small" secondary :disabled="busy" @click="addZone">新增围栏</NButton>
          </header>
          <p v-if="!draft.zones.length" class="muted">暂无围栏</p>
          <div v-for="(zone, index) in draft.zones" :key="zone.rowKey" class="settings-entry">
            <div class="settings-grid">
              <NFormItem label="围栏 ID">
                <NInput
                  v-model:value="zone.id"
                  :maxlength="64"
                  :input-props="{ 'aria-label': '围栏 ID' }"
                />
              </NFormItem>
              <NFormItem label="名称">
                <NInput
                  v-model:value="zone.name"
                  :maxlength="80"
                  :input-props="{ 'aria-label': '围栏名称' }"
                />
              </NFormItem>
              <NFormItem label="类型">
                <NSelect v-model:value="zone.kind" :options="zoneKinds" aria-label="围栏类型" />
              </NFormItem>
              <NFormItem label="半径（米）">
                <NInputNumber
                  v-model:value="zone.radiusMeters"
                  :min="20"
                  :max="50000"
                  :input-props="{ 'aria-label': '半径（米）' }"
                />
              </NFormItem>
              <NFormItem label="纬度">
                <NInputNumber
                  v-model:value="zone.latitude"
                  :min="-90"
                  :max="90"
                  :show-button="false"
                  :input-props="{ 'aria-label': '纬度' }"
                />
              </NFormItem>
              <NFormItem label="经度">
                <NInputNumber
                  v-model:value="zone.longitude"
                  :min="-180"
                  :max="180"
                  :show-button="false"
                  :input-props="{ 'aria-label': '经度' }"
                />
              </NFormItem>
            </div>
            <NButton
              size="tiny"
              secondary
              type="error"
              :disabled="busy"
              @click="draft.zones.splice(index, 1)"
              >删除围栏</NButton
            >
          </div>
        </section>

        <section
          v-if="showsRuntime('push')"
          class="settings-section"
          aria-labelledby="push-channels-title"
        >
          <header class="settings-heading">
            <h3 id="push-channels-title">手机推送渠道</h3>
            <NButton size="small" secondary :disabled="busy" @click="addChannel">新增渠道</NButton>
          </header>
          <p v-if="!draft.pushChannels.length" class="muted">暂无推送渠道</p>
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
                placeholder="例如 JARVIS_PUSH_TOKEN"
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
              @click="draft.pushChannels.splice(index, 1)"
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
              >发送测试推送</NButton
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
      <NAlert v-if="conflict" type="warning"
        >设置版本已更新。请重新加载最新设置，再重新应用你的修改。</NAlert
      >
      <NAlert v-if="problem" type="error">{{ problem }}</NAlert>
      <div class="settings-actions">
        <NButton
          v-if="draft"
          attr-type="submit"
          type="primary"
          :loading="saving"
          :disabled="busy || conflict || Boolean(quietWarning)"
          >保存设置</NButton
        >
        <NButton secondary :loading="loading" :disabled="busy" @click="load(true)"
          >重新加载</NButton
        >
        <small v-if="saved" class="muted" role="status">已保存</small>
      </div>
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
.briefing-preview {
  min-width: 0;
  padding: var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-soft);
  overflow-wrap: anywhere;
}
.briefing-preview pre {
  max-height: 260px;
  margin: var(--sp-2) 0 0;
  overflow: auto;
  white-space: pre-wrap;
  font: inherit;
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
