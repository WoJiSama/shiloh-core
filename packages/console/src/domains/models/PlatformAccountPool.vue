<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { Plus, RefreshCw, SlidersHorizontal, X } from 'lucide-vue-next'
import { ApiError } from '../../lib/api'
import { formatDate, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import {
  accountPoolPath,
  accountPoolTag,
  aliasText,
  describeApiChannel,
  readAliases,
  type AccountChannel,
  type AccountKey,
  type AccountPoolSnapshot,
  type ChannelCategoryId,
  type KnownModelSlot,
} from './platformAccounts'
import PlatformPrivateModels from './PlatformPrivateModels.vue'

const { locale, t } = useUiPreferences()
const { data, loading, error, refresh } = useDomainResource<AccountPoolSnapshot>(accountPoolPath, accountPoolTag)
const copy = {
  'zh-CN': {
    addChannel: '添加渠道',
    addKey: '添加凭据',
    channelId: '渠道标识',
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
    filterAll: '全部',
    searchPlaceholder: '搜索用途、模型名或别名…',
    categoryChat: '对话与推理',
    categoryImages: '生图与改图',
    categoryMemory: '记忆与检索',
    categorySearch: '联网搜索',
    categoryOther: '其他渠道',
    providerOpenai: '文本模型',
    providerImages: '图像模型',
    noCategoryMatch: '当前筛选条件下暂无渠道。',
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
    drawerHint: '点击行内配置或任意渠道查看详情与密钥状态。',
    kpiActiveChannels: '启用渠道',
    kpiHealthyKeys: '健康密钥',
    kpiResetAt: '额度重置',
    tabChannels: '共享渠道',
    tabPrivate: '私有模型',
    tabCli: 'CLI 渠道',
    tabUsage: '用量记录',
    closeDrawer: '关闭',
  },
  en: {
    addChannel: 'Add channel',
    addKey: 'Add credential',
    channelId: 'Channel ID',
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
    filterAll: 'All',
    searchPlaceholder: 'Search purpose, model, or alias…',
    categoryChat: 'Chat & reasoning',
    categoryImages: 'Image tools',
    categoryMemory: 'Memory & retrieval',
    categorySearch: 'Web search',
    categoryOther: 'Other',
    providerOpenai: 'Text API',
    providerImages: 'Image API',
    noCategoryMatch: 'No channels match the current filters.',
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
    drawerHint: 'Select any channel to inspect keys, run probes, or adjust routing.',
    kpiActiveChannels: 'Enabled channels',
    kpiHealthyKeys: 'Ready keys',
    kpiResetAt: 'Budget reset',
    tabChannels: 'Shared channels',
    tabPrivate: 'Private models',
    tabCli: 'CLI channels',
    tabUsage: 'Usage',
    closeDrawer: 'Close',
  },
} as const

const slotNames: Record<'zh-CN' | 'en', Record<KnownModelSlot, string>> = {
  'zh-CN': {
    model: '主对话模型',
    developmentModel: '代码与开发模型',
    textTriggerModel: '轻触发判定模型',
    vision: '识图理解模型',
    personMemoryExtraction: '个人记忆提取',
    midtermSummary: '中期记忆摘要',
    groupMemoryExtraction: '群聊记忆提取',
    'tools.search': '联网搜索模型',
    'tools.images.generation': '文生图',
    'tools.images.edit': '图片编辑',
    'semanticMemory.embedding': '记忆向量化',
    'semanticMemory.rerank': '记忆重排',
  },
  en: {
    model: 'Primary chat',
    developmentModel: 'Coding & dev',
    textTriggerModel: 'Trigger classifier',
    vision: 'Vision',
    personMemoryExtraction: 'Personal memory extraction',
    midtermSummary: 'Mid-term summary',
    groupMemoryExtraction: 'Group memory extraction',
    'tools.search': 'Web search',
    'tools.images.generation': 'Image generation',
    'tools.images.edit': 'Image editing',
    'semanticMemory.embedding': 'Memory embedding',
    'semanticMemory.rerank': 'Memory rerank',
  },
}

const labels = computed(() => locale.value === 'zh-CN' ? copy['zh-CN'] : copy.en)
const currentSlots = computed(() => locale.value === 'zh-CN' ? slotNames['zh-CN'] : slotNames.en)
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
const activeTab = ref<PoolTab>('channels')
const categoryOrder: readonly ChannelCategoryId[] = ['chat', 'images', 'memory', 'search', 'other']
const categoryFilter = ref<'all' | ChannelCategoryId>('all')
const searchText = ref('')
const inspectedChannelId = ref('')

function categoryLabel(id: ChannelCategoryId) {
  if (id === 'chat') return labels.value.categoryChat
  if (id === 'images') return labels.value.categoryImages
  if (id === 'memory') return labels.value.categoryMemory
  if (id === 'search') return labels.value.categorySearch
  return labels.value.categoryOther
}

function providerLabel(provider: string) {
  if (provider === 'openai') return labels.value.providerOpenai
  if (provider === 'images') return labels.value.providerImages
  return provider
}

function formatEndpointOption(ref: string) {
  const match = /^config:(.+):(\d+)$/u.exec(ref)
  if (!match) return ref
  const [, slot, index] = match
  const known = Object.hasOwn(currentSlots.value, slot) ? currentSlots.value[slot as KnownModelSlot] : slot
  return Number(index) > 0 ? `${known} #${Number(index) + 1} (${ref})` : `${known} (${ref})`
}

function formatChannelMeta(channel: Extract<AccountChannel, { track: 'api' }>) {
  const info = describeApiChannel(channel)
  const slotTitle = info.primarySlot ? currentSlots.value[info.primarySlot] : undefined
  const modelName = info.primaryModel
  const title = slotTitle && modelName
    ? `${slotTitle} · ${modelName}`
    : slotTitle || modelName || `${providerLabel(channel.provider)} · ${channel.channelId}`
  const subtitleParts: string[] = []
  if (data.value?.canManagePublic && info.extraAliases.length) {
    const sep = locale.value === 'zh-CN' ? '、' : ', '
    const colon = locale.value === 'zh-CN' ? '：' : ': '
    subtitleParts.push(`${labels.value.aliasLabel}${colon}${info.extraAliases.join(sep)}`)
  }
  if (!info.isAutoChannel) {
    subtitleParts.push(`${labels.value.techId} ${channel.channelId}`)
  }
  const routeRole = channel.priority === 0
    ? labels.value.routePrimary
    : labels.value.routeBackup.replace('{n}', String(channel.priority))
  return {
    ...info,
    title,
    slotTitle,
    subtitle: subtitleParts.join(' · '),
    routeRole,
  }
}

function keyDisplayName(key: AccountKey) {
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
const canRoute = (channel: AccountChannel) => !!data.value?.canRoutePublic && (data.value.canManagePublic || channel.track === 'api')
const reasonLabel = (reason: string) => Object.hasOwn(labels.value, reason)
  ? labels.value[reason as keyof typeof labels.value] : t('common.unknown')

const apiChannels = computed(() => {
  const list = (data.value?.channels ?? []).filter((item): item is Extract<AccountChannel, { track: 'api' }> => item.track === 'api')
  return list
    .map((channel) => ({ channel, meta: formatChannelMeta(channel), keys: keysFor(channel) }))
    .sort((a, b) =>
      categoryOrder.indexOf(a.meta.category) - categoryOrder.indexOf(b.meta.category) ||
      (a.meta.slotTitle ?? '').localeCompare(b.meta.slotTitle ?? '') ||
      a.channel.priority - b.channel.priority ||
      a.meta.primaryModel.localeCompare(b.meta.primaryModel)
    )
})

const cliChannels = computed(() =>
  (data.value?.channels ?? []).filter((item): item is Extract<AccountChannel, { track: 'cli' }> => item.track === 'cli')
)

const apiCategories = computed(() => {
  const counts = new Map<ChannelCategoryId, number>()
  for (const item of apiChannels.value) {
    counts.set(item.meta.category, (counts.get(item.meta.category) ?? 0) + 1)
  }
  return categoryOrder
    .filter((id) => (counts.get(id) ?? 0) > 0)
    .map((id) => ({ id, label: categoryLabel(id), count: counts.get(id) ?? 0 }))
})

const filteredApiChannels = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  return apiChannels.value.filter(({ channel, meta }) => {
    if (categoryFilter.value !== 'all' && meta.category !== categoryFilter.value) return false
    if (!q) return true
    return [meta.title, meta.subtitle, channel.channelId, channel.provider, ...Object.keys(channel.aliases), ...Object.values(channel.aliases)]
      .some((field) => field.toLowerCase().includes(q))
  })
})

const inspectedEntry = computed(() => {
  if (!inspectedChannelId.value) return undefined
  const apiHit = apiChannels.value.find((item) => item.channel.channelId === inspectedChannelId.value)
  if (apiHit) return { kind: 'api' as const, channel: apiHit.channel, meta: apiHit.meta, keys: apiHit.keys }
  const cliHit = cliChannels.value.find((item) => item.channelId === inspectedChannelId.value)
  if (cliHit) return { kind: 'cli' as const, channel: cliHit, keys: [] as AccountKey[] }
  return undefined
})

const enabledChannelCount = computed(() => (data.value?.channels ?? []).filter((item) => item.enabled).length)
const activeKeyCount = computed(() => (data.value?.keys ?? []).filter((key) => key.state === 'active').length)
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
  const ok = keys.filter((k) => k.state === 'active').length
  const cooling = keys.filter((k) => k.state === 'cooling').length
  const text = labels.value.keysSummary.replace('{ok}', String(ok)).replace('{total}', String(keys.length))
  if (ok === keys.length) return { text, tone: 'ok' as const }
  if (ok > 0 || cooling > 0) return { text, tone: 'warn' as const }
  return { text, tone: 'err' as const }
}

function openDrawer(channel: AccountChannel) {
  inspectedChannelId.value = channel.channelId
  editing.value = undefined
  newKey.value = undefined
  invalid.value = false
  keyInvalid.value = false
}

function closeDrawer() {
  inspectedChannelId.value = ''
  editing.value = undefined
  newKey.value = undefined
  invalid.value = false
  keyInvalid.value = false
}

function begin(channel: AccountChannel) {
  if (!canRoute(channel)) return
  inspectedChannelId.value = channel.channelId
  adding.value = false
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
  actionError.value = undefined
  success.value = undefined
  if (channelId) {
    inspectedChannelId.value = channelId
    adding.value = false
    newKey.value = { channelId, keyId: '', credentialRef: '' }
  } else {
    activeTab.value = 'channels'
    adding.value = true
    newKey.value = undefined
  }
}

async function act(input: object, done: 'saved' | 'probed') {
  if (busy.value) return false
  busy.value = true
  actionError.value = undefined
  success.value = undefined
  try {
    await post(accountPoolPath, input, [accountPoolTag])
    success.value = done
    return true
  } catch (cause) {
    actionError.value = cause
    return false
  } finally { busy.value = false }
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
            <span class="wb-kpi-label">{{ labels.kpiActiveChannels }}</span>
            <strong class="wb-kpi-value">{{ enabledChannelCount }}</strong>
            <span class="wb-kpi-sub">{{ labels.api }} {{ apiChannels.length }}</span>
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
        <form v-if="data.canManagePublic && adding" class="sh-card domain-section pool-route" @submit.prevent="addChannel">
          <div class="domain-row domain-split pool-aliases">
            <h3>{{ labels.addChannel }}</h3>
            <button class="wb-ghost-btn" type="button" :disabled="busy" @click="adding = false">{{ t('common.cancel') }}</button>
          </div>
          <label class="domain-field">{{ labels.channelId }}<input v-model.trim="newChannel.channelId" class="domain-input" required /></label>
          <label class="domain-field">{{ labels.provider }}<input v-model.trim="newChannel.provider" class="domain-input" required /></label>
          <label class="domain-field pool-aliases">{{ labels.endpoint }}
            <select v-model="newChannel.endpointRef" class="domain-input" required>
              <option disabled value="">{{ data.endpointRefs?.length ? labels.choose : labels.configure }}</option>
              <option v-for="endpoint in data.endpointRefs" :key="endpoint" :value="endpoint">{{ formatEndpointOption(endpoint) }}</option>
            </select>
          </label>
          <label class="domain-field">{{ labels.priority }}<input v-model.number="newChannel.priority" class="domain-input" type="number" min="0" required /></label>
          <label class="domain-field">{{ labels.weight }}<input v-model.number="newChannel.weight" class="domain-input" type="number" min="1" max="100" required /></label>
          <label class="domain-field pool-aliases">{{ labels.aliases }}<textarea v-model="newChannel.aliases" class="domain-input" rows="2" maxlength="33280"></textarea></label>
          <p v-if="invalid" class="domain-error pool-aliases" role="alert">{{ labels.invalid }}</p>
          <div class="domain-actions pool-aliases">
            <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
            <button class="domain-button" type="button" :disabled="busy" @click="adding = false">{{ t('common.cancel') }}</button>
          </div>
        </form>

        <div v-if="apiChannels.length" class="wb-toolbar">
          <div class="wb-pills" role="group" :aria-label="labels.api">
            <button
              type="button"
              class="wb-pill"
              :aria-pressed="categoryFilter === 'all'"
              @click="categoryFilter = 'all'"
            >
              <span>{{ labels.filterAll }}</span>
              <strong class="domain-numeric">{{ apiChannels.length }}</strong>
            </button>
            <button
              v-for="cat in apiCategories"
              :key="cat.id"
              type="button"
              class="wb-pill"
              :aria-pressed="categoryFilter === cat.id"
              @click="categoryFilter = categoryFilter === cat.id ? 'all' : cat.id"
            >
              <span>{{ cat.label }}</span>
              <strong class="domain-numeric">{{ cat.count }}</strong>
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

        <p v-if="!apiChannels.length" class="domain-empty">{{ t('common.empty') }}</p>
        <div v-else-if="!filteredApiChannels.length" class="domain-empty-box">
          <p>{{ labels.noCategoryMatch }}</p>
          <button type="button" class="domain-button" @click="categoryFilter = 'all'; searchText = ''">{{ labels.showAllCategories }}</button>
        </div>
        <div v-else class="wb-table-wrap">
          <table class="wb-table">
            <thead>
              <tr>
                <th scope="col">{{ labels.colChannel }}</th>
                <th scope="col">{{ labels.colCategory }}</th>
                <th scope="col">{{ labels.colRouting }}</th>
                <th v-if="data.canManagePublic" scope="col">{{ labels.colKeys }}</th>
                <th scope="col">{{ labels.colStatus }}</th>
                <th scope="col" class="col-actions">{{ labels.colActions }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="{ channel, meta, keys } in filteredApiChannels"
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
                <td><span class="domain-badge">{{ categoryLabel(meta.category) }}</span></td>
                <td>
                  <span class="domain-badge">{{ meta.routeRole }}</span>
                  <span class="domain-muted pool-weight"> {{ labels.weight }} {{ channel.weight }}</span>
                </td>
                <td v-if="data.canManagePublic">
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
                    v-if="data.canManagePublic"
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

      <!-- Tab 2: Private Models -->
      <section v-else-if="activeTab === 'private' && data.canUsePrivate" class="domain-stack">
        <PlatformPrivateModels :channels="data.privateChannels" />
      </section>

      <!-- Tab 3: CLI Channels -->
      <section v-else-if="activeTab === 'cli' && data.canManagePublic" class="domain-stack">
        <p v-if="!cliChannels.length" class="domain-empty">{{ t('common.empty') }}</p>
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
                <td>{{ item.accountId.startsWith('private-v1:') ? t('privateModels.usageAccount') : item.accountId }}</td>
                <td>{{ item.model === 'platform-owner-chat' ? t('privateModels.usageChat') : item.model }}</td>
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
    <div v-if="inspectedEntry && data" class="wb-drawer-backdrop" @click.self="closeDrawer">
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
          <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
          <p v-if="success" class="domain-notice" role="status">{{ labels[success] }}</p>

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
              v-if="data.canManagePublic && inspectedEntry.kind === 'api' && newKey?.channelId !== inspectedEntry.channel.channelId"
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
                <div class="domain-actions">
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
  </article>
</template>

<style scoped>
.pool-root { gap: 14px; }
.pool-kpi-time { font-size: 14px; line-height: 1.5; }
.pool-budget-details { padding: 8px 12px; }
.pool-budget-table-wrap { margin-top: 10px; }
.pool-weight { font-size: 12px; margin-inline-start: 4px; }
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
