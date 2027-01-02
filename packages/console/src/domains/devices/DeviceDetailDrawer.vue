<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { ArrowUpRight, RefreshCw, X } from 'lucide-vue-next'
import { activeConfirmDialog } from '../../lib/confirmDialog'
import type { DeviceNode } from '../../lib/deviceNodes'
import type { EnrollmentDevice } from '../../lib/enrollmentApi'
import { formatDate, useUiPreferences } from '../../shared-ui'
import { accountPoolPath, accountPoolTag, type AccountPoolSnapshot } from '../models/platformAccounts'
import { publicError, useDomainResource } from '../resource'

const props = defineProps<{
  name: string
  deviceId: string
  platform: string
  transport: string
  online: boolean
  node?: DeviceNode
  enrollment?: EnrollmentDevice
  canReadInventory: boolean
  canTransfer: boolean
  canRevoke: boolean
  petState?: 'enabled' | 'disabled'
  loading: boolean
  revoking: boolean
  error?: unknown
}>()
const emit = defineEmits<{ close: []; refresh: []; revoke: [] }>()
const { locale, t } = useUiPreferences()
const labels = computed(() => locale.value === 'zh-CN' ? {
  deviceId: '设备 ID', type: '接入方式', platform: '系统', authorization: '接入授权',
  fingerprint: '主机指纹', lastConnection: '最近连接', lastDisconnection: '最近断开', workflows: '工作流', ready: '就绪',
  unready: '待配置', busy: '运行中', onDemand: '按需连接', unknown: '状态未知', companion: '桌面助手',
  enabled: '已启用', disabled: '已停用', cli: 'CLI 环境', noProfiles: '此设备目前没有可显示的 CLI 配置档。',
  readOnly: '只读', controlledWrite: '受控写入', transfers: '打开设备传输',
} : {
  deviceId: 'Device ID', type: 'Connection type', platform: 'Operating system', authorization: 'Access',
  fingerprint: 'Host fingerprint', lastConnection: 'Last connected', lastDisconnection: 'Last disconnected', workflows: 'Workflows', ready: 'Ready',
  unready: 'Setup needed', busy: 'Running', onDemand: 'On demand', unknown: 'Status unknown', companion: 'Desktop companion',
  enabled: 'Enabled', disabled: 'Disabled', cli: 'CLI environments', noProfiles: 'No CLI profiles are available for this device.',
  readOnly: 'Read only', controlledWrite: 'Controlled write', transfers: 'Open device transfers',
})

const id = useId()
const panel = ref<HTMLElement>()
const closeButton = ref<HTMLButtonElement>()
const inventory = props.canReadInventory
  ? useDomainResource<Pick<AccountPoolSnapshot, 'cliInventory'>>(accountPoolPath, accountPoolTag)
  : undefined
const profiles = computed(() => props.canReadInventory && !inventory?.error.value
  ? (inventory?.data.value?.cliInventory ?? []).filter((profile) => profile.deviceId === props.deviceId)
  : [])
const inventoryBusy = computed(() => props.canReadInventory && inventory?.loading.value === true)
const connection = computed(() => {
  if (props.online) return t('common.online')
  switch (props.node?.status) {
    case 'on_demand': return labels.value.onDemand
    case 'unknown': return labels.value.unknown
    case 'running': return labels.value.busy
    default: return props.node ? t('common.offline') : t('devices.waitingOnline')
  }
})
const authorization = computed(() => {
  if (!props.enrollment) return undefined
  if (props.enrollment.status === 'approved') return t('devices.approved')
  if (props.enrollment.status === 'revoked') return t('devices.revoked')
  if (props.enrollment.status === 'denied') return t('devices.denied')
  if (props.enrollment.status === 'expired') return t('devices.expired')
  return t('status.pending')
})

function close() {
  if (!activeConfirmDialog.value) emit('close')
}

function onKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || activeConfirmDialog.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  } else if (event.key === 'Tab') {
    const links = panel.value?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]')
    const first = links?.[0]
    const last = links?.[links.length - 1]
    const current = document.activeElement
    if (current === (event.shiftKey ? first : last) || !panel.value?.contains(current)) {
      event.preventDefault()
      const target = event.shiftKey ? last : first
      target?.focus()
    }
  }
}

function containFocus(event: FocusEvent) {
  if (!activeConfirmDialog.value && panel.value && event.target instanceof Node && !panel.value.contains(event.target)) {
    closeButton.value?.focus()
  }
}

onMounted(() => {
  closeButton.value?.focus()
  document.addEventListener('keydown', onKeydown)
  document.addEventListener('focusin', containFocus)
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  document.removeEventListener('focusin', containFocus)
})
watch(activeConfirmDialog, (next, previous) => {
  if (!next && previous) void nextTick(() => {
    if (panel.value && !panel.value.contains(document.activeElement)) closeButton.value?.focus()
  })
})
</script>

<template>
  <Teleport to="body">
    <div class="wb-drawer-backdrop device-detail-backdrop" :inert="!!activeConfirmDialog" @click.self="close">
      <section ref="panel" class="wb-drawer device-detail" role="dialog" aria-modal="true"
        :aria-labelledby="`${id}-title`" data-testid="device-detail-drawer">
        <header class="wb-drawer-header">
          <div class="detail-heading">
            <h2 :id="`${id}-title`">{{ name }}</h2>
            <span class="domain-badge" :data-tone="online ? 'ok' : undefined">{{ connection }}</span>
          </div>
          <button ref="closeButton" type="button" class="wb-ghost-btn detail-close" :aria-label="t('common.close')"
            data-testid="close-device-detail" @click="close">
            <X :size="18" aria-hidden="true" />
          </button>
        </header>

        <div class="wb-drawer-body">
          <dl class="detail-fields">
            <dt>{{ labels.deviceId }}</dt><dd><code>{{ deviceId }}</code></dd>
            <dt>{{ labels.type }}</dt><dd>{{ transport }}</dd>
            <template v-if="platform"><dt>{{ labels.platform }}</dt><dd>{{ platform }}</dd></template>
            <template v-if="enrollment && authorization">
              <dt>{{ labels.authorization }}</dt>
              <dd>{{ authorization }} · {{ t(enrollment.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</dd>
            </template>
            <template v-if="node?.fingerprint"><dt>{{ labels.fingerprint }}</dt><dd><code>{{ node.fingerprint }}</code></dd></template>
            <template v-if="node?.connectedAt">
              <dt>{{ labels.lastConnection }}</dt><dd>{{ formatDate(locale, node.connectedAt) }}</dd>
            </template>
            <template v-if="node?.disconnectedAt">
              <dt>{{ labels.lastDisconnection }}</dt><dd>{{ formatDate(locale, node.disconnectedAt) }}</dd>
            </template>
            <template v-if="node && (node.busy || node.workflowReady !== undefined)">
              <dt>{{ labels.workflows }}</dt><dd>{{ node.busy ? labels.busy : node.workflowReady ? labels.ready : labels.unready }}</dd>
            </template>
            <template v-if="petState"><dt>{{ labels.companion }}</dt><dd>{{ labels[petState] }}</dd></template>
          </dl>

          <section v-if="canReadInventory" class="detail-cli" :aria-labelledby="`${id}-cli`">
            <h3 :id="`${id}-cli`">{{ labels.cli }}</h3>
            <ul v-if="profiles.length" class="detail-profiles">
              <li v-for="profile in profiles" :key="profile.bindingId">
                <div class="domain-row domain-split">
                  <strong>{{ profile.profileLabel }}</strong>
                  <span class="domain-badge">{{ profile.adapter }}</span>
                </div>
                <p v-if="profile.workspaceLabel" class="domain-muted">{{ profile.workspaceLabel }}</p>
                <div class="domain-actions">
                  <span v-if="profile.version" class="domain-badge">{{ profile.version }}</span>
                  <span v-if="profile.permissions.readOnly" class="domain-badge">{{ labels.readOnly }}</span>
                  <span v-if="profile.permissions.controlledWrite" class="domain-badge">{{ labels.controlledWrite }}</span>
                </div>
              </li>
            </ul>
            <p v-else-if="inventory?.error.value" class="domain-error" role="alert">{{ publicError(locale, inventory.error.value) }}</p>
            <p v-else-if="inventoryBusy" class="domain-muted" role="status">{{ t('common.loading') }}</p>
            <p v-else class="domain-muted">{{ labels.noProfiles }}</p>
          </section>
          <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
        </div>

        <footer class="domain-actions detail-actions">
          <button type="button" class="domain-button" :disabled="loading || inventoryBusy || revoking" @click="emit('refresh')">
            <RefreshCw :size="14" aria-hidden="true" />{{ t('common.refresh') }}
          </button>
          <RouterLink v-if="canTransfer" to="/devices/access" class="domain-button" @click="close">
            <ArrowUpRight :size="14" aria-hidden="true" />{{ labels.transfers }}
          </RouterLink>
          <button v-if="canRevoke" type="button" class="domain-button revoke-button" data-tone="err"
            :disabled="revoking" data-testid="device-detail-revoke" @click="emit('revoke')">
            {{ t('devices.revoke') }}
          </button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.device-detail-backdrop { z-index: 1000; }
.device-detail { max-width: 100%; }
.detail-heading { min-width: 0; overflow-wrap: anywhere; }
.detail-heading h2 { margin-bottom: 5px; }
.detail-close { flex: none; justify-content: center; width: 32px; height: 32px; }
.detail-fields {
  display: grid;
  grid-template-columns: minmax(110px, 1fr) minmax(0, 1.85fr);
  gap: 10px 14px;
  margin: 0;
  font-size: 13px;
}
.detail-fields dt { color: var(--sh-text-2); }
.detail-fields dd { margin: 0; overflow-wrap: anywhere; }
.detail-fields code { font-size: 12px; }
.detail-cli { display: grid; gap: 8px; padding-top: 12px; border-top: 1px solid var(--sh-border); }
.detail-cli h3 { margin: 0; font-size: 13px; }
.detail-profiles { display: grid; gap: 6px; padding: 0; margin: 0; list-style: none; overflow-wrap: anywhere; }
.detail-profiles li {
  display: grid;
  gap: 5px;
  padding: 8px 10px;
  background: var(--sh-subtle);
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius-control);
  font-size: 12px;
}
.detail-actions { flex: none; border-top: 1px solid var(--sh-border); padding: 12px 18px max(12px, env(safe-area-inset-bottom)); }
.revoke-button { margin-inline-start: auto; }
@media (max-width: 380px) {
  .wb-drawer-header, .wb-drawer-body, .detail-actions { padding-inline: 13px; }
  .detail-fields { grid-template-columns: minmax(90px, 1fr) minmax(0, 1.7fr); gap: 8px 10px; }
}
</style>
