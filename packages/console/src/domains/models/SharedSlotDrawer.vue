<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { X } from 'lucide-vue-next'
import { RawContent, useUiPreferences } from '../../shared-ui'
import { managedChangeFailure, validRoutingFields, type ManagedChangeFailure } from './managedPoolForm'
import {
  describeApiChannel,
  knownModelSlots,
  slotConfigSnippet,
  type AccountChannel,
  type ManagedChange,
  type ManagedResult,
  type ModelSlotSpec,
  type SlotCapability,
} from './platformAccounts'

const props = defineProps<{
  spec: ModelSlotSpec
  title: string
  channel?: Extract<AccountChannel, { track: 'api' }>
  capability?: SlotCapability
  submit: (input: ManagedChange) => Promise<ManagedResult>
}>()
const emit = defineEmits<{ close: [] }>()
const { locale } = useUiPreferences()
const labels = computed(() => locale.value === 'zh-CN' ? {
  add: '添加共享 API 渠道',
  edit: '编辑共享 API 渠道',
  guide: '配置指引',
  close: '关闭',
  address: 'API 地址',
  addressHelp: '请填写服务商提供的 HTTPS 基础地址，或使用宿主机已允许的本机 HTTP 地址。',
  model: '模型名称',
  key: 'API 密钥',
  keyHelp: '请输入 8 至 8192 个可见 ASCII 字符。',
  keepKey: '留空可保留此地址已保存的密钥。',
  replaceKey: '更改 API 地址时须提供新的密钥。',
  enabled: '启用此渠道',
  advanced: '高级设置',
  priority: '优先级',
  weight: '权重',
  routingHelp: '数值较小的优先。同一优先级按权重分配请求。',
  aliases: '模型别名',
  aliasesHelp: '每行填写一个别名，均指向上方的模型。',
  config: '宿主机配置示例',
  configHelp: '在宿主机配置中添加对应条目并设置环境变量，再重启服务。',
  configureOnHost: '请在宿主机配置此能力的模型。',
  runtimeUnavailable: '此渠道可保存和测试。处理实际请求需服务器支持此能力。',
  policyUnavailable: '请在宿主机启用此能力，使渠道可处理实际请求。',
  atCapacity: '请编辑已有渠道，或查看宿主机配置指引。',
  cancel: '取消',
  save: '保存渠道',
  saving: '保存中…',
  invalidAddress: '请输入有效的 HTTPS 或本机 HTTP 基础地址。',
  invalidModel: '请输入不超过 128 个字符的模型名称。',
  invalidKey: '请输入 8 至 8192 个可见 ASCII 字符作为密钥。',
  invalidRouting: '优先级须为非负整数，权重须为 1 至 100 的整数。',
  invalidAliases: '请填写最多 125 个不重复的别名，每个不超过 128 个字符。请避开内置名称。',
  conflict: '渠道已被更改。请关闭此窗口，刷新后重新打开。',
  permissionDenied: '当前账号无权保存此渠道。',
  invalidRequest: '服务器拒绝了这些设置。请检查 API 地址、模型和密钥。',
  unavailable: '此渠道已不可用。请关闭此窗口并刷新。',
  uncertain: '暂无法确认是否已保存。请刷新号池，核对后再试。',
  uncertainCreate: '暂无法确认是否已保存。请刷新号池并核对新增渠道，再决定是否重试。',
  retrySave: '重试本次保存',
  secureContext: '请通过 HTTPS 打开控制台后添加渠道。',
} : {
  add: 'Add shared API channel',
  edit: 'Edit shared API channel',
  guide: 'Setup guide',
  close: 'Close',
  address: 'API address',
  addressHelp: 'Enter your provider’s HTTPS base address or a loopback HTTP address approved on the host.',
  model: 'Model name',
  key: 'API key',
  keyHelp: 'Use 8–8,192 visible ASCII characters.',
  keepKey: 'Leave blank to keep the key saved for this address.',
  replaceKey: 'Enter a new key when changing the API address.',
  enabled: 'Enable this channel',
  advanced: 'Advanced settings',
  priority: 'Priority',
  weight: 'Weight',
  routingHelp: 'Lower priorities go first. Weights distribute requests at the same priority.',
  aliases: 'Model aliases',
  aliasesHelp: 'Enter one additional name per line. Each name points to the model above.',
  config: 'Host configuration example',
  configHelp: 'Add this entry to the host configuration, set the environment variable, and restart the service.',
  configureOnHost: 'Configure a model for this capability on the host.',
  runtimeUnavailable: 'You can save and test this channel. Live requests require a server that supports this capability.',
  policyUnavailable: 'Enable this capability on the host to use the channel for live requests.',
  atCapacity: 'Edit an existing channel or see the host configuration guide.',
  cancel: 'Cancel',
  save: 'Save channel',
  saving: 'Saving…',
  invalidAddress: 'Enter a valid HTTPS or loopback HTTP base address.',
  invalidModel: 'Enter a model name of up to 128 characters.',
  invalidKey: 'Enter an API key of 8–8,192 visible ASCII characters.',
  invalidRouting: 'Use a whole number of 0 or higher for priority and 1–100 for weight.',
  invalidAliases: 'Use up to 125 unique aliases of 128 characters each. Choose names distinct from built-in names.',
  conflict: 'The channel changed while you were editing. Close this drawer, refresh, and open it again.',
  permissionDenied: 'Your account needs permission to save this channel.',
  invalidRequest: 'The server rejected these settings. Check the API address, model, and key.',
  unavailable: 'This channel is no longer available. Close the drawer and refresh.',
  uncertain: 'The save could not be confirmed. Refresh the pool and check the channel before trying again.',
  uncertainCreate: 'The save could not be confirmed. Refresh the pool and check for the new channel before trying again.',
  retrySave: 'Retry this save',
  secureContext: 'Open the console over HTTPS to add a channel.',
})

const id = useId()
const drawer = ref<HTMLDialogElement>()
const keyInput = ref<HTMLInputElement>()
const channel = props.channel
const spec = props.spec
const revision = channel?.revision
const initialAddress = channel?.baseUrl ?? ''
const presentation = channel ? describeApiChannel(channel) : undefined
const baseUrl = ref(initialAddress)
const model = ref(channel?.model ?? presentation?.primaryModel ?? '')
const enabled = ref(channel?.enabled ?? true)
const priority = ref(channel?.priority ?? 0)
const weight = ref(channel?.weight ?? 1)
const reservedAliases = new Set<string>([...knownModelSlots, 'platform-owner-chat', '__proto__', 'constructor', 'prototype'])
const aliasText = ref(Object.keys(channel?.aliases ?? {}).filter(alias => !reservedAliases.has(alias)).join('\n'))
const advanced = ref<HTMLDetailsElement>()
const busy = ref(false)
type FormIssue = ManagedChangeFailure | 'invalidAddress' | 'invalidModel' | 'invalidKey' | 'invalidRouting' | 'invalidAliases' | 'uncertainCreate' | 'secureContext'
const issue = ref<FormIssue>()
const requiresRefresh = computed(() => issue.value === 'conflict' || issue.value === 'uncertain')
let requestId: string | undefined

const canSave = computed(() => channel
  ? props.channel?.canEditEndpoint === true && revision !== undefined
  : props.capability?.canCreate === true)
const heading = computed(() => canSave.value ? labels.value[channel ? 'edit' : 'add'] : labels.value.guide)
const guideNote = computed(() => props.capability ? labels.value.atCapacity : labels.value.configureOnHost)
const useNote = computed(() => {
  const capability = props.capability
  if (capability && !capability.runtimeSupported) return labels.value.runtimeUnavailable
  if (capability && !capability.policyEnabled) return labels.value.policyUnavailable
  return ''
})

function canonicalAddress(value: string) {
  const address = /^https?:\/\/([^\s/?#]+)[^\s?#]*$/iu.exec(value)
  if (value.length > 2048 || !address || address[1]!.includes('@') ||
      /[\\\x00-\x1f\x7f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(value)) return undefined
  try {
    const url = new URL(value)
    if (url.host === '' || url.port === '0') return undefined
    if (url.protocol === 'http:' && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/iu.test(address[1]!)) return undefined
    if (url.protocol === 'https:') url.hostname = url.hostname.replace(/\.$/u, '')
    const path = url.pathname.replace(/\/+$/u, '')
      .replace(/(?:\/(?:chat\/completions|models|embeddings|rerank|images\/(?:generations|edits)))+$/u, '')
    return `${url.origin}${path.replace(/^\/+/u, '/')}`
  } catch {
    return undefined
  }
}

const savedAddress = canonicalAddress(initialAddress)
const canKeepKey = computed(() => !!channel?.credentialConfigured && !!savedAddress && canonicalAddress(baseUrl.value) === savedAddress)
const keyHelp = computed(() => labels.value[canKeepKey.value ? 'keepKey' : channel?.credentialConfigured ? 'replaceKey' : 'keyHelp'])
const validName = (value: string) => !!value && [...value].length <= 128 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)

onMounted(() => drawer.value?.showModal())
onBeforeUnmount(() => {
  if (keyInput.value) keyInput.value.value = ''
  drawer.value?.close()
})

function close() {
  if (!busy.value) emit('close')
}

function invalid(field: FormIssue) {
  issue.value = field
  if (advanced.value && (field === 'invalidRouting' || field === 'invalidAliases')) advanced.value.open = true
}

async function save() {
  if (!canSave.value || busy.value || requiresRefresh.value) return
  const apiKey = keyInput.value?.value ?? ''
  if (keyInput.value) keyInput.value.value = ''
  const address = baseUrl.value.trim()
  const modelName = model.value.trim()
  const aliases = aliasText.value.split('\n').map(alias => alias.trim()).filter(Boolean)
  if (!canonicalAddress(address)) return invalid('invalidAddress')
  if (!validName(modelName)) return invalid('invalidModel')
  if (apiKey ? !/^[\x21-\x7e]{8,8192}$/u.test(apiKey) : !canKeepKey.value) return invalid('invalidKey')
  if (!validRoutingFields(priority.value, weight.value)) return invalid('invalidRouting')
  if (aliases.length > 125 || new Set(aliases).size !== aliases.length ||
      aliases.some(alias => !validName(alias) || reservedAliases.has(alias))) {
    return invalid('invalidAliases')
  }
  if (!channel && typeof globalThis.crypto?.randomUUID !== 'function') return invalid('secureContext')

  busy.value = true
  issue.value = undefined
  try {
    if (!channel) requestId ??= globalThis.crypto.randomUUID()
    await props.submit({
      action: 'slot-save',
      slot: spec.id,
      ...(channel ? { channelId: channel.channelId } : { requestId }),
      baseUrl: address,
      model: modelName,
      ...(apiKey ? { apiKey } : {}),
      enabled: enabled.value,
      priority: priority.value,
      weight: weight.value,
      ...(channel || aliases.length ? { aliases } : {}),
      expectedRevision: revision ?? 0,
    })
    emit('close')
  } catch (error) {
    const failure = managedChangeFailure(error)
    if (failure !== 'uncertain') requestId = undefined
    issue.value = failure === 'uncertain' && !channel && requestId ? 'uncertainCreate' : failure
  } finally {
    if (keyInput.value) keyInput.value.value = ''
    busy.value = false
  }
}
</script>

<template>
  <dialog
    ref="drawer"
    class="wb-drawer shared-slot-drawer"
    :aria-labelledby="`${id}-title`"
    data-testid="pool-slot-guide-drawer"
    @cancel.prevent="close"
    @click.self="close"
  >
    <header class="wb-drawer-header">
      <div class="domain-wrap">
        <h2 :id="`${id}-title`">{{ heading }}</h2>
        <p class="domain-muted slot-title">{{ title }}</p>
      </div>
      <button class="wb-ghost-btn close-button" type="button" :aria-label="labels.close" :disabled="busy" autofocus @click="close">
        <X :size="17" aria-hidden="true" />
      </button>
    </header>

    <div class="wb-drawer-body">
      <p v-if="canSave && useNote" class="domain-muted slot-use-note">{{ useNote }}</p>
      <form v-if="canSave" class="domain-stack slot-form" :id="`${id}-form`" novalidate @submit.prevent="save">
        <label class="domain-field slot-field">
          {{ labels.address }}
          <input v-model.trim="baseUrl" class="domain-input" name="baseUrl" type="url" inputmode="url"
            placeholder="https://api.example.com/v1" autocomplete="off" spellcheck="false"
            maxlength="2048" required :aria-describedby="`${id}-address-help`" :aria-invalid="issue === 'invalidAddress' || undefined"
            :disabled="busy" />
        </label>
        <p :id="`${id}-address-help`" class="domain-muted field-help">
          {{ labels.addressHelp }}
        </p>
        <label class="domain-field slot-field">
          {{ labels.model }}
          <input v-model.trim="model" class="domain-input" name="model" autocomplete="off" spellcheck="false" required
            :aria-invalid="issue === 'invalidModel' || undefined" :disabled="busy" />
        </label>
        <label class="domain-field slot-field">
          {{ labels.key }}
          <input ref="keyInput" class="domain-input" name="apiKey" type="password" autocomplete="new-password" spellcheck="false"
            minlength="8" maxlength="8192" :required="!canKeepKey" :aria-describedby="`${id}-key-help`"
            :aria-invalid="issue === 'invalidKey' || undefined" :disabled="busy" />
        </label>
        <p :id="`${id}-key-help`" class="domain-muted field-help">{{ keyHelp }}</p>
        <label class="slot-enabled">
          <input v-model="enabled" name="enabled" type="checkbox" :disabled="busy" />
          {{ labels.enabled }}
        </label>

        <details ref="advanced" class="domain-details slot-details">
          <summary>{{ labels.advanced }}</summary>
          <div class="domain-stack detail-content">
            <div class="routing-fields">
              <label class="domain-field slot-field">
                {{ labels.priority }}
                <input v-model.number="priority" class="domain-input" name="priority" type="number" min="0" step="1"
                  :aria-describedby="`${id}-routing-help`" :aria-invalid="issue === 'invalidRouting' || undefined" :disabled="busy" required />
              </label>
              <label class="domain-field slot-field">
                {{ labels.weight }}
                <input v-model.number="weight" class="domain-input" name="weight" type="number" min="1" max="100" step="1"
                  :aria-describedby="`${id}-routing-help`" :aria-invalid="issue === 'invalidRouting' || undefined" :disabled="busy" required />
              </label>
            </div>
            <p :id="`${id}-routing-help`" class="domain-muted field-help">{{ labels.routingHelp }}</p>
            <label class="domain-field slot-field">
              {{ labels.aliases }}
              <textarea v-model="aliasText" class="domain-input" name="aliases" rows="3" spellcheck="false" :disabled="busy"
                :aria-describedby="`${id}-aliases-help`" :aria-invalid="issue === 'invalidAliases' || undefined" />
            </label>
            <p :id="`${id}-aliases-help`" class="domain-muted field-help">{{ labels.aliasesHelp }}</p>
          </div>
        </details>
        <p v-if="issue" class="domain-error" role="alert">{{ labels[issue] }}</p>
      </form>
      <div v-else class="domain-empty-box">
        <p>{{ guideNote }}</p>
      </div>

      <details class="domain-details slot-details">
        <summary>{{ labels.config }}</summary>
        <div class="domain-stack detail-content">
          <p class="domain-muted">{{ labels.configHelp }}</p>
          <RawContent class="slot-snippet" :text="slotConfigSnippet(spec)" />
        </div>
      </details>
    </div>

    <footer v-if="canSave" class="domain-actions drawer-actions">
      <button class="domain-button" type="button" :disabled="busy" @click="close">{{ labels.cancel }}</button>
      <button class="domain-button" data-tone="brand" type="submit" :form="`${id}-form`" :disabled="busy || requiresRefresh">
        {{ busy ? labels.saving : issue === 'uncertainCreate' ? labels.retrySave : labels.save }}
      </button>
    </footer>
  </dialog>
</template>

<style scoped>
.shared-slot-drawer {
  position: fixed;
  inset: 0 0 0 auto;
  max-width: 100%;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  border-inline-start: 1px solid var(--sh-border);
  overflow: hidden;
}
.shared-slot-drawer:not([open]) { display: none; }
.shared-slot-drawer::backdrop { background: var(--sh-backdrop); }
.slot-title { margin-top: 3px; }
.slot-use-note { padding: 9px 11px; border-radius: var(--sh-radius-control); background: var(--sh-subtle); color: var(--sh-text-2); }
.close-button { justify-content: center; min-width: 32px; min-height: 32px; flex: none; }
.slot-form { gap: 12px; }
.slot-field { display: grid; gap: 4px; min-width: 0; color: var(--sh-text-2); font-size: 12.5px; }
.field-help { margin-top: -7px; }
.slot-enabled { display: flex; align-items: center; gap: 7px; font-size: 13px; }
.slot-enabled input { accent-color: var(--sh-brand); }
.slot-details { min-width: 0; background: var(--sh-subtle); }
.slot-details summary { padding-block: 2px; }
.slot-details summary:focus-visible { outline: 2px solid var(--sh-brand); outline-offset: 3px; }
.detail-content { min-width: 0; padding-top: 12px; }
.routing-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.slot-snippet {
  min-width: 0;
  padding: 10px;
  border-radius: var(--sh-radius-control);
  background: var(--sh-card);
  color: var(--sh-text-2);
  font-size: 12px;
}
.drawer-actions {
  flex: none;
  justify-content: flex-end;
  padding: 12px 18px max(12px, env(safe-area-inset-bottom));
  border-top: 1px solid var(--sh-border);
}
@media (max-width: 380px) {
  .wb-drawer-header, .wb-drawer-body, .drawer-actions { padding-inline: 14px; }
}
</style>
