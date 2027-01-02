<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId } from 'vue'
import { BookOpen, Link2, Plus, RefreshCw, Terminal, X } from 'lucide-vue-next'
import { useUiPreferences } from '../../shared-ui'
import { managedChangeFailure, validRoutingFields, type ManagedChangeFailure } from './managedPoolForm'
import type { AccountChannel, CliInventoryItem, ManagedChange, ManagedResult } from './platformAccounts'

type CliChannel = Extract<AccountChannel, { track: 'cli' }>
const props = defineProps<{
  inventory: readonly CliInventoryItem[]
  channels: readonly CliChannel[]
  cliHostStatus?: 'host_config_missing' | 'host_config_unavailable'
  submit: (input: ManagedChange) => Promise<ManagedResult>
}>()
const emit = defineEmits<{ refresh: []; legacyRoute: [channel: CliChannel] }>()

const { locale } = useUiPreferences()
const labels = computed(() => locale.value === 'zh-CN' ? {
  environments: 'CLI 执行环境',
  registered: '已登记渠道',
  registrationHelp: '在号池中登记执行环境及其路由设置。工作流按各步骤选择的环境执行。',
  refresh: '刷新环境',
  guide: '配置指引',
  close: '关闭',
  emptyInventory: '暂无可显示的 CLI 环境。',
  emptyRegistered: '尚未在号池登记 CLI 渠道。',
  hostConfigMissing: '宿主机尚未配置 CLI 环境。',
  hostConfigUnavailable: '暂时无法读取宿主机的 CLI 配置。',
  host: '宿主机',
  isolatedHost: '宿主机隔离环境',
  staticDevice: '已配置设备',
  pairedDevice: '已配对设备',
  workspace: '工作区',
  online: '在线',
  offline: '离线',
  busy: '忙碌',
  presenceUnknown: '在线状态未知',
  workflowReady: '工作流可用',
  workflowUnready: '工作流待配置',
  workflowUnknown: '工作流就绪状态未知',
  readOnly: '只读',
  controlledWrite: '受控写入',
  permissionsUnknown: '权限待核实',
  alreadyRegistered: '已登记',
  deviceDisabled: '设备已停用。',
  profileNotApproved: '此配置档需要审批后方可登记。',
  registrationUnavailable: '此配置档暂无法登记。',
  registerDisabled: '此配置档暂不可用，可登记为停用状态。',
  profileUnavailable: '执行配置档暂不可用。',
  existingChannel: '已有配置',
  cli: 'CLI',
  register: '登记渠道',
  profile: '设备和配置档',
  chooseProfile: '选择执行配置档',
  enableOnRegistration: '登记后启用',
  enabled: '已启用',
  disabled: '已停用',
  enable: '启用',
  disable: '停用',
  edit: '编辑路由',
  priority: '优先级',
  weight: '权重',
  remove: '移除',
  removeQuestion: '从号池移除此渠道？',
  cancel: '取消',
  save: '保存',
  saved: '已更新 CLI 渠道',
  removed: '已移除 CLI 渠道',
  saving: '处理中…',
  invalidRouting: '优先级须为非负整数，权重须为 1 至 100 的整数。',
  selectProfile: '请选择仍可登记的配置档。',
  conflict: '配置已被更改。请刷新后重新选择渠道。',
  invalidRequest: '服务器拒绝了这些设置。请核对配置档、优先级和权重。',
  permissionDenied: '当前账号无权更改 CLI 渠道。',
  unavailable: '此环境或渠道已不可用。请刷新后核对。',
  uncertain: '暂无法确认更改结果。请刷新后核对渠道。',
  hostGuide: '宿主机环境',
  hostGuideText: '请宿主机管理员批准 CLI 工具、工作区和权限档位。',
  deviceGuide: '设备环境',
  deviceGuideText: '在设备页完成配对，批准工作区和 CLI 配置档，然后让设备保持在线。',
  guideFinish: '配置完成后，刷新环境列表，再选择要登记的配置档。',
} : {
  environments: 'CLI execution environments',
  registered: 'Pool registrations',
  registrationHelp: 'Register profiles and their routing settings here. Workflow steps use their own selected environment.',
  refresh: 'Refresh environments',
  guide: 'Setup guide',
  close: 'Close',
  emptyInventory: 'No CLI environments are available to display.',
  emptyRegistered: 'No CLI channels have been registered in this pool.',
  hostConfigMissing: 'No CLI environment is configured on the host.',
  hostConfigUnavailable: 'The host CLI configuration is currently unavailable.',
  host: 'Host',
  isolatedHost: 'Isolated host environment',
  staticDevice: 'Configured device',
  pairedDevice: 'Paired device',
  workspace: 'Workspace',
  online: 'Online',
  offline: 'Offline',
  busy: 'Busy',
  presenceUnknown: 'Connection status unknown',
  workflowReady: 'Ready for workflows',
  workflowUnready: 'Workflow setup needed',
  workflowUnknown: 'Workflow readiness unknown',
  readOnly: 'Read only',
  controlledWrite: 'Controlled write',
  permissionsUnknown: 'Permissions unconfirmed',
  alreadyRegistered: 'Registered',
  deviceDisabled: 'This device is disabled.',
  profileNotApproved: 'Approve this profile before registering it.',
  registrationUnavailable: 'This profile is unavailable for registration.',
  registerDisabled: 'This profile is unavailable and can be registered as disabled.',
  profileUnavailable: 'Execution profile unavailable.',
  existingChannel: 'Previously configured profile',
  cli: 'CLI',
  register: 'Register channel',
  profile: 'Device and profile',
  chooseProfile: 'Choose an execution profile',
  enableOnRegistration: 'Enable on registration',
  enabled: 'Enabled',
  disabled: 'Disabled',
  enable: 'Enable',
  disable: 'Disable',
  edit: 'Edit routing',
  priority: 'Priority',
  weight: 'Weight',
  remove: 'Remove',
  removeQuestion: 'Remove this channel from the pool?',
  cancel: 'Cancel',
  save: 'Save',
  saved: 'CLI channel updated',
  removed: 'CLI channel removed',
  saving: 'Working…',
  invalidRouting: 'Use a whole number of 0 or higher for priority and 1–100 for weight.',
  selectProfile: 'Choose a profile currently available for registration.',
  conflict: 'The setup changed. Refresh the list and select the channel again.',
  invalidRequest: 'The server rejected these settings. Check the profile, priority, and weight.',
  permissionDenied: 'Your account needs permission to change CLI channels.',
  unavailable: 'This environment or channel is unavailable. Refresh the list to check.',
  uncertain: 'The change could not be confirmed. Refresh the list and check the channel.',
  hostGuide: 'Host environment',
  hostGuideText: 'Ask the host administrator to approve the CLI tool, workspace, and permission level.',
  deviceGuide: 'Device environment',
  deviceGuideText: 'Pair the device in Devices, approve its workspace and CLI profile, then bring the device online.',
  guideFinish: 'Refresh environments after setup and choose a profile to register.',
})

const id = useId()
const guide = ref<HTMLDialogElement>()
const registerSelect = ref<HTMLSelectElement>()
const routeForm = ref<HTMLFormElement[]>()
const cancelRemoval = ref<HTMLButtonElement[]>()
const busy = ref(false)
const issue = ref<ManagedChangeFailure | 'invalidRouting' | 'selectProfile'>()
const notice = ref<'saved' | 'removed'>()
const requiresRefresh = computed(() => issue.value === 'conflict' || issue.value === 'uncertain')

type RoutingFields = { priority: number; weight: number }
type ChannelTarget = { channelId: string; expectedRevision: number }
type Editor = ({ kind: 'register'; bindingId: string; enabled: boolean } & RoutingFields)
  | ({ kind: 'route' } & ChannelTarget & RoutingFields)
  | ({ kind: 'remove' } & ChannelTarget)
const editor = ref<Editor>()
const inventoryByBinding = computed(() => new Map(props.inventory.map(item => [item.bindingId, item])))
const registeredBindings = computed(() => new Set(props.channels.map(channel => channel.bindingId)))
const channelRows = computed(() => props.channels.map(channel => ({
  channel, item: channel.bindingId ? inventoryByBinding.value.get(channel.bindingId) : undefined,
})))
const registerGroups = computed(() => {
  const groups = new Map<string, CliInventoryItem[]>()
  for (const item of props.inventory) {
    if (!item.canBind || registeredBindings.value.has(item.bindingId)) continue
    const key = `${item.source}/${item.deviceId}`
    const items = groups.get(key)
    if (items) items.push(item)
    else groups.set(key, [item])
  }
  return [...groups.entries()].map(([key, items]) => ({ key, device: items[0]!, items }))
})
const selectedBinding = computed(() => editor.value?.kind === 'register' ? inventoryByBinding.value.get(editor.value.bindingId) : undefined)
const showGuide = computed(() => !!props.cliHostStatus || !props.inventory.length || props.inventory.some(item => !item.canBind || !bindingCanEnable(item)))
onBeforeUnmount(() => guide.value?.close())

const sourceLabels = {
  host: 'host', 'isolated-host': 'isolatedHost', 'static-device': 'staticDevice', 'paired-device': 'pairedDevice',
} as const

function cliName(adapter: string) {
  switch (adapter) {
    case 'codex': return 'Codex'
    case 'agy': return 'Antigravity'
    case 'dsh':
    case 'deepseekHarness': return 'DeepSeek Harness'
    default: return labels.value.cli
  }
}

function deviceName(item: CliInventoryItem) {
  if (item.source === 'host' && item.deviceLabel === 'Host') return labels.value.host
  if (item.source === 'isolated-host' && item.deviceLabel === 'Isolated host') return labels.value.isolatedHost
  return item.deviceLabel
}

function profileName(item: CliInventoryItem) {
  return item.profileLabel === item.adapter ? cliName(item.adapter) : item.profileLabel
}

function workspaceName(item: CliInventoryItem) {
  return item.workspaceLabel === 'Workspace' ? labels.value.workspace : item.workspaceLabel
}

function presence(item: CliInventoryItem) {
  if (item.online === false) return 'offline'
  if (item.busy === true) return 'busy'
  return item.online === true ? 'online' : 'presenceUnknown'
}

function workflowReadiness(item: CliInventoryItem) {
  if (item.workflowReady === null) return 'workflowUnknown'
  return item.workflowReady ? 'workflowReady' : 'workflowUnready'
}

function bindingCanEnable(item: CliInventoryItem) {
  return item.canBind && item.online === true &&
    (item.source === 'host' || item.source === 'isolated-host' || item.workflowReady === true)
}

function inventoryNote(item: CliInventoryItem) {
  if (item.blockedReason === 'device_disabled') return labels.value.deviceDisabled
  if (item.blockedReason === 'profile_not_approved') return labels.value.profileNotApproved
  if (!item.canBind) return labels.value.registrationUnavailable
  if (!bindingCanEnable(item)) return labels.value.registerDisabled
  return ''
}

function isManaged(channel: CliChannel) {
  return channel.source === 'web' && channel.revision !== undefined
}

function canEditRoute(channel: CliChannel) {
  return channel.canRoute !== false && (channel.source !== 'web' || isManaged(channel))
}

function startEditor(next: Editor) {
  if (busy.value || requiresRefresh.value) return
  issue.value = undefined
  notice.value = undefined
  editor.value = next
}

async function startRegistration() {
  startEditor({ kind: 'register', bindingId: '', priority: 0, weight: 1, enabled: true })
  await nextTick()
  registerSelect.value?.focus()
}

async function startRoute(channel: CliChannel) {
  if (busy.value || !canEditRoute(channel)) return
  if (channel.source !== 'web') {
    emit('legacyRoute', channel)
    return
  }
  if (channel.revision === undefined) return
  startEditor({ kind: 'route', channelId: channel.channelId, expectedRevision: channel.revision, priority: channel.priority, weight: channel.weight })
  await nextTick()
  routeForm.value?.[0]?.querySelector('input')?.focus()
}

async function startRemoval(channel: CliChannel) {
  if (!isManaged(channel) || !channel.canDelete || channel.revision === undefined) return
  startEditor({ kind: 'remove', channelId: channel.channelId, expectedRevision: channel.revision })
  await nextTick()
  cancelRemoval.value?.[0]?.focus()
}

function cancelEditor() {
  editor.value = undefined
  if (!requiresRefresh.value) issue.value = undefined
}

async function submitChange(input: ManagedChange) {
  if (busy.value || requiresRefresh.value) return
  busy.value = true
  issue.value = undefined
  notice.value = undefined
  try {
    await props.submit(input)
    editor.value = undefined
    notice.value = input.action === 'remove-cli-channel' ? 'removed' : 'saved'
  } catch (error) {
    issue.value = managedChangeFailure(error)
  } finally {
    busy.value = false
  }
}

function register() {
  const draft = editor.value
  const binding = selectedBinding.value
  if (busy.value || draft?.kind !== 'register' || requiresRefresh.value) return
  if (!binding?.canBind || registeredBindings.value.has(binding.bindingId)) {
    issue.value = 'selectProfile'
    return
  }
  if (!validRoutingFields(draft.priority, draft.weight)) {
    issue.value = 'invalidRouting'
    return
  }
  return submitChange({
    action: 'add-cli-channel', bindingId: binding.bindingId, enabled: draft.enabled && bindingCanEnable(binding),
    priority: draft.priority, weight: draft.weight, expectedRevision: 0,
  })
}

function saveRoute() {
  const draft = editor.value
  if (busy.value || draft?.kind !== 'route' || requiresRefresh.value) return
  if (!validRoutingFields(draft.priority, draft.weight)) {
    issue.value = 'invalidRouting'
    return
  }
  return submitChange({
    action: 'channel-route', channelId: draft.channelId, expectedRevision: draft.expectedRevision,
    priority: draft.priority, weight: draft.weight,
  })
}

function canToggle(channel: CliChannel) {
  return isManaged(channel) && channel.canToggle === true && (channel.enabled || channel.bindingAvailable === true)
}

function toggle(channel: CliChannel) {
  if (editor.value || !canToggle(channel) || channel.revision === undefined) return
  return submitChange({ action: 'toggle-channel', channelId: channel.channelId, enabled: !channel.enabled, expectedRevision: channel.revision })
}

function remove() {
  const target = editor.value
  if (target?.kind !== 'remove') return
  return submitChange({ action: 'remove-cli-channel', channelId: target.channelId, expectedRevision: target.expectedRevision })
}

function refresh() {
  if (requiresRefresh.value) {
    issue.value = undefined
    editor.value = undefined
  }
  emit('refresh')
}
</script>

<template>
  <div class="domain-stack cli-panel">
    <section class="domain-stack cli-region" :aria-labelledby="`${id}-environments`" data-testid="pool-cli-inventory">
      <div class="wb-section-head">
        <h3 :id="`${id}-environments`" class="wb-section-title"><Terminal :size="16" aria-hidden="true" />{{ labels.environments }}</h3>
        <div class="domain-actions">
          <button v-if="showGuide" type="button" class="wb-ghost-btn" @click="guide?.showModal()">
            <BookOpen :size="14" aria-hidden="true" />{{ labels.guide }}
          </button>
          <button type="button" class="wb-ghost-btn" :disabled="busy" @click="refresh">
            <RefreshCw :size="13" aria-hidden="true" />{{ labels.refresh }}
          </button>
        </div>
      </div>

      <p v-if="!inventory.length" class="domain-empty">
        {{ cliHostStatus === 'host_config_missing' ? labels.hostConfigMissing : cliHostStatus === 'host_config_unavailable' ? labels.hostConfigUnavailable : labels.emptyInventory }}
      </p>
      <template v-else>
        <p v-if="cliHostStatus" class="domain-muted">
          {{ cliHostStatus === 'host_config_missing' ? labels.hostConfigMissing : labels.hostConfigUnavailable }}
        </p>
        <div class="wb-card-grid cli-grid">
          <article v-for="item in inventory" :key="item.bindingId" class="wb-tile cli-tile" data-testid="pool-cli-environment">
            <div class="wb-tile-head tile-head">
              <h4 class="wb-tile-title domain-wrap">{{ deviceName(item) }}</h4>
              <span class="domain-badge" :data-tone="presence(item) === 'online' ? 'ok' : presence(item) === 'presenceUnknown' ? undefined : 'warn'">
                {{ labels[presence(item)] }}
              </span>
            </div>
            <div class="wb-tile-body domain-wrap">
              <p>
                <strong class="profile-name">{{ profileName(item) }}</strong>
                <span v-if="item.profileLabel !== item.adapter">{{ ` · ${cliName(item.adapter)}` }}</span>
                <span v-if="item.version">{{ ` ${item.version.replace(/^(?:codex(?:-cli)?|agy|dsh) /u, '')}` }}</span>
              </p>
              <p>
                {{ workspaceName(item) }}<template v-if="deviceName(item) !== labels[sourceLabels[item.source]]"> · {{ labels[sourceLabels[item.source]] }}</template>
              </p>
            </div>
            <div class="wb-tile-foot inventory-foot">
              <div class="profile-facts">
                <span>{{ labels[workflowReadiness(item)] }}</span>
                <span v-if="item.permissions.readOnly">{{ labels.readOnly }}</span>
                <span v-if="item.permissions.controlledWrite">{{ labels.controlledWrite }}</span>
                <span v-if="!item.permissions.readOnly && !item.permissions.controlledWrite">{{ labels.permissionsUnknown }}</span>
              </div>
              <span v-if="registeredBindings.has(item.bindingId)" class="domain-badge" data-tone="brand">{{ labels.alreadyRegistered }}</span>
            </div>
            <p v-if="inventoryNote(item)" class="domain-muted inventory-note">{{ inventoryNote(item) }}</p>
          </article>
        </div>
      </template>
    </section>

    <section class="domain-stack cli-region" :aria-labelledby="`${id}-registrations`" data-testid="pool-cli-registrations">
      <div class="wb-section-head">
        <div class="registration-heading">
          <h3 :id="`${id}-registrations`" class="wb-section-title"><Link2 :size="16" aria-hidden="true" />{{ labels.registered }}</h3>
          <p class="domain-muted">{{ labels.registrationHelp }}</p>
        </div>
        <button v-if="registerGroups.length && editor?.kind !== 'register'" type="button" class="domain-button" data-tone="brand"
          :disabled="busy || requiresRefresh" @click="startRegistration">
          <Plus :size="14" aria-hidden="true" />{{ labels.register }}
        </button>
      </div>

      <p v-if="issue" class="domain-error" role="alert">{{ labels[issue] }}</p>
      <p v-if="notice" class="domain-notice" role="status">{{ labels[notice] }}</p>
      <form v-if="editor?.kind === 'register'" class="wb-tile cli-register-form" data-testid="pool-cli-register-form" novalidate @submit.prevent="register">
        <label class="domain-field cli-field">
          {{ labels.profile }}
          <select ref="registerSelect" v-model="editor.bindingId" name="bindingId" class="domain-input" :disabled="busy" required>
            <option value="" disabled>{{ labels.chooseProfile }}</option>
            <optgroup v-for="group in registerGroups" :key="group.key" :label="deviceName(group.device)">
              <option v-for="item in group.items" :key="item.bindingId" :value="item.bindingId">
                {{ profileName(item) }} · {{ workspaceName(item) }}<template v-if="item.profileLabel !== item.adapter"> · {{ cliName(item.adapter) }}</template>
              </option>
            </optgroup>
          </select>
        </label>
        <div class="routing-fields">
          <label class="domain-field cli-field">
            {{ labels.priority }}
            <input v-model.number="editor.priority" name="priority" class="domain-input" type="number" min="0" step="1" :disabled="busy" required />
          </label>
          <label class="domain-field cli-field">
            {{ labels.weight }}
            <input v-model.number="editor.weight" name="weight" class="domain-input" type="number" min="1" max="100" step="1" :disabled="busy" required />
          </label>
        </div>
        <label class="cli-enabled">
          <input v-model="editor.enabled" name="enabled" type="checkbox" :disabled="busy || !selectedBinding" v-if="!selectedBinding || bindingCanEnable(selectedBinding)" />
          <input name="enabled" type="checkbox" disabled v-else />
          {{ labels.enableOnRegistration }}
        </label>
        <p v-if="selectedBinding && !bindingCanEnable(selectedBinding)" class="domain-muted">{{ labels.registerDisabled }}</p>
        <div class="domain-actions form-actions">
          <button type="button" class="domain-button" :disabled="busy" @click="cancelEditor">{{ labels.cancel }}</button>
          <button type="submit" class="domain-button" data-tone="brand" :disabled="busy || !selectedBinding?.canBind || requiresRefresh">
            {{ busy ? labels.saving : labels.register }}
          </button>
        </div>
      </form>

      <p v-if="!channels.length && editor?.kind !== 'register'" class="domain-empty">{{ labels.emptyRegistered }}</p>
      <div v-if="channels.length" class="wb-card-grid cli-grid">
        <article v-for="{ channel, item } in channelRows" :key="channel.channelId" class="wb-tile cli-tile" data-testid="pool-cli-channel">
          <div class="wb-tile-head tile-head">
            <h4 class="wb-tile-title domain-wrap">{{ item ? profileName(item) : cliName(channel.provider) }}</h4>
            <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">{{ channel.enabled ? labels.enabled : labels.disabled }}</span>
          </div>
          <div class="wb-tile-body domain-wrap">
            <p v-if="item">{{ deviceName(item) }} · {{ workspaceName(item) }}</p>
            <p v-else-if="channel.source !== 'web'">{{ labels.existingChannel }}</p>
            <p v-if="channel.bindingAvailable === false" class="inventory-note">{{ labels.profileUnavailable }}</p>
            <dl class="route-values domain-numeric">
              <div><dt>{{ labels.priority }}</dt><dd>{{ channel.priority }}</dd></div>
              <div><dt>{{ labels.weight }}</dt><dd>{{ channel.weight }}</dd></div>
            </dl>
          </div>

          <div v-if="canEditRoute(channel) || channel.canToggle || channel.canDelete" class="wb-tile-foot channel-actions">
            <button v-if="canEditRoute(channel)" type="button" class="wb-ghost-btn" :disabled="busy || requiresRefresh" @click="startRoute(channel)">{{ labels.edit }}</button>
            <button v-if="isManaged(channel) && channel.canToggle" type="button" class="wb-ghost-btn" :disabled="busy || requiresRefresh || !!editor || !canToggle(channel)"
              @click="toggle(channel)">{{ channel.enabled ? labels.disable : labels.enable }}</button>
            <button v-if="isManaged(channel) && channel.canDelete" type="button" class="wb-ghost-btn" data-tone="err" :disabled="busy || requiresRefresh"
              @click="startRemoval(channel)">{{ labels.remove }}</button>
          </div>

          <form v-if="editor?.kind === 'route' && editor.channelId === channel.channelId" ref="routeForm" class="domain-stack inline-editor"
            data-testid="pool-cli-route-form" novalidate @submit.prevent="saveRoute">
            <div class="routing-fields">
              <label class="domain-field cli-field">
                {{ labels.priority }}
                <input v-model.number="editor.priority" name="priority" class="domain-input" type="number" min="0" step="1" :disabled="busy" required />
              </label>
              <label class="domain-field cli-field">
                {{ labels.weight }}
                <input v-model.number="editor.weight" name="weight" class="domain-input" type="number" min="1" max="100" step="1" :disabled="busy" required />
              </label>
            </div>
            <div class="domain-actions form-actions">
              <button type="button" class="domain-button" :disabled="busy" @click="cancelEditor">{{ labels.cancel }}</button>
              <button type="submit" class="domain-button" data-tone="brand" :disabled="busy || requiresRefresh">{{ labels.save }}</button>
            </div>
          </form>
          <div v-if="editor?.kind === 'remove' && editor.channelId === channel.channelId" class="domain-stack inline-editor"
            role="group" :aria-label="labels.removeQuestion" data-testid="pool-cli-remove-confirmation">
            <p>{{ labels.removeQuestion }}</p>
            <div class="domain-actions form-actions">
              <button ref="cancelRemoval" type="button" class="domain-button" :disabled="busy" @click="cancelEditor">{{ labels.cancel }}</button>
              <button type="button" class="domain-button" data-tone="err" :disabled="busy || requiresRefresh" @click="remove">{{ labels.remove }}</button>
            </div>
          </div>
        </article>
      </div>
    </section>

    <dialog ref="guide" class="wb-drawer cli-guide" :aria-labelledby="`${id}-setup`" data-testid="pool-cli-guide-drawer" @click.self="guide?.close()">
      <header class="wb-drawer-header">
        <h2 :id="`${id}-setup`">{{ labels.guide }}</h2>
        <button class="wb-ghost-btn close-button" type="button" :aria-label="labels.close" autofocus @click="guide?.close()">
          <X :size="17" aria-hidden="true" />
        </button>
      </header>
      <div class="wb-drawer-body">
        <div class="wb-tile">
          <h3 class="wb-section-title">{{ labels.hostGuide }}</h3>
          <p class="domain-muted">{{ labels.hostGuideText }}</p>
        </div>
        <div class="wb-tile">
          <h3 class="wb-section-title">{{ labels.deviceGuide }}</h3>
          <p class="domain-muted">{{ labels.deviceGuideText }}</p>
        </div>
        <p class="domain-muted">{{ labels.guideFinish }}</p>
        <div class="domain-actions">
          <button type="button" class="domain-button" :disabled="busy" @click="guide?.close(); refresh()">
            <RefreshCw :size="13" aria-hidden="true" />{{ labels.refresh }}
          </button>
        </div>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.cli-panel { gap: 18px; }
.cli-region { min-width: 0; }
.cli-region + .cli-region { border-top: 1px solid var(--sh-border); padding-top: 16px; }
.cli-region h4 { margin: 0; }
.registration-heading { display: grid; min-width: 0; gap: 3px; }
.cli-tile { gap: 8px; }
.tile-head { flex-wrap: wrap; }
.profile-name { color: var(--sh-text-2); font-weight: 590; }
.profile-facts { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 10px; color: var(--sh-text-2); font-size: 12px; }
.profile-facts span + span { border-inline-start: 1px solid var(--sh-border); padding-inline-start: 8px; }
.inventory-note { color: var(--sh-warn); font-size: 12px; }
.cli-register-form { width: min(100%, 480px); gap: 11px; }
.cli-field { display: grid; gap: 4px; color: var(--sh-text-2); font-size: 12.5px; min-width: 0; }
.routing-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.cli-enabled { display: flex; align-items: center; gap: 7px; font-size: 13px; }
.cli-enabled input { accent-color: var(--sh-brand); }
.route-values { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0; }
.route-values div { display: flex; gap: 4px; }
.route-values dd { color: var(--sh-text-2); font-weight: 600; margin: 0; }
.channel-actions { justify-content: flex-start; }
.channel-actions [data-tone='err'] { margin-inline-start: auto; }
.inline-editor { padding-top: 9px; border-top: 1px solid var(--sh-border); }
.inline-editor p { font-size: 13px; }
.form-actions { justify-content: flex-end; }
.cli-guide {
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
.cli-guide:not([open]) { display: none; }
.cli-guide::backdrop { background: var(--sh-backdrop); }
.close-button { justify-content: center; min-width: 32px; min-height: 32px; flex: none; }
@media (max-width: 380px) {
  .wb-drawer-header, .wb-drawer-body { padding-inline: 14px; }
}
</style>
