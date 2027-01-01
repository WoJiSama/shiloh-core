<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { RefreshCw } from 'lucide-vue-next'
import { ApiError } from '../../lib/api'
import { formatDate, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import { accountPoolPath, accountPoolTag, aliasText, readAliases, type AccountChannel, type AccountKey, type AccountPoolSnapshot } from './platformAccounts'
import PlatformPrivateModels from './PlatformPrivateModels.vue'

const { locale, t } = useUiPreferences()
const { data, loading, error, refresh } = useDomainResource<AccountPoolSnapshot>(accountPoolPath, accountPoolTag)
const copy = {
  'zh-CN': {
    addChannel: '添加渠道', addKey: '添加凭据', channelId: '渠道标识', provider: '服务商', endpoint: '已配置的服务地址标识',
    choose: '选择已配置的服务', configure: '请先在宿主机配置模型服务。',
    reference: '填写已绑定的环境变量引用，例如 env:SHILOH_MODEL_API。请勿粘贴密钥。',
    title: '模型号池', refresh: '刷新', api: '共享 API 渠道', cli: 'CLI 渠道', key: '凭据标识', active: '可用', cooling: '冷却中', disabled: '已停用',
    manual: '手动停用', latency: '延迟', status: '状态', reason: '原因', cooldown: '冷却至', changed: '状态更新', route: '编辑路由',
    priority: '优先级', weight: '权重', aliases: '模型别名，每行填写「别名 = 模型」',
    invalid: '请输入有效的优先级、权重和模型。', keyInvalid: '请填写凭据标识，并将引用格式设为 env:SHILOH_MODEL_...（大写字母、数字或下划线）。', account: '账号', model: '模型',
    showAll: '展开全部 {count} 条', showLess: '收起',
    hour: '小时', units: '计费用量', calls: '请求数', saved: '已更新号池', probed: '探测完成',
    unauthorized: '凭据验证失败', arrears: '欠费', banned: '账号被封禁', rate_limited: '请求受限', unavailable: '服务暂不可用',
  },
  en: {
    addChannel: 'Add channel', addKey: 'Add credential', channelId: 'Channel ID', provider: 'Provider', endpoint: 'Configured endpoint ID',
    choose: 'Choose a configured service', configure: 'Set up a model provider on the host first.',
    reference: 'Enter a bound environment reference such as env:SHILOH_MODEL_API. Keep private keys out of this field.',
    title: 'Model account pool', refresh: 'Refresh', api: 'Shared API channels', cli: 'CLI channels', key: 'Credential ID', active: 'Available',
    cooling: 'Cooling down', disabled: 'Disabled', manual: 'Manually disabled', latency: 'Latency', status: 'Status', reason: 'Reason',
    cooldown: 'Cooling until', changed: 'Status updated', route: 'Edit routing', priority: 'Priority', weight: 'Weight',
    aliases: 'Model aliases, one “alias = model” per line', invalid: 'Enter a valid priority, weight, and model.',
    keyInvalid: 'Enter a credential ID and use the format env:SHILOH_MODEL_... (uppercase letters, digits, or underscores).',
    showAll: 'Show all {count} rows', showLess: 'Show fewer',
    account: 'Account', model: 'Model', hour: 'Hour', units: 'Billed units', calls: 'Requests',
    saved: 'Account pool updated', probed: 'Probe complete', unauthorized: 'Credential rejected', arrears: 'Payment overdue',
    banned: 'Account banned', rate_limited: 'Rate limited', unavailable: 'Service unavailable',
  },
} as const
const labels = computed(() => locale.value === 'zh-CN' ? copy['zh-CN'] : copy.en)
const budgetLabels = computed(() => locale.value === 'zh-CN' ? {
  title: '每日模型调用额度', reset: '重置时间', shared: '共享 API', personal: '个人额度',
  limit: '上限', used: '已用', held: '冻结', remaining: '剩余', publicRemaining: '当前可用的共享调用次数'
} : {
  title: 'Daily model call budgets', reset: 'Resets', shared: 'Shared API', personal: 'Personal',
  limit: 'Limit', used: 'Used', held: 'Held', remaining: 'Remaining', publicRemaining: 'Shared calls available to you'
})
const hidden = computed(() => !data.value && error.value instanceof ApiError && [404, 501].includes(error.value.status))
const actionError = shallowRef<unknown>()
const invalid = ref(false)
const keyInvalid = ref(false)
const showAllHourly = ref(false)
const HOURLY_PREVIEW_LIMIT = 10
const success = ref<'saved' | 'probed'>()
const busy = ref(false)
const adding = ref(false)
const blankChannel = () => ({ channelId: '', provider: 'openai', endpointRef: '', priority: 0, weight: 1, enabled: true, aliases: '' })
const newChannel = ref(blankChannel())
const newKey = ref<{ channelId: string; keyId: string; credentialRef: string }>()
const editing = ref<{ channel: AccountChannel; priority: number; weight: number; aliases: string }>()
const publicTracks = computed(() => data.value?.canManagePublic ? ['api', 'cli'] as const : ['api'] as const)
const keysFor = (channel: AccountChannel) => data.value?.keys.filter(key => key.channelId === channel.channelId) ?? []
const canRoute = (channel: AccountChannel) => !!data.value?.canRoutePublic && (data.value.canManagePublic || channel.track === 'api')
const reasonLabel = (reason: string) => Object.hasOwn(labels.value, reason)
  ? labels.value[reason as keyof typeof labels.value] : t('common.unknown')

const visibleHourly = computed(() =>
  showAllHourly.value ? (data.value?.hourly ?? []) : (data.value?.hourly ?? []).slice(0, HOURLY_PREVIEW_LIMIT)
)
function begin(channel: AccountChannel) {
  if (!canRoute(channel)) return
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
  adding.value = !channelId
  newKey.value = channelId ? { channelId, keyId: '', credentialRef: '' } : undefined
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
  <article v-if="!hidden" class="sh-card domain-section" aria-labelledby="platform-accounts-heading">
    <div class="domain-row domain-split">
      <h2 id="platform-accounts-heading">{{ labels.title }}</h2>
      <button class="domain-button" type="button" :disabled="loading || busy" @click="refresh">
        <RefreshCw :size="14" aria-hidden="true" />{{ labels.refresh }}
      </button>
    </div>
    <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
    <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
    <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <p v-if="success" class="domain-muted" role="status">{{ labels[success] }}</p>
    <template v-if="data">
      <section v-if="data.dailyBudgets" class="domain-stack" aria-labelledby="model-budget-heading">
        <div class="domain-row domain-split">
          <h3 id="model-budget-heading">{{ budgetLabels.title }}</h3>
          <p class="domain-muted">{{ budgetLabels.reset }} {{ formatDate(locale, data.dailyBudgets.resetsAt) }}</p>
        </div>
        <div class="domain-table-wrap">
          <table class="domain-table">
            <thead><tr><th scope="col">{{ budgetLabels.title }}</th><th scope="col">{{ budgetLabels.limit }}</th><th scope="col">{{ budgetLabels.used }}</th><th scope="col">{{ budgetLabels.held }}</th><th scope="col">{{ budgetLabels.remaining }}</th></tr></thead>
            <tbody>
              <tr v-for="key in (['public', 'personal'] as const)" :key="key" v-show="data.dailyBudgets[key]">
                <th scope="row">{{ key === 'public' ? budgetLabels.shared : budgetLabels.personal }}</th>
                <td>{{ data.dailyBudgets[key]?.limit }}</td><td>{{ data.dailyBudgets[key]?.used }}</td>
                <td>{{ data.dailyBudgets[key]?.held }}</td><td>{{ data.dailyBudgets[key]?.remaining }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="domain-muted">{{ budgetLabels.publicRemaining }} {{ data.dailyBudgets.publicRemaining }}</p>
      </section>
      <PlatformPrivateModels v-if="data.canUsePrivate" :channels="data.privateChannels" />
      <section v-for="track in publicTracks" :key="track" class="domain-stack">
        <div class="domain-row domain-split">
          <h3>{{ labels[track] }}</h3>
          <button v-if="data.canManagePublic && track === 'api' && !adding" class="domain-button" data-tone="brand" type="button" :disabled="busy" @click="create()">{{ labels.addChannel }}</button>
        </div>
        <form v-if="data.canManagePublic && track === 'api' && adding" class="pool-route" @submit.prevent="addChannel">
          <label>{{ labels.channelId }}<input v-model.trim="newChannel.channelId" class="domain-input" required /></label>
          <label>{{ labels.provider }}<input v-model.trim="newChannel.provider" class="domain-input" required /></label>
          <label class="pool-aliases">{{ labels.endpoint }}
            <select v-model="newChannel.endpointRef" class="domain-input" required>
              <option disabled value="">{{ data.endpointRefs?.length ? labels.choose : labels.configure }}</option>
              <option v-for="endpoint in data.endpointRefs" :key="endpoint" :value="endpoint">{{ endpoint }}</option>
            </select>
          </label>
          <label>{{ labels.priority }}<input v-model.number="newChannel.priority" class="domain-input" type="number" min="0" required /></label>
          <label>{{ labels.weight }}<input v-model.number="newChannel.weight" class="domain-input" type="number" min="1" max="100" required /></label>
          <label class="pool-aliases">{{ labels.aliases }}<textarea v-model="newChannel.aliases" class="domain-input" rows="2" maxlength="33280"></textarea></label>
          <p v-if="invalid" class="domain-error pool-aliases" role="alert">{{ labels.invalid }}</p>
          <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
          <button class="domain-button" type="button" :disabled="busy" @click="adding = false">{{ t('common.cancel') }}</button>
        </form>
        <p v-if="!data.channels.some(channel => channel.track === track)" class="domain-muted">{{ t('common.empty') }}</p>
        <div v-for="channel in data.channels.filter(item => item.track === track)" :key="channel.channelId" class="pool-channel domain-stack">
          <div class="domain-row domain-split">
            <div class="domain-wrap">
              <strong>{{ channel.provider }} · {{ channel.channelId }}</strong>
              <p v-if="channel.track === 'cli'" class="domain-muted">{{ channel.deviceId }} / {{ channel.profileId }}</p>
              <p v-else-if="data.canManagePublic && Object.keys(channel.aliases).length" class="domain-muted">{{ Object.keys(channel.aliases).join(' · ') }}</p>
              <p v-else-if="channel.aliases.model" class="domain-muted">{{ channel.aliases.model }}</p>
              <p class="domain-muted">{{ labels.priority }} {{ channel.priority }} · {{ labels.weight }} {{ channel.weight }}</p>
            </div>
            <div class="domain-actions">
              <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">{{ t(channel.enabled ? 'common.on' : 'common.off') }}</span>
              <button v-if="canRoute(channel)" class="domain-button" type="button" :disabled="busy" @click="begin(channel)">{{ labels.route }}</button>
              <button v-if="data.canManagePublic && channel.track === 'api' && newKey?.channelId !== channel.channelId" class="domain-button" type="button"
                :disabled="busy" @click="create(channel.channelId)">{{ labels.addKey }}</button>
            </div>
          </div>
          <form v-if="editing?.channel.channelId === channel.channelId && canRoute(channel)" class="pool-route" @submit.prevent="saveRouting">
            <label>{{ labels.priority }}<input v-model.number="editing.priority" class="domain-input" type="number" required min="0" step="1" /></label>
            <label>{{ labels.weight }}<input v-model.number="editing.weight" class="domain-input" type="number" required min="1" max="100" step="1" /></label>
            <label v-if="data.canManagePublic && channel.track === 'api'" class="pool-aliases">{{ labels.aliases }}
              <textarea v-model="editing.aliases" class="domain-input" rows="3" maxlength="33280"></textarea>
            </label>
            <label v-else-if="channel.track === 'api' && channel.aliases.model" class="pool-aliases">{{ labels.model }}
              <input v-model.trim="editing.aliases" name="model" class="domain-input" maxlength="128" required />
            </label>
            <p v-if="invalid" class="domain-error pool-aliases" role="alert">{{ labels.invalid }}</p>
            <div class="domain-actions pool-aliases">
              <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
              <button class="domain-button" type="button" :disabled="busy" @click="editing = undefined">{{ t('common.cancel') }}</button>
            </div>
          </form>
          <div v-for="key in data.canManagePublic ? keysFor(channel) : []" :key="key.keyId" class="domain-row domain-split pool-key">
            <div class="domain-wrap">
              <p><strong>{{ labels.key }} {{ key.keyId }}</strong></p>
              <p v-if="key.changedMs" class="domain-muted">{{ labels.changed }} {{ formatDate(locale, key.changedMs) }}</p>
              <p v-if="key.cooldownUntil" class="domain-muted">{{ labels.cooldown }} {{ formatDate(locale, key.cooldownUntil) }}</p>
              <p v-if="key.reason" class="domain-muted">{{ labels.reason }} {{ reasonLabel(key.reason) }}</p>
              <p v-if="key.latencyMs > 0" class="domain-muted">{{ labels.latency }} {{ key.latencyMs }} ms</p>
            </div>
            <div class="domain-actions">
              <span class="domain-badge" :data-tone="key.state === 'active' ? 'ok' : key.state === 'cooling' ? 'warn' : 'err'">{{ labels[key.state] }}</span>
              <button class="domain-button" type="button" :disabled="busy || !channel.enabled || key.state !== 'active'" @click="keyAction('probe', key)">{{ t('models.probe') }}</button>
              <button class="domain-button" type="button" :disabled="busy" @click="keyAction(key.state === 'active' || key.state === 'cooling' ? 'disable' : 'enable', key)">
                {{ t(key.state === 'active' || key.state === 'cooling' ? 'common.off' : 'common.on') }}
              </button>
            </div>
          </div>
          <form v-if="data.canManagePublic && newKey && newKey.channelId === channel.channelId" class="pool-route pool-key" @submit.prevent="addKey">
            <label>{{ labels.key }}<input v-model.trim="newKey.keyId" class="domain-input" required @input="keyInvalid = false" /></label>
            <label class="pool-aliases">{{ labels.reference }}
              <input v-model.trim="newKey.credentialRef" class="domain-input" placeholder="env:SHILOH_MODEL_MAIN" autocomplete="off" required pattern="env:SHILOH_MODEL_[A-Z0-9_]+" @input="keyInvalid = false" />
            </label>
            <p v-if="keyInvalid" class="domain-error pool-aliases" role="alert">{{ labels.keyInvalid }}</p>
            <button class="domain-button" type="submit" :disabled="busy">{{ t('common.save') }}</button>
            <button class="domain-button" type="button" :disabled="busy" @click="newKey = undefined; keyInvalid = false">{{ t('common.cancel') }}</button>
          </form>
        </div>
      </section>
      <section class="domain-stack" aria-labelledby="platform-accounts-usage">
        <h3 id="platform-accounts-usage">{{ t('privateModels.usage') }}</h3>
        <p v-if="!data.hourly.length" class="domain-muted">{{ t('common.empty') }}</p>
        <div v-else class="pool-usage">
          <table>
            <thead><tr><th scope="col">{{ labels.hour }}</th><th scope="col">{{ labels.account }}</th><th scope="col">{{ labels.model }}</th>
              <th scope="col">{{ labels.units }}</th><th scope="col">{{ labels.calls }}</th></tr></thead>
            <tbody>
              <tr v-for="item in visibleHourly" :key="JSON.stringify([item.hourMs, item.accountId, item.model])">
                <td>{{ formatDate(locale, item.hourMs) }}</td>
                <td>{{ item.accountId.startsWith('private-v1:') ? t('privateModels.usageAccount') : item.accountId }}</td>
                <td>{{ item.model === 'platform-owner-chat' ? t('privateModels.usageChat') : item.model }}</td>
                <td>{{ item.usedUnits.toLocaleString(locale) }}</td><td>{{ item.callCount.toLocaleString(locale) }}</td>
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
  </article>
</template>

<style scoped>
.pool-channel { border: 1px solid var(--sh-border); border-radius: var(--sh-radius-control); padding: 12px; }
.pool-key { border-top: 1px solid var(--sh-border); padding-top: 10px; flex-wrap: wrap; }
.pool-route { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.pool-route label { display: grid; gap: 6px; min-width: 0; font-size: 13px; }
.pool-aliases { grid-column: 1 / -1; }
.pool-usage { overflow: auto; }
.pool-usage table { width: 100%; border-collapse: collapse; color: var(--sh-text); font-size: 13px; text-align: start; }
.pool-usage th, .pool-usage td { padding: 8px 10px; border-bottom: 1px solid var(--sh-border); text-align: start; white-space: nowrap; }
.pool-usage th { color: var(--sh-text-2); background: var(--sh-subtle); }
.pool-usage-toggle { padding-top: 8px; }
@media (max-width: 640px) { .pool-route { grid-template-columns: minmax(0, 1fr); } }
</style>
