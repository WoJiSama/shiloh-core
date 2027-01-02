<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import {
  BookOpen,
  Cpu,
  Database,
  Globe,
  Image as ImageIcon,
  Layers,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  X,
} from 'lucide-vue-next'
import { ApiError } from '../../lib/api'
import { consoleQueries } from '../../lib/consoleQueries'
import { poolTag } from './pool'
import SharedSlotDrawer from './SharedSlotDrawer.vue'
import CliChannelPanel from './CliChannelPanel.vue'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import {
  accountPoolPath,
  accountPoolTag,
  aliasText,
  describeApiChannel,
  modelSlotCatalog,
  parseEndpointRef,
  readAliases,
  slotConfigSnippet,
  type AccountChannel,
  type AccountKey,
  type AccountPoolSnapshot,
  type ChannelCategoryId,
  type KnownModelSlot,
  type ManagedChange,
  type ManagedResult,
  type ModelSlotSpec,
  type SlotCategoryId,
} from './platformAccounts'
import PlatformPrivateModels from './PlatformPrivateModels.vue'

const { locale, t } = useUiPreferences()
const { data, loading, error, refresh } = useDomainResource<AccountPoolSnapshot>(accountPoolPath, accountPoolTag)

const copy = {
  'zh-CN': {
    configureNow: '立即配置',
    selectSlot: '选择需要配置的能力',
    useHost: '绑定已有服务',
    useWeb: '直接填写服务地址',
    editEndpoint: '编辑配置',
    configuredOnly: '已配置',
    limited: '当前可保存和检测连接，尚未用于实际请求。',
    policyOff: '宿主尚未允许此服务处理数据。',
    missingCredential: '密钥不可用',
    sharedKey: '共享密钥',
    sharedAccount: '共享渠道',
    web: '网页配置',
    deleteChannel: '删除渠道',
    deleteConfirm: '删除此渠道和保存的密钥？历史用量将保留。',
    testConnection: '检测连接',
    notReached: '未能验证连接，请检查地址和密钥。',
    listed: '已连接，目录中有此模型',
    unlisted: '已连接，目录中未找到此模型',
    unknownList: '无法确认供应商的模型目录',
    conflict: '配置已更新，请检查最新内容后再操作。',
    addChannel: '添加渠道',
    addChannelFor: '为「{slot}」添加渠道',
    addBackup: '添加备用',
    bindNow: '立即绑定渠道',
    setupGuide: '配置指引',
    usePrivateInstead: '改用私有模型',
    addKey: '添加凭据',
    channelId: '渠道标识',
    channelIdPlaceholder: '例如：image-gen-backup',
    provider: '服务商',
    endpoint: '已配置的服务地址标识',
    choose: '选择已配置的服务',
    configure: '请先在宿主机配置模型服务。',
    reference: '填写已绑定的环境变量引用，例如 env:SHILOH_MODEL_API。请勿粘贴密钥。',
    title: '模型号池',
    refresh: '刷新',
    api: '共享 API 渠道',
    cli: 'CLI 渠道',
    key: '凭据标识',
    defaultKey: '默认配置密钥',
    active: '可用',
    cooling: '冷却中',
    disabled: '已停用',
    manual: '手动停用',
    latency: '延迟',
    status: '状态',
    reason: '原因',
    cooldown: '冷却至',
    changed: '更新于',
    route: '编辑路由',
    manage: '配置',
    priority: '优先级',
    weight: '权重',
    aliases: '模型别名，每行填写「别名 = 模型」',
    aliasLabel: '别称',
    invalid: '请输入有效的优先级、权重和模型。',
    keyInvalid: '请填写凭据标识，并将引用格式设为 env:SHILOH_MODEL_...（大写字母、数字或下划线）。',
    account: '账号',
    model: '模型',
    showAll: '展开全部 {count} 条',
    showLess: '收起',
    hour: '小时',
    units: '计费用量',
    calls: '请求数',
    saved: '已更新号池',
    probed: '探测完成',
    unauthorized: '凭据验证失败',
    arrears: '欠费',
    banned: '账号被封禁',
    rate_limited: '请求受限',
    unavailable: '服务暂不可用',
    filterAll: '全部分类',
    statusAll: '全部槽位',
    statusConfigured: '已配置',
    statusUnconfigured: '未配置',
    searchPlaceholder: '搜索能力槽位、模型名或别称…',
    categoryChat: '对话与推理',
    categoryImages: '生图与改图',
    categoryMemory: '记忆与检索',
    categorySearch: '联网搜索',
    categoryOther: '其他自定义渠道',
    providerOpenai: '文本模型',
    providerImages: '图像模型',
    noCategoryMatch: '当前筛选条件下暂无匹配的模型槽位或渠道。',
    showAllCategories: '重置筛选',
    techId: '渠道 ID',
    routePrimary: '主力',
    routeBackup: '备用 {n}',
    colChannel: '用途与模型',
    colCategory: '分类',
    colRouting: '路由层级',
    colKeys: '密钥健康',
    colStatus: '状态',
    colActions: '操作',
    keysSummary: '{ok}/{total} 可用',
    noKeys: '未配置密钥',
    drawerKeysTitle: '关联密钥',
    kpiActiveChannels: '启用渠道',
    kpiSlotCoverage: '能力覆盖',
    kpiSlotCoverageSub: '{channels} 个渠道启用 · {missing} 项未配置',
    kpiSlotCoverageAll: '{channels} 个渠道启用 · 全部能力已配置',
    kpiHealthyKeys: '健康密钥',
    kpiResetAt: '额度重置',
    tabChannels: '共享渠道',
    tabPrivate: '私有模型',
    tabCli: 'CLI 渠道',
    tabUsage: '用量记录',
    closeDrawer: '关闭',
    slotReady: '已就绪',
    slotAttention: '需检查',
    slotDisabled: '已停用',
    slotUnconfigured: '未配置',
    slotRequired: '核心必配',
    slotOptional: '可选',
    slotFallbackChat: '未配回退主对话',
    slotChannelCount: '{count} 个渠道',
    slotGroupProgress: '已配置 {done} / {total}',
    endpointItemLabel: '{slot} · 端点 #{n}',
    guideTitle: '能力槽位配置指引',
    guideStatusTitle: '当前状态',
    guideStatusMissing: '宿主机配置中尚未定义此能力槽位的端点。',
    guideStatusFallback: '当前未单独配置时，系统会自动沿用「主对话模型」，不影响基本使用；如需降本或提速可再单独配置。',
    guideStatusRequired: '这是对话与工作台的核心必需模型，需先在宿主机完成配置（或使用个人私有模型）。',
    guideRecommend: '选型建议',
    guideConfigTitle: '宿主机配置示例',
    guideConfigHint: '在宿主机配置（agent-config）中加入下方槽位配置并在环境变量中提供对应 API Key，重启服务后即可在此处管理路由、主备切换与密钥探测。',
    recommendPrefix: '推荐：',
  },
  en: {
    configureNow: 'Configure now',
    selectSlot: 'Choose a capability',
    useHost: 'Bind existing service',
    useWeb: 'Enter a new service address',
    editEndpoint: 'Edit configuration',
    configuredOnly: 'Configured',
    limited: 'You can save and check this connection. The host does not use it for requests yet.',
    policyOff: 'The host has not allowed this service to process data.',
    missingCredential: 'Key unavailable',
    sharedKey: 'Shared key',
    sharedAccount: 'Shared channel',
    web: 'Web configuration',
    deleteChannel: 'Delete channel',
    deleteConfirm: 'Delete this channel and its saved key? Usage history will be retained.',
    testConnection: 'Check connection',
    notReached: 'Connection could not be verified. Check the address and key.',
    listed: 'Connected. Model found in the catalog',
    unlisted: 'Connected. Model missing from the catalog',
    unknownList: 'Provider catalog could not be verified',
    conflict: 'The configuration changed. Review the latest values before trying again.',
    addChannel: 'Add channel',
    addChannelFor: 'Add channel for “{slot}”',
    addBackup: 'Add backup',
    bindNow: 'Bind channel',
    setupGuide: 'Setup guide',
    usePrivateInstead: 'Use private model',
    addKey: 'Add credential',
    channelId: 'Channel ID',
    channelIdPlaceholder: 'e.g. image-gen-backup',
    provider: 'Provider',
    endpoint: 'Configured endpoint ID',
    choose: 'Choose a configured service',
    configure: 'Set up a model provider on the host first.',
    reference: 'Enter a bound environment reference such as env:SHILOH_MODEL_API. Keep private keys out of this field.',
    title: 'Model account pool',
    refresh: 'Refresh',
    api: 'Shared API channels',
    cli: 'CLI channels',
    key: 'Credential ID',
    defaultKey: 'Default config key',
    active: 'Available',
    cooling: 'Cooling down',
    disabled: 'Disabled',
    manual: 'Manually disabled',
    latency: 'Latency',
    status: 'Status',
    reason: 'Reason',
    cooldown: 'Cooling until',
    changed: 'Updated',
    route: 'Edit routing',
    manage: 'Configure',
    priority: 'Priority',
    weight: 'Weight',
    aliases: 'Model aliases, one “alias = model” per line',
    aliasLabel: 'Aliases',
    invalid: 'Enter a valid priority, weight, and model.',
    keyInvalid: 'Enter a credential ID and use the format env:SHILOH_MODEL_... (uppercase letters, digits, or underscores).',
    showAll: 'Show all {count} rows',
    showLess: 'Show fewer',
    account: 'Account',
    model: 'Model',
    hour: 'Hour',
    units: 'Billed units',
    calls: 'Requests',
    saved: 'Account pool updated',
    probed: 'Probe complete',
    unauthorized: 'Credential rejected',
    arrears: 'Payment overdue',
    banned: 'Account banned',
    rate_limited: 'Rate limited',
    unavailable: 'Service unavailable',
    filterAll: 'All categories',
    statusAll: 'All slots',
    statusConfigured: 'Configured',
    statusUnconfigured: 'Unconfigured',
    searchPlaceholder: 'Search capability slot, model, or alias…',
    categoryChat: 'Chat & reasoning',
    categoryImages: 'Image tools',
    categoryMemory: 'Memory & retrieval',
    categorySearch: 'Web search',
    categoryOther: 'Other custom channels',
    providerOpenai: 'Text API',
    providerImages: 'Image API',
    noCategoryMatch: 'No model slots or channels match the current filters.',
    showAllCategories: 'Reset filters',
    techId: 'Channel ID',
    routePrimary: 'Primary',
    routeBackup: 'Backup {n}',
    colChannel: 'Purpose & model',
    colCategory: 'Category',
    colRouting: 'Routing',
    colKeys: 'Keys',
    colStatus: 'Status',
    colActions: 'Actions',
    keysSummary: '{ok}/{total} ready',
    noKeys: 'No keys',
    drawerKeysTitle: 'Credentials',
    kpiActiveChannels: 'Enabled channels',
    kpiSlotCoverage: 'Slot coverage',
    kpiSlotCoverageSub: '{channels} enabled channels · {missing} unconfigured',
    kpiSlotCoverageAll: '{channels} enabled channels · all slots configured',
    kpiHealthyKeys: 'Ready keys',
    kpiResetAt: 'Budget reset',
    tabChannels: 'Shared channels',
    tabPrivate: 'Private models',
    tabCli: 'CLI channels',
    tabUsage: 'Usage',
    closeDrawer: 'Close',
    slotReady: 'Ready',
    slotAttention: 'Needs check',
    slotDisabled: 'Disabled',
    slotUnconfigured: 'Not configured',
    slotRequired: 'Required',
    slotOptional: 'Optional',
    slotFallbackChat: 'Falls back to Primary chat',
    slotChannelCount: '{count} channels',
    slotGroupProgress: '{done} / {total} configured',
    endpointItemLabel: '{slot} · Endpoint #{n}',
    guideTitle: 'Slot setup guide',
    guideStatusTitle: 'Current status',
    guideStatusMissing: 'No host endpoint is configured for this capability slot yet.',
    guideStatusFallback: 'When left unconfigured, requests automatically fall back to Primary chat. Configure a dedicated model anytime to lower latency or cost.',
    guideStatusRequired: 'This is the core model required for chat and workbench tasks. Configure it on the host or add a private model.',
    guideRecommend: 'Recommendation',
    guideConfigTitle: 'Host configuration example',
    guideConfigHint: 'Add the slot below to the host configuration (agent-config) with its API key environment variable, then restart the service to manage routing and keys here.',
    recommendPrefix: 'Recommended: ',
  },
} as const

interface SlotCopyEntry {
  name: string
  purpose: string
  tier: string
}

const slotCopy: Record<'zh-CN' | 'en', Record<KnownModelSlot, SlotCopyEntry>> = {
  'zh-CN': {
    model: {
      name: '主对话模型',
      purpose: '处理日常对话、多轮推理与工具调用的核心模型。',
      tier: '中文表达自然、工具调用稳定的强模型',
    },
    developmentModel: {
      name: '代码与开发模型',
      purpose: '负责代码修改、问题排查与工程类任务。',
      tier: '擅长多文件代码理解与修改的强编程模型',
    },
    vision: {
      name: '识图理解模型',
      purpose: '识别聊天图片中的画面与文字内容。',
      tier: '支持视觉输入、中文文字识别准确的中档模型',
    },
    textTriggerModel: {
      name: '群聊预判模型',
      purpose: '快速判断群聊中是否需要接话或响应唤醒。',
      tier: '低延迟、能稳定输出简短 JSON 的轻量模型',
    },
    'tools.images.generation': {
      name: '文生图',
      purpose: '根据文字提示词生成图片，支持多渠道主备切换。',
      tier: '图像生成 API（如 GPT Image / Grok Image）',
    },
    'tools.images.edit': {
      name: '图片编辑',
      purpose: '按文字指令修改或重绘已有图片，支持多渠道主备。',
      tier: '图像编辑 API',
    },
    'tools.search': {
      name: '联网搜索模型',
      purpose: '联网检索实时公开资料并给出可核对来源。',
      tier: '支持联网搜索能力的对话模型',
    },
    'semanticMemory.embedding': {
      name: '记忆向量化',
      purpose: '将记忆与查询转为向量，实现按语义召回历史记忆。',
      tier: '支持文本向量的服务，填写基础地址即可',
    },
    'semanticMemory.rerank': {
      name: '记忆重排',
      purpose: '对向量召回的候选记忆按相关性进行二次排序。',
      tier: '支持重排的服务，需配合文本向量使用',
    },
    personMemoryExtraction: {
      name: '个人记忆提取',
      purpose: '从对话中提炼人物称呼、偏好与长期事实。',
      tier: '忠实提取原话并稳定输出 JSON 的中档模型',
    },
    midtermSummary: {
      name: '中期记忆摘要',
      purpose: '把近期多轮消息压缩成摘要，供后续对话衔接。',
      tier: '擅长中文摘要的低成本轻量模型',
    },
    groupMemoryExtraction: {
      name: '群聊记忆提取',
      purpose: '从群聊中整理长期共识与成员明确约定。',
      tier: '能区分共识与闲聊的中档文本模型',
    },
  },
  en: {
    model: {
      name: 'Primary chat',
      purpose: 'Core model for conversation, multi-turn reasoning, and tool calls.',
      tier: 'Capable general model with reliable tool calling',
    },
    developmentModel: {
      name: 'Coding & dev',
      purpose: 'Handles code edits, debugging, and engineering workflows.',
      tier: 'Strong coding model good at multi-file edits',
    },
    vision: {
      name: 'Vision',
      purpose: 'Describes images and reads text from screenshots.',
      tier: 'Vision-capable model with accurate OCR',
    },
    textTriggerModel: {
      name: 'Trigger classifier',
      purpose: 'Quickly decides whether to reply or stay silent in group chats.',
      tier: 'Low-latency lightweight model with reliable JSON output',
    },
    'tools.images.generation': {
      name: 'Image generation',
      purpose: 'Generates images from text prompts with primary/backup failover.',
      tier: 'Image generation API',
    },
    'tools.images.edit': {
      name: 'Image editing',
      purpose: 'Edits existing images from instructions with failover.',
      tier: 'Image editing API',
    },
    'tools.search': {
      name: 'Web search',
      purpose: 'Searches live public sources and returns verifiable citations.',
      tier: 'Search-enabled chat model',
    },
    'semanticMemory.embedding': {
      name: 'Memory embedding',
      purpose: 'Embeds memories and queries for semantic recall.',
      tier: 'Base address of an embedding service',
    },
    'semanticMemory.rerank': {
      name: 'Memory rerank',
      purpose: 'Re-ranks semantic search candidates by relevance.',
      tier: 'Base address of a reranking service, used with embeddings',
    },
    personMemoryExtraction: {
      name: 'Personal memory extraction',
      purpose: 'Extracts user preferences, names, and long-term facts.',
      tier: 'Mid-tier model with reliable structured JSON output',
    },
    midtermSummary: {
      name: 'Mid-term summary',
      purpose: 'Compresses recent turns into rolling context summaries.',
      tier: 'Low-cost lightweight summarization model',
    },
    groupMemoryExtraction: {
      name: 'Group memory extraction',
      purpose: 'Captures group consensus and explicit commitments.',
      tier: 'Mid-tier text model',
    },
  },
}

const labels = computed(() => locale.value === 'zh-CN' ? copy['zh-CN'] : copy.en)
const currentSlots = computed(() => locale.value === 'zh-CN' ? slotCopy['zh-CN'] : slotCopy.en)
const budgetLabels = computed(() => locale.value === 'zh-CN' ? {
  title: '每日模型调用额度',
  reset: '重置时间',
  type: '额度类型',
  shared: '共享 API',
  personal: '个人额度',
  limit: '上限',
  used: '已用',
  held: '冻结',
  remaining: '剩余',
  publicRemaining: '当前可用的共享调用次数',
} : {
  title: 'Daily model call budgets',
  reset: 'Resets',
  type: 'Quota scope',
  shared: 'Shared API',
  personal: 'Personal',
  limit: 'Limit',
  used: 'Used',
  held: 'Held',
  remaining: 'Remaining',
  publicRemaining: 'Shared calls available to you',
})

type PoolTab = 'channels' | 'private' | 'cli' | 'usage'
type SlotStatusFilter = 'all' | 'configured' | 'unconfigured'
const activeTab = ref<PoolTab>('channels')
const slotCategoryOrder: readonly SlotCategoryId[] = ['chat', 'images', 'search', 'memory']
const categoryOrder: readonly ChannelCategoryId[] = ['chat', 'images', 'search', 'memory', 'other']
const categoryFilter = ref<'all' | ChannelCategoryId>('all')
const statusFilter = ref<SlotStatusFilter>('all')
const searchText = ref('')
const inspectedChannelId = ref('')
const guidedSlotId = ref<KnownModelSlot | ''>('')
const managedDraft = shallowRef<Extract<AccountChannel, { track: 'api' }>>()
const deleting = shallowRef<{ channelId: string; revision: number }>()
const tested = shallowRef<ManagedResult>()
const capabilityFor = (id: KnownModelSlot) => data.value?.slotCapabilities?.find(row => row.slot === id)
const webEnabled = computed(() => data.value?.canManagePublic && data.value.management?.sharedSlots)
const pickingSlot = ref(false)
const chosenSlot = ref<KnownModelSlot>('model')
const addingForSlot = ref<KnownModelSlot | ''>('')

function categoryLabel(id: ChannelCategoryId) {
  if (id === 'chat') return labels.value.categoryChat
  if (id === 'images') return labels.value.categoryImages
  if (id === 'memory') return labels.value.categoryMemory
  if (id === 'search') return labels.value.categorySearch
  return labels.value.categoryOther
}

function categoryIcon(id: ChannelCategoryId) {
  if (id === 'chat') return Cpu
  if (id === 'images') return ImageIcon
  if (id === 'search') return Globe
  if (id === 'memory') return Database
  return Layers
}

function providerLabel(provider: string) {
  if (provider === 'openai') return labels.value.providerOpenai
  if (provider === 'images') return labels.value.providerImages
  return provider
}

function formatEndpointOption(ref: string) {
  const parsed = parseEndpointRef(ref)
  if (!parsed) return ref
  const slotName = Object.hasOwn(currentSlots.value, parsed.slot)
    ? currentSlots.value[parsed.slot as KnownModelSlot].name
    : parsed.slot
  return labels.value.endpointItemLabel
    .replace('{slot}', slotName)
    .replace('{n}', String(parsed.index + 1))
}

function formatChannelMeta(channel: Extract<AccountChannel, { track: 'api' }>) {
  const info = describeApiChannel(channel)
  const slotTitle = info.primarySlot ? currentSlots.value[info.primarySlot].name : undefined
  const modelName = info.primaryModel
  const title = slotTitle && modelName
    ? `${slotTitle} · ${modelName}`
    : slotTitle || modelName || `${providerLabel(channel.provider)} · ${channel.channelId}`
  const displayName = modelName || channel.channelId
  const subtitleParts: string[] = []
  if (data.value?.canManagePublic && info.extraAliases.length) {
    const sep = locale.value === 'zh-CN' ? '、' : ', '
    const colon = locale.value === 'zh-CN' ? '：' : ': '
    subtitleParts.push(`${labels.value.aliasLabel}${colon}${info.extraAliases.join(sep)}`)
  }
  if (channel.source === 'web') {
    subtitleParts.push(labels.value.web)
  } else if (!info.isAutoChannel && !channel.channelId.startsWith('shared-v1:')) {
    subtitleParts.push(`${labels.value.techId} ${channel.channelId}`)
  }
  const routeRole = channel.priority === 0
    ? labels.value.routePrimary
    : labels.value.routeBackup.replace('{n}', String(channel.priority))
  return {
    ...info,
    title,
    displayName,
    slotTitle,
    subtitle: subtitleParts.join(' · '),
    routeRole,
  }
}

function keyDisplayName(key: AccountKey) {
  if (key.keyId === 'shared-model-key') return labels.value.sharedKey
  if (key.keyId === 'legacy-v8') return labels.value.defaultKey
  return `${labels.value.key} ${key.keyId}`
}

const hidden = computed(() => !data.value && error.value instanceof ApiError && [404, 501].includes(error.value.status))
const actionError = shallowRef<unknown>()
const invalid = ref(false)
const keyInvalid = ref(false)
const showAllHourly = ref(false)
const HOURLY_PREVIEW_LIMIT = 15
const success = ref<'saved' | 'probed'>()
const busy = ref(false)
const adding = ref(false)
const blankChannel = () => ({ channelId: '', provider: 'openai', endpointRef: '', priority: 0, weight: 1, enabled: true, aliases: '' })
const newChannel = ref(blankChannel())
const newKey = ref<{ channelId: string; keyId: string; credentialRef: string }>()
const editing = ref<{ channel: AccountChannel; priority: number; weight: number; aliases: string }>()
const keysFor = (channel: AccountChannel) => data.value?.keys.filter((key) => key.channelId === channel.channelId) ?? []
const canRoute = (channel: AccountChannel) => channel.source !== 'web' && channel.canRoute !== false &&
  !!data.value?.canRoutePublic && (data.value.canManagePublic || channel.track === 'api')
const reasonLabel = (reason: string) => Object.hasOwn(labels.value, reason)
  ? labels.value[reason as keyof typeof labels.value] : t('common.unknown')

const apiChannels = computed(() => {
  const list = (data.value?.channels ?? []).filter((item): item is Extract<AccountChannel, { track: 'api' }> => item.track === 'api')
  return list
    .map((channel) => ({ channel, meta: formatChannelMeta(channel), keys: keysFor(channel) }))
    .sort((a, b) =>
      categoryOrder.indexOf(a.meta.category) - categoryOrder.indexOf(b.meta.category) ||
      a.channel.priority - b.channel.priority ||
      a.meta.primaryModel.localeCompare(b.meta.primaryModel)
    )
})

const cliChannels = computed(() =>
  (data.value?.channels ?? []).filter((item): item is Extract<AccountChannel, { track: 'cli' }> => item.track === 'cli')
)

const endpointGroups = computed(() => {
  const refs = data.value?.endpointRefs ?? []
  const grouped = new Map<ChannelCategoryId, string[]>()
  for (const refItem of refs) {
    const parsed = parseEndpointRef(refItem)
    const spec = parsed ? modelSlotCatalog.find((item) => item.id === parsed.slot) : undefined
    const cat: ChannelCategoryId = spec?.category ?? 'other'
    const bucket = grouped.get(cat) ?? []
    bucket.push(refItem)
    grouped.set(cat, bucket)
  }
  return categoryOrder
    .filter((cat) => (grouped.get(cat)?.length ?? 0) > 0)
    .map((cat) => ({ id: cat, label: categoryLabel(cat), refs: grouped.get(cat)! }))
})

interface SlotRow {
  spec: ModelSlotSpec
  copy: SlotCopyEntry
  channels: typeof apiChannels.value
  endpointRefs: string[]
  status: 'ready' | 'disabled' | 'attention' | 'missing' | 'configured'
}

const slotRows = computed<SlotRow[]>(() => {
  const allRefs = data.value?.endpointRefs ?? []
  const bySlot = new Map<KnownModelSlot, typeof apiChannels.value>()
  for (const entry of apiChannels.value) {
    const slot = entry.meta.primarySlot
    if (!slot) continue
    const list = bySlot.get(slot) ?? []
    list.push(entry)
    bySlot.set(slot, list)
  }
  return modelSlotCatalog.map((spec) => {
    const channels = (bySlot.get(spec.id) ?? []).slice().sort((a, b) => a.channel.priority - b.channel.priority)
    const endpointRefs = allRefs.filter((refItem) => refItem.startsWith(`config:${spec.id}:`))
    let status: SlotRow['status'] = 'missing'
    if (channels.length > 0) {
      const enabled = channels.filter((c) => c.channel.enabled)
      if (!enabled.length) {
        status = 'disabled'
      } else {
        const hasActiveKey = enabled.some(c => c.channel.effectiveState
          ? c.channel.effectiveState === 'ready' : c.keys.some(keyReady))
        status = hasActiveKey ? 'ready' : enabled.some(c => c.channel.effectiveState === 'configured') ? 'configured' : 'attention'
      }
    }
    return { spec, copy: currentSlots.value[spec.id], channels, endpointRefs, status }
  })
})

const customChannels = computed(() =>
  apiChannels.value.filter((entry) => !entry.meta.primarySlot)
)

const configuredSlotCount = computed(() => slotRows.value.filter((row) => row.status !== 'missing').length)
const unconfiguredSlotCount = computed(() => slotRows.value.filter((row) => row.status === 'missing').length)

const categorySummaries = computed(() => {
  const list = slotCategoryOrder.map((id) => {
    const rows = slotRows.value.filter((row) => row.spec.category === id)
    const done = rows.filter((row) => row.status !== 'missing').length
    return { id: id as ChannelCategoryId, label: categoryLabel(id), done, total: rows.length }
  })
  if (customChannels.value.length > 0) {
    list.push({
      id: 'other',
      label: categoryLabel('other'),
      done: customChannels.value.length,
      total: customChannels.value.length,
    })
  }
  return list
})

const visibleSlotGroups = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  return slotCategoryOrder
    .filter((cat) => categoryFilter.value === 'all' || categoryFilter.value === cat)
    .map((cat) => {
      const allInCat = slotRows.value.filter((row) => row.spec.category === cat)
      const doneInCat = allInCat.filter((row) => row.status !== 'missing').length
      const matched = allInCat.filter((row) => {
        if (statusFilter.value === 'configured' && row.status === 'missing') return false
        if (statusFilter.value === 'unconfigured' && row.status !== 'missing') return false
        if (!q) return true
        if ([row.spec.id, row.copy.name, row.copy.purpose, row.copy.tier].some((f) => f.toLowerCase().includes(q))) {
          return true
        }
        return row.channels.some(({ channel, meta }) =>
          [meta.title, meta.subtitle, channel.channelId, channel.provider, ...Object.keys(channel.aliases), ...Object.values(channel.aliases)]
            .some((f) => f.toLowerCase().includes(q))
        )
      })
      return { id: cat, label: categoryLabel(cat), done: doneInCat, total: allInCat.length, slots: matched }
    })
    .filter((group) => group.slots.length > 0)
})

const visibleCustomChannels = computed(() => {
  if (statusFilter.value === 'unconfigured') return []
  if (categoryFilter.value !== 'all' && categoryFilter.value !== 'other') return []
  const q = searchText.value.trim().toLowerCase()
  if (!q) return customChannels.value
  return customChannels.value.filter(({ channel, meta }) =>
    [meta.title, meta.subtitle, channel.channelId, channel.provider, ...Object.keys(channel.aliases), ...Object.values(channel.aliases)]
      .some((f) => f.toLowerCase().includes(q))
  )
})

const filteredMemberChannels = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  if (!q) return apiChannels.value
  return apiChannels.value.filter(({ channel, meta }) =>
    [meta.title, meta.subtitle, channel.channelId, channel.provider, ...Object.keys(channel.aliases), ...Object.values(channel.aliases)]
      .some((f) => f.toLowerCase().includes(q))
  )
})

const inspectedEntry = computed(() => {
  if (!inspectedChannelId.value) return undefined
  const apiHit = apiChannels.value.find((item) => item.channel.channelId === inspectedChannelId.value)
  if (apiHit) return { kind: 'api' as const, channel: apiHit.channel, meta: apiHit.meta, keys: apiHit.keys }
  const cliHit = cliChannels.value.find((item) => item.channelId === inspectedChannelId.value)
  if (cliHit) return { kind: 'cli' as const, channel: cliHit, keys: [] as AccountKey[] }
  return undefined
})

const guidedSlot = computed(() =>
  guidedSlotId.value ? slotRows.value.find((row) => row.spec.id === guidedSlotId.value) : undefined
)

const enabledChannelCount = computed(() => (data.value?.channels ?? []).filter((item) => item.enabled).length)
function keyReady(key: AccountKey) {
  return (key.state === 'active' || key.state === 'cooling') && key.cooldownUntil <= Date.now()
}
const activeKeyCount = computed(() => apiChannels.value.reduce((sum, { channel, keys }) =>
  sum + (channel.credentialConfigured === false ? 0 : keys.filter(keyReady).length), 0))
const totalKeyCount = computed(() => (data.value?.keys ?? []).length)

const visibleHourly = computed(() =>
  showAllHourly.value ? (data.value?.hourly ?? []) : (data.value?.hourly ?? []).slice(0, HOURLY_PREVIEW_LIMIT)
)

const availableTabs = computed(() => {
  const list: { id: PoolTab; label: string; count?: number }[] = [
    { id: 'channels', label: labels.value.tabChannels, count: apiChannels.value.length },
  ]
  if (data.value?.canUsePrivate) {
    list.push({ id: 'private', label: labels.value.tabPrivate, count: data.value.privateChannels.length })
  }
  if (data.value?.canManagePublic) {
    list.push({ id: 'cli', label: labels.value.tabCli, count: cliChannels.value.length })
  }
  list.push({ id: 'usage', label: labels.value.tabUsage, count: data.value?.hourly.length ?? 0 })
  return list
})

function keyHealthBadge(keys: AccountKey[]) {
  if (!keys.length) return { text: labels.value.noKeys, tone: undefined as undefined | 'ok' | 'warn' | 'err' }
  const ok = keys.filter(keyReady).length
  const cooling = keys.filter((k) => k.state === 'cooling').length
  const text = labels.value.keysSummary.replace('{ok}', String(ok)).replace('{total}', String(keys.length))
  if (ok === keys.length) return { text, tone: 'ok' as const }
  if (ok > 0 || cooling > 0) return { text, tone: 'warn' as const }
  return { text, tone: 'err' as const }
}

function slotStatusBadge(row: SlotRow) {
  if (row.status === 'configured') return { text: labels.value.configuredOnly, tone: undefined }
  if (row.status === 'ready') return { text: labels.value.slotReady, tone: 'ok' as const }
  if (row.status === 'disabled') return { text: labels.value.slotDisabled, tone: undefined }
  if (row.status === 'attention') return { text: labels.value.slotAttention, tone: 'warn' as const }
  return { text: labels.value.slotUnconfigured, tone: row.spec.required ? 'warn' as const : undefined }
}

function openDrawer(channel: AccountChannel) {
  deleting.value = undefined
  tested.value = undefined
  success.value = undefined
  actionError.value = undefined
  guidedSlotId.value = ''
  inspectedChannelId.value = channel.channelId
  editing.value = undefined
  newKey.value = undefined
  invalid.value = false
  keyInvalid.value = false
}

function openSlotGuide(slot: KnownModelSlot, channel?: Extract<AccountChannel, { track: 'api' }>) {
  managedDraft.value = channel
  cancelAdding()
  inspectedChannelId.value = ''
  editing.value = undefined
  newKey.value = undefined
  guidedSlotId.value = slot
}

function closeDrawer() {
  managedDraft.value = undefined
  deleting.value = undefined
  tested.value = undefined
  inspectedChannelId.value = ''
  guidedSlotId.value = ''
  editing.value = undefined
  newKey.value = undefined
  invalid.value = false
  keyInvalid.value = false
}

function begin(channel: AccountChannel) {
  if (!canRoute(channel)) return
  guidedSlotId.value = ''
  inspectedChannelId.value = channel.channelId
  adding.value = false
  addingForSlot.value = ''
  newKey.value = undefined
  invalid.value = false
  keyInvalid.value = false
  actionError.value = undefined
  success.value = undefined
  const aliases = channel.track === 'api'
    ? data.value?.canManagePublic ? aliasText(channel.aliases) : channel.aliases.model ?? ''
    : ''
  editing.value = { channel, priority: channel.priority, weight: channel.weight, aliases }
}

function create(channelId?: string) {
  if (!data.value?.canManagePublic) return
  invalid.value = false
  keyInvalid.value = false
  editing.value = undefined
  guidedSlotId.value = ''
  actionError.value = undefined
  success.value = undefined
  if (channelId) {
    inspectedChannelId.value = channelId
    adding.value = false
    addingForSlot.value = ''
    newKey.value = { channelId, keyId: '', credentialRef: '' }
  } else {
    activeTab.value = 'channels'
    adding.value = true
    pickingSlot.value = !!webEnabled.value
    chosenSlot.value = slotRows.value.find(row => capabilityFor(row.spec.id)?.canCreate)?.spec.id ?? 'model'
    addingForSlot.value = ''
    newKey.value = undefined
  }
}

function createForSlot(row: SlotRow) {
  if (!data.value?.canManagePublic) return
  pickingSlot.value = false
  invalid.value = false
  keyInvalid.value = false
  editing.value = undefined
  guidedSlotId.value = ''
  inspectedChannelId.value = ''
  actionError.value = undefined
  success.value = undefined
  activeTab.value = 'channels'
  const nextPriority = row.channels.length ? Math.max(...row.channels.map((c) => c.channel.priority)) + 1 : 0
  const slug = row.spec.id.replaceAll('.', '-')
  newChannel.value = {
    channelId: `${slug}-${nextPriority + 1}`,
    provider: row.spec.defaultProvider,
    endpointRef: row.endpointRefs[0] ?? '',
    priority: nextPriority,
    weight: 1,
    enabled: true,
    aliases: `${row.spec.id} = `,
  }
  addingForSlot.value = row.spec.id
  adding.value = true
}

function cancelAdding() {
  adding.value = false
  addingForSlot.value = ''
}

function switchToPrivateModels() {
  closeDrawer()
  activeTab.value = 'private'
}

function resetFilters() {
  categoryFilter.value = 'all'
  statusFilter.value = 'all'
  searchText.value = ''
}

async function act(input: object, done: 'saved' | 'probed') {
  if (busy.value) return false
  busy.value = true
  actionError.value = undefined
  success.value = undefined
  try {
    await post(accountPoolPath, input, [accountPoolTag])
    consoleQueries.invalidate([poolTag])
    success.value = done
    return true
  } catch (cause) {
    actionError.value = cause
    return false
  } finally { busy.value = false }
}

async function submitManaged(input: ManagedChange): Promise<ManagedResult> {
  if (busy.value || !data.value?.canManagePublic) throw new Error('unavailable')
  busy.value = true
  actionError.value = undefined
  success.value = undefined
  tested.value = undefined
  try {
    const result = await post<ManagedResult>(accountPoolPath, input, [accountPoolTag, poolTag])
    if (input.action !== 'slot-test') success.value = 'saved'
    return result
  } catch (cause) {
    consoleQueries.invalidate([accountPoolTag, poolTag])
    throw cause
  } finally { busy.value = false }
}

async function changeChannel(channel: AccountChannel, action: 'slot-delete' | 'slot-test' | 'toggle-channel') {
  if (channel.source !== 'web' || !channel.revision) return
  const channelId = channel.channelId
  const expectedRevision = action === 'slot-delete' ? deleting.value?.revision : channel.revision
  if (expectedRevision === undefined) return
  deleting.value = undefined
  try {
    const result = await submitManaged(action === 'toggle-channel'
      ? { action, channelId, expectedRevision, enabled: !channel.enabled } : { action, channelId, expectedRevision })
    if (channelId !== inspectedChannelId.value) return
    if (action === 'slot-delete') closeDrawer()
    if (action === 'slot-test') tested.value = result
  } catch (cause) { actionError.value = cause }
}

function usageLabel(id: string) {
  if (id.startsWith('private-v1:')) return t('privateModels.usageAccount')
  if (id.startsWith('shared-v1:') || id.startsWith('v8-')) {
    return apiChannels.value.find(c => id === c.channel.channelId)?.meta.displayName ?? labels.value.sharedAccount
  }
  return id
}

async function saveRouting() {
  const draft = editing.value
  if (!draft || !canRoute(draft.channel)) return
  invalid.value = false
  let aliases: Record<string, string>
  try {
    if (!Number.isSafeInteger(draft.priority) || draft.priority < 0 ||
      !Number.isSafeInteger(draft.weight) || draft.weight < 1 || draft.weight > 100) throw new Error('invalid_route')
    if (data.value?.canManagePublic) aliases = readAliases(draft.aliases)
    else if (draft.channel.track === 'api' && draft.channel.aliases.model) {
      const model = draft.aliases.trim()
      if (!model || [...model].length > 128) throw new Error('invalid_route')
      aliases = { model }
    } else aliases = {}
  } catch {
    invalid.value = true
    return
  }
  if (await act({ action: 'route', channelId: draft.channel.channelId, priority: draft.priority, weight: draft.weight, aliases }, 'saved')) {
    editing.value = undefined
  }
}

async function addChannel() {
  if (!data.value?.canManagePublic) return
  const draft = newChannel.value
  invalid.value = false
  try {
    if (!await act({ action: 'add-channel', ...draft, aliases: readAliases(draft.aliases) }, 'saved')) return
    newChannel.value = blankChannel()
    adding.value = false
    addingForSlot.value = ''
    await refresh()
  } catch { invalid.value = true }
}

async function addKey() {
  if (!data.value?.canManagePublic || !newKey.value) return
  keyInvalid.value = !newKey.value.keyId.trim() || !/^env:SHILOH_MODEL_[A-Z0-9_]+$/.test(newKey.value.credentialRef)
  if (keyInvalid.value) return
  if (await act({ action: 'add-key', ...newKey.value }, 'saved')) {
    newKey.value = undefined
    keyInvalid.value = false
    await refresh()
  }
}

function keyAction(action: 'probe' | 'enable' | 'disable', key: AccountKey) {
  if (!data.value?.canManagePublic) return
  invalid.value = false
  return act({ action, channelId: key.channelId, keyId: key.keyId }, action === 'probe' ? 'probed' : 'saved')
}
</script>

<template>
  <article v-if="!hidden" class="domain-stack pool-root" aria-labelledby="platform-accounts-heading">
    <div class="wb-status-bar">
      <div class="wb-status-bar-main">
        <span class="wb-dot" :data-tone="enabledChannelCount > 0 ? 'ok' : 'warn'" aria-hidden="true" />
        <strong id="platform-accounts-heading">{{ labels.title }}</strong>
        <template v-if="data?.dailyBudgets">
          <span class="domain-muted">·</span>
          <span>{{ budgetLabels.publicRemaining }} <strong class="domain-numeric">{{ data.dailyBudgets.publicRemaining }}</strong></span>
          <span class="domain-muted">· {{ budgetLabels.reset }} {{ formatDate(locale, data.dailyBudgets.resetsAt) }}</span>
        </template>
      </div>
      <div class="domain-actions">
        <button class="domain-button" type="button" :disabled="loading || busy" @click="refresh">
          <RefreshCw :size="13" aria-hidden="true" />{{ labels.refresh }}
        </button>
        <button
          v-if="data?.canManagePublic && !adding"
          class="domain-button"
          data-tone="brand"
          type="button"
          :disabled="busy"
          @click="create()"
        >
          <Plus :size="14" aria-hidden="true" />{{ labels.addChannel }}
        </button>
      </div>
    </div>

    <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
    <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
    <p v-if="actionError && !inspectedEntry" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <p v-if="success && !inspectedEntry" class="domain-notice" role="status">{{ labels[success] }}</p>

    <template v-if="data">
      <section v-if="data.dailyBudgets" class="domain-stack" aria-labelledby="model-budget-heading">
        <div class="wb-kpi-grid">
          <div class="wb-kpi">
            <span class="wb-kpi-label" id="model-budget-heading">{{ budgetLabels.shared }}</span>
            <strong class="wb-kpi-value" :data-tone="data.dailyBudgets.public.remaining > 0 ? 'brand' : 'warn'">
              {{ data.dailyBudgets.public.remaining }}
            </strong>
            <span class="wb-kpi-sub">
              {{ budgetLabels.used }} {{ data.dailyBudgets.public.used }} / {{ budgetLabels.limit }} {{ data.dailyBudgets.public.limit }}
              <template v-if="data.dailyBudgets.public.held"> · {{ budgetLabels.held }} {{ data.dailyBudgets.public.held }}</template>
            </span>
          </div>
          <div v-if="data.dailyBudgets.personal" class="wb-kpi">
            <span class="wb-kpi-label">{{ budgetLabels.personal }}</span>
            <strong class="wb-kpi-value" :data-tone="data.dailyBudgets.personal.remaining > 0 ? 'ok' : 'warn'">
              {{ data.dailyBudgets.personal.remaining }}
            </strong>
            <span class="wb-kpi-sub">
              {{ budgetLabels.used }} {{ data.dailyBudgets.personal.used }} / {{ budgetLabels.limit }} {{ data.dailyBudgets.personal.limit }}
              <template v-if="data.dailyBudgets.personal.held"> · {{ budgetLabels.held }} {{ data.dailyBudgets.personal.held }}</template>
            </span>
          </div>
          <div class="wb-kpi">
            <span class="wb-kpi-label">{{ data.canManagePublic ? labels.kpiSlotCoverage : labels.kpiActiveChannels }}</span>
            <strong v-if="data.canManagePublic" class="wb-kpi-value" :data-tone="unconfiguredSlotCount === 0 ? 'ok' : undefined">
              {{ configuredSlotCount }} / {{ slotRows.length }}
            </strong>
            <strong v-else class="wb-kpi-value">{{ enabledChannelCount }}</strong>
            <span class="wb-kpi-sub">
              <template v-if="data.canManagePublic">
                {{ (unconfiguredSlotCount > 0 ? labels.kpiSlotCoverageSub : labels.kpiSlotCoverageAll)
                  .replace('{channels}', String(enabledChannelCount))
                  .replace('{missing}', String(unconfiguredSlotCount)) }}
              </template>
              <template v-else>{{ labels.api }} {{ apiChannels.length }}</template>
            </span>
          </div>
          <div class="wb-kpi">
            <span class="wb-kpi-label">{{ data.canManagePublic ? labels.kpiHealthyKeys : labels.kpiResetAt }}</span>
            <strong v-if="data.canManagePublic" class="wb-kpi-value" :data-tone="activeKeyCount === totalKeyCount && totalKeyCount > 0 ? 'ok' : 'warn'">
              {{ activeKeyCount }} / {{ totalKeyCount }}
            </strong>
            <strong v-else class="wb-kpi-value pool-kpi-time">{{ formatDate(locale, data.dailyBudgets.resetsAt) }}</strong>
            <span class="wb-kpi-sub">{{ budgetLabels.reset }} {{ formatDate(locale, data.dailyBudgets.resetsAt) }}</span>
          </div>
        </div>
        <details class="domain-details pool-budget-details">
          <summary>{{ budgetLabels.title }} · {{ budgetLabels.publicRemaining }} {{ data.dailyBudgets.publicRemaining }}</summary>
          <div class="wb-table-wrap pool-budget-table-wrap">
            <table class="wb-table">
              <thead>
                <tr>
                  <th scope="col">{{ budgetLabels.type }}</th>
                  <th scope="col" class="num">{{ budgetLabels.limit }}</th>
                  <th scope="col" class="num">{{ budgetLabels.used }}</th>
                  <th scope="col" class="num">{{ budgetLabels.held }}</th>
                  <th scope="col" class="num">{{ budgetLabels.remaining }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="key in (['public', 'personal'] as const)" :key="key" v-show="data.dailyBudgets[key]">
                  <th scope="row">{{ key === 'public' ? budgetLabels.shared : budgetLabels.personal }}</th>
                  <td class="num">{{ data.dailyBudgets[key]?.limit }}</td>
                  <td class="num">{{ data.dailyBudgets[key]?.used }}</td>
                  <td class="num">{{ data.dailyBudgets[key]?.held }}</td>
                  <td class="num"><strong>{{ data.dailyBudgets[key]?.remaining }}</strong></td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
      </section>

      <nav class="wb-tabs" role="tablist" :aria-label="labels.title">
        <button
          v-for="tab in availableTabs"
          :key="tab.id"
          type="button"
          class="wb-tab"
          role="tab"
          :aria-selected="activeTab === tab.id"
          @click="activeTab = tab.id"
        >
          <span>{{ tab.label }}</span>
          <span v-if="tab.count !== undefined" class="wb-tab-count">{{ tab.count }}</span>
        </button>
      </nav>

      <!-- Tab 1: Shared API Channels -->
      <section v-if="activeTab === 'channels'" class="domain-stack">
        <form v-if="webEnabled && adding && pickingSlot" class="sh-card domain-section pool-route" @submit.prevent="openSlotGuide(chosenSlot)">
          <label class="domain-field pool-aliases">{{ labels.selectSlot }}
            <select v-model="chosenSlot" class="domain-input" required>
              <option v-for="row in slotRows" :key="row.spec.id" :value="row.spec.id"
                :disabled="capabilityFor(row.spec.id)?.canCreate === false">{{ row.copy.name }}</option>
            </select>
          </label>
          <div class="domain-actions pool-aliases">
            <button class="domain-button" data-tone="brand" type="submit" :disabled="busy || capabilityFor(chosenSlot)?.canCreate === false">{{ labels.configureNow }}</button>
            <button v-if="data.endpointRefs?.length" class="domain-button" type="button" @click="pickingSlot = false">{{ labels.useHost }}</button>
            <button class="wb-ghost-btn" type="button" @click="cancelAdding">{{ t('common.cancel') }}</button>
          </div>
        </form>
        <form v-else-if="data.canManagePublic && adding" class="sh-card domain-section pool-route" @submit.prevent="addChannel">
          <div class="domain-row domain-split pool-aliases">
            <h3>
              {{ addingForSlot
                ? labels.addChannelFor.replace('{slot}', currentSlots[addingForSlot].name)
                : labels.addChannel }}
            </h3>
            <button class="wb-ghost-btn" type="button" :disabled="busy" @click="cancelAdding">{{ t('common.cancel') }}</button>
          </div>
          <label class="domain-field">{{ labels.channelId }}
            <input v-model.trim="newChannel.channelId" class="domain-input" :placeholder="labels.channelIdPlaceholder" required />
          </label>
          <label class="domain-field">{{ labels.provider }}
            <input v-model.trim="newChannel.provider" class="domain-input" required />
          </label>
          <label class="domain-field pool-aliases">{{ labels.endpoint }}
            <select v-model="newChannel.endpointRef" class="domain-input" required>
              <option disabled value="">{{ data.endpointRefs?.length ? labels.choose : labels.configure }}</option>
              <optgroup v-for="group in endpointGroups" :key="group.id" :label="group.label">
                <option v-for="endpoint in group.refs" :key="endpoint" :value="endpoint">{{ formatEndpointOption(endpoint) }}</option>
              </optgroup>
            </select>
          </label>
          <label class="domain-field">{{ labels.priority }}<input v-model.number="newChannel.priority" class="domain-input" type="number" min="0" required /></label>
          <label class="domain-field">{{ labels.weight }}<input v-model.number="newChannel.weight" class="domain-input" type="number" min="1" max="100" required /></label>
          <label class="domain-field pool-aliases">{{ labels.aliases }}<textarea v-model="newChannel.aliases" class="domain-input" rows="2" maxlength="33280"></textarea></label>
          <p v-if="invalid" class="domain-error pool-aliases" role="alert">{{ labels.invalid }}</p>
          <div class="domain-actions pool-aliases">
            <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
            <button v-if="webEnabled" class="domain-button" type="button" @click="pickingSlot = true">{{ labels.useWeb }}</button>
            <button class="domain-button" type="button" :disabled="busy" @click="cancelAdding">{{ t('common.cancel') }}</button>
          </div>
        </form>

        <!-- Owner View: Capability-Slot-Grouped Matrix -->
        <template v-if="data.canManagePublic">
          <div class="pool-filter-bar">
            <div class="pool-filter-row">
              <div class="wb-pills" role="group" :aria-label="labels.status">
                <button
                  type="button"
                  class="wb-pill"
                  :aria-pressed="statusFilter === 'all'"
                  @click="statusFilter = 'all'"
                >
                  <span>{{ labels.statusAll }}</span>
                  <strong class="domain-numeric">{{ slotRows.length }}</strong>
                </button>
                <button
                  type="button"
                  class="wb-pill"
                  :aria-pressed="statusFilter === 'configured'"
                  @click="statusFilter = statusFilter === 'configured' ? 'all' : 'configured'"
                >
                  <span>{{ labels.statusConfigured }}</span>
                  <strong class="domain-numeric">{{ configuredSlotCount }}</strong>
                </button>
                <button
                  type="button"
                  class="wb-pill"
                  :data-tone="unconfiguredSlotCount > 0 ? 'warn' : undefined"
                  :aria-pressed="statusFilter === 'unconfigured'"
                  @click="statusFilter = statusFilter === 'unconfigured' ? 'all' : 'unconfigured'"
                >
                  <span>{{ labels.statusUnconfigured }}</span>
                  <strong class="domain-numeric">{{ unconfiguredSlotCount }}</strong>
                </button>
              </div>
              <input
                v-model="searchText"
                type="search"
                class="wb-search"
                :placeholder="labels.searchPlaceholder"
                :aria-label="labels.searchPlaceholder"
              />
            </div>

            <div class="wb-pills" role="group" :aria-label="labels.api">
              <button
                type="button"
                class="wb-pill"
                :aria-pressed="categoryFilter === 'all'"
                @click="categoryFilter = 'all'"
              >
                <span>{{ labels.filterAll }}</span>
              </button>
              <button
                v-for="cat in categorySummaries"
                :key="cat.id"
                type="button"
                class="wb-pill"
                :aria-pressed="categoryFilter === cat.id"
                @click="categoryFilter = categoryFilter === cat.id ? 'all' : cat.id"
              >
                <span>{{ cat.label }}</span>
                <strong class="domain-numeric">{{ cat.done }}/{{ cat.total }}</strong>
              </button>
            </div>
          </div>

          <div v-if="!visibleSlotGroups.length && !visibleCustomChannels.length" class="domain-empty-box">
            <p>{{ labels.noCategoryMatch }}</p>
            <button type="button" class="domain-button" @click="resetFilters">{{ labels.showAllCategories }}</button>
          </div>

          <section
            v-for="group in visibleSlotGroups"
            :key="group.id"
            class="domain-stack slot-group"
            :data-testid="`slot-group-${group.id}`"
          >
            <div class="wb-section-head">
              <h3 class="wb-section-title">
                <component :is="categoryIcon(group.id)" :size="15" aria-hidden="true" />
                <span>{{ group.label }}</span>
              </h3>
              <span class="domain-badge" :data-tone="group.done === group.total ? 'ok' : undefined">
                {{ labels.slotGroupProgress.replace('{done}', String(group.done)).replace('{total}', String(group.total)) }}
              </span>
            </div>

            <div class="slot-grid">
              <article
                v-for="row in group.slots"
                :key="row.spec.id"
                class="slot-card"
                :class="{ 'is-unconfigured': row.status === 'missing', 'is-required-missing': row.status === 'missing' && row.spec.required }"
                :data-testid="`model-slot-${row.spec.id}`"
                :data-slot-status="row.status"
              >
                <div class="slot-card-head">
                  <div class="slot-card-title">
                    <span
                      class="wb-dot"
                      :data-tone="row.status === 'ready' ? 'ok' : row.status === 'attention' || (row.status === 'missing' && row.spec.required) ? 'warn' : undefined"
                      aria-hidden="true"
                    />
                    <strong class="domain-truncate">{{ row.copy.name }}</strong>
                    <span v-if="row.spec.required" class="domain-badge" data-tone="brand">{{ labels.slotRequired }}</span>
                    <span v-else-if="!webEnabled && row.status === 'missing' && row.spec.fallbackTo === 'model'" class="domain-badge">
                      {{ labels.slotFallbackChat }}
                    </span>
                  </div>
                  <div class="domain-actions">
                    <span class="domain-badge" :data-tone="slotStatusBadge(row).tone">
                      {{ slotStatusBadge(row).text }}
                    </span>
                    <button v-if="row.channels.length && webEnabled && capabilityFor(row.spec.id)?.canCreate"
                      type="button" class="wb-ghost-btn" data-tone="brand" :disabled="busy" @click="openSlotGuide(row.spec.id)">
                      <Plus :size="13" aria-hidden="true" />{{ labels.addChannel }}
                    </button>
                    <button
                      v-if="row.status !== 'missing' && row.endpointRefs.length"
                      type="button"
                      class="wb-ghost-btn"
                      data-tone="brand"
                      :disabled="busy"
                      @click="createForSlot(row)"
                    >
                      <Plus :size="13" aria-hidden="true" />{{ labels.addBackup }}
                    </button>
                  </div>
                </div>

                <p class="slot-card-desc">{{ row.copy.purpose }}</p>
                <p v-if="capabilityFor(row.spec.id)?.runtimeSupported === false" class="slot-card-tier">{{ labels.limited }}</p>
                <p v-else-if="capabilityFor(row.spec.id)?.policyEnabled === false" class="slot-card-tier">{{ labels.policyOff }}</p>

                <!-- Configured channels inside this capability slot -->
                <div v-if="row.channels.length" class="slot-channel-list">
                  <div
                    v-for="{ channel, meta, keys } in row.channels"
                    :key="channel.channelId"
                    class="slot-channel-row"
                    :class="{ 'is-selected': inspectedChannelId === channel.channelId }"
                    data-testid="pool-channel-card"
                    role="button"
                    tabindex="0"
                    @click="openDrawer(channel)"
                    @keydown.enter.self="openDrawer(channel)"
                  >
                    <div class="slot-channel-main">
                      <span class="domain-badge" :data-tone="channel.priority === 0 ? 'brand' : undefined">
                        {{ meta.routeRole }}
                      </span>
                      <div class="slot-channel-info">
                        <span class="slot-channel-model domain-truncate">{{ meta.displayName }}</span>
                        <span v-if="meta.subtitle" class="slot-channel-sub domain-truncate">{{ meta.subtitle }}</span>
                      </div>
                    </div>
                    <div class="slot-channel-meta">
                      <span v-if="channel.credentialConfigured === false" class="domain-badge" data-tone="warn">{{ labels.missingCredential }}</span>
                      <span v-else class="domain-badge" :data-tone="keyHealthBadge(keys).tone">
                        {{ keyHealthBadge(keys).text }}
                      </span>
                      <span v-if="!channel.enabled" class="domain-badge">{{ t('common.off') }}</span>
                      <div class="slot-channel-actions" @click.stop>
                        <button
                          v-if="canRoute(channel)"
                          class="wb-ghost-btn"
                          data-tone="brand"
                          type="button"
                          :disabled="busy"
                          @click="begin(channel)"
                        >
                          {{ labels.route }}
                        </button>
                        <button
                          class="wb-ghost-btn"
                          type="button"
                          :disabled="busy"
                          @click="openDrawer(channel)"
                        >
                          <SlidersHorizontal :size="13" aria-hidden="true" />{{ labels.manage }}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Unconfigured slot guidance & action footer -->
                <div v-else class="slot-empty-foot">
                  <p class="slot-card-tier">{{ labels.recommendPrefix }}{{ row.copy.tier }}</p>
                  <div class="domain-actions">
                    <button v-if="webEnabled && capabilityFor(row.spec.id)?.canCreate !== false"
                      type="button" class="domain-button" data-tone="brand" :disabled="busy"
                      @click="openSlotGuide(row.spec.id)">
                      <Plus :size="13" aria-hidden="true" />{{ labels.configureNow }}
                    </button>
                    <button
                      v-if="row.endpointRefs.length"
                      type="button"
                      class="domain-button"
                      data-tone="brand"
                      :disabled="busy"
                      @click="createForSlot(row)"
                    >
                      <Plus :size="13" aria-hidden="true" />{{ labels.bindNow }}
                    </button>
                    <button
                      v-if="!webEnabled || capabilityFor(row.spec.id)?.canCreate === false"
                      type="button"
                      class="wb-ghost-btn"
                      data-tone="brand"
                      @click="openSlotGuide(row.spec.id)"
                    >
                      <BookOpen :size="13" aria-hidden="true" />{{ labels.setupGuide }}
                    </button>
                    <button
                      v-if="row.spec.id === 'model' && data.canUsePrivate"
                      type="button"
                      class="wb-ghost-btn"
                      @click="switchToPrivateModels"
                    >
                      {{ labels.usePrivateInstead }}
                    </button>
                  </div>
                </div>
              </article>
            </div>
          </section>

          <!-- Extra custom / non-standard channels (if any) -->
          <section v-if="visibleCustomChannels.length" class="domain-stack slot-group" data-testid="slot-group-other">
            <div class="wb-section-head">
              <h3 class="wb-section-title">
                <Layers :size="15" aria-hidden="true" />
                <span>{{ labels.categoryOther }}</span>
              </h3>
              <span class="domain-badge">{{ labels.slotChannelCount.replace('{count}', String(visibleCustomChannels.length)) }}</span>
            </div>
            <div class="wb-table-wrap">
              <table class="wb-table">
                <thead>
                  <tr>
                    <th scope="col">{{ labels.colChannel }}</th>
                    <th scope="col">{{ labels.colRouting }}</th>
                    <th scope="col">{{ labels.colKeys }}</th>
                    <th scope="col">{{ labels.colStatus }}</th>
                    <th scope="col" class="col-actions">{{ labels.colActions }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="{ channel, meta, keys } in visibleCustomChannels"
                    :key="channel.channelId"
                    class="is-clickable"
                    :class="{ 'is-selected': inspectedChannelId === channel.channelId }"
                    data-testid="pool-channel-card"
                    @click="openDrawer(channel)"
                  >
                    <td>
                      <span class="wb-cell-title">{{ meta.title }}</span>
                      <span class="wb-cell-sub">
                        {{ providerLabel(channel.provider) }}<template v-if="meta.subtitle"> · {{ meta.subtitle }}</template>
                      </span>
                    </td>
                    <td>
                      <span class="domain-badge">{{ meta.routeRole }}</span>
                      <span class="domain-muted pool-weight"> {{ labels.weight }} {{ channel.weight }}</span>
                    </td>
                    <td>
                      <span class="domain-badge" :data-tone="keyHealthBadge(keys).tone">
                        {{ keyHealthBadge(keys).text }}
                      </span>
                    </td>
                    <td>
                      <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">
                        {{ t(channel.enabled ? 'common.on' : 'common.off') }}
                      </span>
                    </td>
                    <td class="col-actions" @click.stop>
                      <button
                        v-if="canRoute(channel)"
                        class="wb-ghost-btn"
                        data-tone="brand"
                        type="button"
                        :disabled="busy"
                        @click="begin(channel)"
                      >
                        {{ labels.route }}
                      </button>
                      <button
                        class="wb-ghost-btn"
                        type="button"
                        :disabled="busy"
                        @click="openDrawer(channel)"
                      >
                        <SlidersHorizontal :size="13" aria-hidden="true" />{{ labels.manage }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </template>

        <!-- Member View (non-owner): Shared channels available to member -->
        <template v-else>
          <div v-if="apiChannels.length > 3" class="wb-toolbar">
            <span class="wb-section-title">{{ labels.api }} ({{ filteredMemberChannels.length }})</span>
            <input
              v-model="searchText"
              type="search"
              class="wb-search"
              :placeholder="labels.searchPlaceholder"
              :aria-label="labels.searchPlaceholder"
            />
          </div>
          <p v-if="!apiChannels.length" class="domain-empty">{{ t('common.empty') }}</p>
          <div v-else class="wb-table-wrap">
            <table class="wb-table">
              <thead>
                <tr>
                  <th scope="col">{{ labels.colChannel }}</th>
                  <th scope="col">{{ labels.colRouting }}</th>
                  <th scope="col">{{ labels.colStatus }}</th>
                  <th v-if="data.canRoutePublic" scope="col" class="col-actions">{{ labels.colActions }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="{ channel, meta } in filteredMemberChannels"
                  :key="channel.channelId"
                  class="is-clickable"
                  :class="{ 'is-selected': inspectedChannelId === channel.channelId }"
                  data-testid="pool-channel-card"
                  @click="openDrawer(channel)"
                >
                  <td>
                    <span class="wb-cell-title">{{ meta.title }}</span>
                    <span class="wb-cell-sub">{{ providerLabel(channel.provider) }}</span>
                  </td>
                  <td>
                    <span class="domain-badge">{{ meta.routeRole }}</span>
                    <span class="domain-muted pool-weight"> {{ labels.weight }} {{ channel.weight }}</span>
                  </td>
                  <td>
                    <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">
                      {{ t(channel.enabled ? 'common.on' : 'common.off') }}
                    </span>
                  </td>
                  <td v-if="data.canRoutePublic" class="col-actions" @click.stop>
                    <button
                      v-if="canRoute(channel)"
                      class="wb-ghost-btn"
                      data-tone="brand"
                      type="button"
                      :disabled="busy"
                      @click="begin(channel)"
                    >
                      {{ labels.route }}
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </section>

      <!-- Tab 2: Private Models -->
      <section v-else-if="activeTab === 'private' && data.canUsePrivate" class="domain-stack">
        <PlatformPrivateModels :channels="data.privateChannels" />
      </section>

      <!-- Tab 3: CLI Channels -->
      <section v-else-if="activeTab === 'cli' && data.canManagePublic" class="domain-stack">
        <CliChannelPanel v-if="data.management?.cliChannels"
          :inventory="data.cliInventory ?? []" :channels="cliChannels" :submit="submitManaged"
          v-bind="data.cliHostStatus ? { cliHostStatus: data.cliHostStatus } : {}"
          @refresh="refresh" @legacy-route="begin" />
        <p v-else-if="!cliChannels.length" class="domain-empty">{{ t('common.empty') }}</p>
        <div v-else class="wb-table-wrap">
          <table class="wb-table">
            <thead>
              <tr>
                <th scope="col">{{ labels.cli }}</th>
                <th scope="col">{{ labels.colRouting }}</th>
                <th scope="col">{{ labels.colStatus }}</th>
                <th scope="col" class="col-actions">{{ labels.colActions }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="channel in cliChannels"
                :key="channel.channelId"
                class="is-clickable"
                :class="{ 'is-selected': inspectedChannelId === channel.channelId }"
                @click="openDrawer(channel)"
              >
                <td>
                  <span class="wb-cell-title">{{ channel.provider }} · {{ channel.channelId }}</span>
                  <span class="wb-cell-sub">{{ channel.deviceId }} / {{ channel.profileId }}</span>
                </td>
                <td>{{ labels.priority }} {{ channel.priority }} · {{ labels.weight }} {{ channel.weight }}</td>
                <td>
                  <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">
                    {{ t(channel.enabled ? 'common.on' : 'common.off') }}
                  </span>
                </td>
                <td class="col-actions" @click.stop>
                  <button v-if="canRoute(channel)" class="wb-ghost-btn" data-tone="brand" type="button" :disabled="busy" @click="begin(channel)">
                    {{ labels.route }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Tab 4: Hourly Usage -->
      <section v-else-if="activeTab === 'usage'" class="domain-stack" aria-labelledby="platform-accounts-usage">
        <h3 id="platform-accounts-usage" class="wb-section-title">{{ t('privateModels.usage') }}</h3>
        <p v-if="!data.hourly.length" class="domain-empty">{{ t('common.empty') }}</p>
        <div v-else class="wb-table-wrap">
          <table class="wb-table">
            <thead>
              <tr>
                <th scope="col">{{ labels.hour }}</th>
                <th scope="col">{{ labels.account }}</th>
                <th scope="col">{{ labels.model }}</th>
                <th scope="col" class="num">{{ labels.units }}</th>
                <th scope="col" class="num">{{ labels.calls }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in visibleHourly" :key="JSON.stringify([item.hourMs, item.accountId, item.model])">
                <td>{{ formatDate(locale, item.hourMs) }}</td>
                <td>{{ usageLabel(item.accountId) }}</td>
                <td>{{ item.model === 'platform-owner-chat' || (item.accountId.startsWith('shared-v1:') && item.model === 'model') ? t('privateModels.usageChat') : item.model }}</td>
                <td class="num">{{ item.usedUnits.toLocaleString(locale) }}</td>
                <td class="num">{{ item.callCount.toLocaleString(locale) }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="data.hourly.length > HOURLY_PREVIEW_LIMIT" class="pool-usage-toggle">
            <button class="domain-button" type="button" @click="showAllHourly = !showAllHourly">
              {{ showAllHourly ? labels.showLess : labels.showAll.replace('{count}', String(data.hourly.length)) }}
            </button>
          </div>
        </div>
      </section>
    </template>

    <!-- Right-side Detail / Configuration Drawer -->
    <div v-if="inspectedEntry && data" class="wb-drawer-backdrop" @keydown.esc="closeDrawer" @click.self="closeDrawer">
      <aside class="wb-drawer" role="dialog" aria-modal="true" data-testid="pool-channel-drawer">
        <header class="wb-drawer-header">
          <div class="domain-wrap">
            <h2>{{ inspectedEntry.kind === 'api' ? inspectedEntry.meta.title : `${inspectedEntry.channel.provider} · ${inspectedEntry.channel.channelId}` }}</h2>
            <p class="domain-muted">
              <template v-if="inspectedEntry.kind === 'api'">
                {{ categoryLabel(inspectedEntry.meta.category) }} · {{ providerLabel(inspectedEntry.channel.provider) }} · {{ labels.priority }} {{ inspectedEntry.channel.priority }} · {{ labels.weight }} {{ inspectedEntry.channel.weight }}
              </template>
              <template v-else>
                {{ inspectedEntry.channel.deviceId }} / {{ inspectedEntry.channel.profileId }}
              </template>
            </p>
          </div>
          <button type="button" class="wb-ghost-btn" :aria-label="labels.closeDrawer" @click="closeDrawer">
            <X :size="16" />
          </button>
        </header>
        <div class="wb-drawer-body">
          <p v-if="actionError" class="domain-error" role="alert">{{ actionError instanceof ApiError && actionError.status === 409 ? labels.conflict : publicError(locale, actionError) }}</p>
          <p v-if="success" class="domain-notice" role="status">{{ labels[success] }}</p>
          <section v-if="webEnabled && inspectedEntry.kind === 'api' && inspectedEntry.channel.source === 'web'"
            class="pool-drawer-card domain-stack" data-testid="managed-channel">
            <strong class="domain-wrap">{{ inspectedEntry.channel.baseUrl }}</strong>
            <div class="domain-actions">
              <button v-if="inspectedEntry.channel.canEditEndpoint && inspectedEntry.channel.slot"
                type="button" class="domain-button" data-tone="brand" :disabled="busy"
                @click="openSlotGuide(inspectedEntry.channel.slot, inspectedEntry.channel)">{{ labels.editEndpoint }}</button>
              <button v-if="inspectedEntry.channel.canToggle" type="button" class="domain-button" :disabled="busy"
                @click="changeChannel(inspectedEntry.channel, 'toggle-channel')">
                {{ t(inspectedEntry.channel.enabled ? 'common.off' : 'common.on') }}
              </button>
              <button v-if="inspectedEntry.channel.canProbe" type="button" class="domain-button" :disabled="busy"
                @click="changeChannel(inspectedEntry.channel, 'slot-test')">{{ labels.testConnection }}</button>
              <button v-if="inspectedEntry.channel.canDelete && inspectedEntry.channel.revision && !deleting"
                type="button" class="wb-ghost-btn" data-tone="err" :disabled="busy"
                @click="deleting = {channelId: inspectedEntry.channel.channelId, revision: inspectedEntry.channel.revision}">
                {{ labels.deleteChannel }}
              </button>
            </div>
            <p v-if="tested && tested.channelId === inspectedEntry.channel.channelId && tested.revision === inspectedEntry.channel.revision"
              role="status" class="domain-muted">
              {{ tested.inconclusive ? labels.unknownList : !tested.reachable ? labels.notReached : tested.modelListed === null ? labels.unknownList :
                tested.modelListed ? labels.listed : labels.unlisted }} · {{ tested.latencyMs }} ms
            </p>
            <div v-if="deleting?.channelId === inspectedEntry.channel.channelId" class="domain-stack">
              <p role="alert">{{ labels.deleteConfirm }}</p>
              <div class="domain-actions">
                <button type="button" class="domain-button" :disabled="busy" @click="deleting = undefined">{{ t('common.cancel') }}</button>
                <button type="button" class="domain-button" data-tone="err" :disabled="busy"
                  @click="changeChannel(inspectedEntry.channel, 'slot-delete')">{{ labels.deleteChannel }}</button>
              </div>
            </div>
          </section>

          <div class="domain-actions">
            <button
              v-if="canRoute(inspectedEntry.channel) && editing?.channel.channelId !== inspectedEntry.channel.channelId"
              class="domain-button"
              data-tone="brand"
              type="button"
              :disabled="busy"
              @click="begin(inspectedEntry.channel)"
            >
              {{ labels.route }}
            </button>
            <button
              v-if="data.canManagePublic && inspectedEntry.kind === 'api' && inspectedEntry.channel.source !== 'web' && newKey?.channelId !== inspectedEntry.channel.channelId"
              class="domain-button"
              type="button"
              :disabled="busy"
              @click="create(inspectedEntry.channel.channelId)"
            >
              <Plus :size="14" />{{ labels.addKey }}
            </button>
          </div>

          <form
            v-if="editing?.channel.channelId === inspectedEntry.channel.channelId && canRoute(inspectedEntry.channel)"
            class="pool-drawer-card pool-route"
            @submit.prevent="saveRouting"
          >
            <label class="domain-field">{{ labels.priority }}<input v-model.number="editing.priority" class="domain-input" type="number" required min="0" step="1" /></label>
            <label class="domain-field">{{ labels.weight }}<input v-model.number="editing.weight" class="domain-input" type="number" required min="1" max="100" step="1" /></label>
            <label v-if="data.canManagePublic && inspectedEntry.kind === 'api'" class="domain-field pool-aliases">{{ labels.aliases }}
              <textarea v-model="editing.aliases" class="domain-input" rows="4" maxlength="33280"></textarea>
            </label>
            <label v-else-if="inspectedEntry.kind === 'api' && inspectedEntry.channel.aliases.model" class="domain-field pool-aliases">{{ labels.model }}
              <input v-model.trim="editing.aliases" name="model" class="domain-input" maxlength="128" required />
            </label>
            <p v-if="invalid" class="domain-error pool-aliases" role="alert">{{ labels.invalid }}</p>
            <div class="domain-actions pool-aliases">
              <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
              <button class="domain-button" type="button" :disabled="busy" @click="editing = undefined">{{ t('common.cancel') }}</button>
            </div>
          </form>

          <form
            v-if="data.canManagePublic && newKey && newKey.channelId === inspectedEntry.channel.channelId"
            class="pool-drawer-card pool-route"
            @submit.prevent="addKey"
          >
            <label class="domain-field pool-aliases">{{ labels.key }}<input v-model.trim="newKey.keyId" class="domain-input" required @input="keyInvalid = false" /></label>
            <label class="domain-field pool-aliases">{{ labels.reference }}
              <input v-model.trim="newKey.credentialRef" class="domain-input" placeholder="env:SHILOH_MODEL_MAIN" autocomplete="off" required pattern="env:SHILOH_MODEL_[A-Z0-9_]+" @input="keyInvalid = false" />
            </label>
            <p v-if="keyInvalid" class="domain-error pool-aliases" role="alert">{{ labels.keyInvalid }}</p>
            <div class="domain-actions pool-aliases">
              <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
              <button class="domain-button" type="button" :disabled="busy" @click="newKey = undefined; keyInvalid = false">{{ t('common.cancel') }}</button>
            </div>
          </form>

          <section v-if="data.canManagePublic && inspectedEntry.kind === 'api'" class="domain-stack">
            <h3 class="wb-section-title">{{ labels.drawerKeysTitle }} ({{ inspectedEntry.keys.length }})</h3>
            <p v-if="!inspectedEntry.keys.length" class="domain-muted">{{ labels.noKeys }}</p>
            <div v-for="key in inspectedEntry.keys" :key="key.keyId" class="pool-drawer-card domain-stack">
              <div class="domain-row domain-split">
                <div class="domain-row">
                  <strong>{{ keyDisplayName(key) }}</strong>
                  <span class="domain-badge" :data-tone="key.state === 'active' ? 'ok' : key.state === 'cooling' ? 'warn' : 'err'">{{ labels[key.state] }}</span>
                  <span v-if="key.latencyMs > 0" class="domain-muted domain-numeric">{{ key.latencyMs }} ms</span>
                </div>
                <div v-if="inspectedEntry.channel.source !== 'web'" class="domain-actions">
                  <button class="domain-button" type="button" :disabled="busy || !inspectedEntry.channel.enabled || key.state !== 'active'" @click="keyAction('probe', key)">{{ t('models.probe') }}</button>
                  <button class="domain-button" type="button" :disabled="busy" @click="keyAction(key.state === 'active' || key.state === 'cooling' ? 'disable' : 'enable', key)">
                    {{ t(key.state === 'active' || key.state === 'cooling' ? 'common.off' : 'common.on') }}
                  </button>
                </div>
              </div>
              <p class="domain-muted">
                <span v-if="key.changedMs">{{ labels.changed }} {{ formatDate(locale, key.changedMs) }}</span>
                <span v-if="key.cooldownUntil"> · {{ labels.cooldown }} {{ formatDate(locale, key.cooldownUntil) }}</span>
                <span v-if="key.reason"> · {{ labels.reason }} {{ reasonLabel(key.reason) }}</span>
              </p>
            </div>
          </section>
        </div>
      </aside>
    </div>

    <!-- Right-side Unconfigured Slot Setup Guide Drawer -->
    <SharedSlotDrawer v-if="guidedSlot && webEnabled"
      :key="managedDraft?.channelId ?? guidedSlot.spec.id" :spec="guidedSlot.spec" :title="guidedSlot.copy.name"
      v-bind="{ ...(managedDraft ? { channel: managedDraft } : {}), ...(capabilityFor(guidedSlot.spec.id) ? { capability: capabilityFor(guidedSlot.spec.id)! } : {}) }"
      :submit="submitManaged" @close="closeDrawer" />
    <div v-else-if="guidedSlot && data?.canManagePublic" class="wb-drawer-backdrop" @click.self="closeDrawer">
      <aside class="wb-drawer" role="dialog" aria-modal="true" data-testid="pool-slot-guide-drawer">
        <header class="wb-drawer-header">
          <div class="domain-wrap">
            <h2>{{ guidedSlot.copy.name }} · {{ labels.guideTitle }}</h2>
            <p class="domain-muted">{{ categoryLabel(guidedSlot.spec.category) }} · {{ guidedSlot.spec.id }}</p>
          </div>
          <button type="button" class="wb-ghost-btn" :aria-label="labels.closeDrawer" @click="closeDrawer">
            <X :size="16" />
          </button>
        </header>
        <div class="wb-drawer-body">
          <div class="pool-drawer-card domain-stack">
            <strong>{{ labels.guideStatusTitle }}</strong>
            <p class="domain-muted">{{ labels.guideStatusMissing }}</p>
            <p v-if="guidedSlot.spec.required" class="slot-guide-note">{{ labels.guideStatusRequired }}</p>
            <p v-else-if="guidedSlot.spec.fallbackTo === 'model'" class="slot-guide-note">{{ labels.guideStatusFallback }}</p>
          </div>
          <div class="pool-drawer-card domain-stack">
            <strong>{{ labels.guideRecommend }}</strong>
            <p class="domain-muted">{{ guidedSlot.copy.purpose }}</p>
            <p class="slot-card-tier">{{ labels.recommendPrefix }}{{ guidedSlot.copy.tier }}</p>
          </div>
          <div class="domain-stack">
            <strong class="wb-section-title">{{ labels.guideConfigTitle }}</strong>
            <p class="domain-muted">{{ labels.guideConfigHint }}</p>
            <RawContent :text="slotConfigSnippet(guidedSlot.spec)" />
          </div>
          <div v-if="guidedSlot.spec.id === 'model' && data.canUsePrivate" class="domain-actions">
            <button type="button" class="domain-button" data-tone="brand" @click="switchToPrivateModels">
              {{ labels.usePrivateInstead }}
            </button>
          </div>
        </div>
      </aside>
    </div>
  </article>
</template>

<style scoped>
.pool-root { gap: 14px; }
.pool-kpi-time { font-size: 14px; line-height: 1.5; }
.pool-budget-details { padding: 8px 12px; }
.pool-budget-table-wrap { margin-top: 10px; }
.pool-weight { font-size: 12px; margin-inline-start: 4px; }
.pool-filter-bar { display: grid; gap: 8px; }
.pool-filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.wb-pill[data-tone='warn']:not([aria-pressed='true']) {
  border-color: color-mix(in srgb, var(--sh-warn) 45%, var(--sh-border));
  color: var(--sh-warn);
}

.slot-group { gap: 8px; }
.slot-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 420px), 1fr));
  gap: 10px;
}
.slot-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius-md);
  background: var(--sh-card);
  min-width: 0;
}
.slot-card.is-unconfigured {
  border-style: dashed;
  background: color-mix(in srgb, var(--sh-subtle) 55%, var(--sh-card));
}
.slot-card.is-required-missing {
  border-color: color-mix(in srgb, var(--sh-warn) 65%, var(--sh-border));
  background: color-mix(in srgb, var(--sh-warn-soft) 35%, var(--sh-card));
}
.slot-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  min-width: 0;
}
.slot-card-title {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  font-size: 13.5px;
}
.slot-card-desc {
  font-size: 12px;
  color: var(--sh-text-3);
  line-height: 1.45;
}
.slot-card-tier {
  font-size: 12px;
  color: var(--sh-text-2);
}

.slot-channel-list {
  display: grid;
  gap: 4px;
  margin-top: 2px;
}
.slot-channel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 7px 10px;
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius-control);
  background: var(--sh-surface);
  cursor: pointer;
  min-width: 0;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.slot-channel-row:hover {
  border-color: var(--sh-border-strong);
  background: var(--sh-hover);
}
.slot-channel-row.is-selected {
  border-color: var(--sh-brand-border);
  background: var(--sh-brand-soft);
}
.slot-channel-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 160px;
}
.slot-channel-info {
  display: grid;
  gap: 1px;
  min-width: 0;
}
.slot-channel-model {
  font-size: 13px;
  font-weight: 600;
  color: var(--sh-text);
}
.slot-channel-sub {
  font-size: 11.5px;
  color: var(--sh-text-3);
}
.slot-channel-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.slot-channel-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.slot-empty-foot {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: auto;
  padding-top: 8px;
  border-top: 1px dashed var(--sh-border);
}
.slot-guide-note {
  font-size: 12.5px;
  color: var(--sh-text-2);
  line-height: 1.5;
}

.pool-route { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.pool-aliases { grid-column: 1 / -1; }
.pool-drawer-card {
  padding: 12px;
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius-md);
  background: var(--sh-subtle);
}
.pool-usage-toggle {
  padding: 8px 12px;
  border-top: 1px solid var(--sh-border);
}
@media (max-width: 640px) {
  .pool-route { grid-template-columns: minmax(0, 1fr); }
}
</style>
