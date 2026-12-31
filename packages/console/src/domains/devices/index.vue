<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { BellRing, CheckCircle2, Copy, Download, Laptop, RefreshCw, Server, Terminal } from 'lucide-vue-next'
import { authState } from '../../lib/api'
import { actOnDeviceNode, availableOperations, type DeviceNode, type DeviceNodesSnapshot } from '../../lib/deviceNodes'
import type { EnrollmentDevice, EnrollmentInvite, EnrollmentKind, EnrollmentSnapshot } from '../../lib/enrollmentApi'
import { allowsInsecureHttp } from '../../lib/workspace'
import { consoleQueries } from '../../lib/consoleQueries'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import '../domain.css'

const { locale, t } = useUiPreferences()
const identity = computed(() => authState.value?.identity)
const canPair = computed(() => identity.value?.capabilities.includes('personal.devices') ?? true)
const canUseSsh = computed(() => identity.value?.capabilities.includes('host.ssh') ?? true)
const canManageHost = computed(() => identity.value?.capabilities.includes('host.manage') ?? true)
const { data: nodeData, error: nodeError, loading: nodeLoading, refresh: refreshNodes } = useDomainResource<DeviceNodesSnapshot>('/api/device-nodes', 'device-nodes')
const { data: enrollment, error: enrollmentError, loading: enrollmentLoading, refresh: refreshEnrollment } = useDomainResource<EnrollmentSnapshot>('/api/enrollment', 'enrollment')
const petTag = 'platform-pet'
const pets = canPair.value
  ? useDomainResource<{ deviceIds: string[] }>('/api/platform/pet', petTag).data
  : shallowRef<{ deviceIds: string[] }>()
const petDevices = computed(() => new Set(pets.value?.deviceIds ?? []))
const enablePetOnApprove = ref(true)
function changePet(node: DeviceNode, enabled: boolean) {
  if (!canUsePet(node)) return
  return perform(async () => { pets.value = await post('/api/platform/pet', { deviceId: node.deviceId, enabled }, [petTag]) })
}

function changeNode(control: NonNullable<DeviceNodesSnapshot['controls']>[number]) {
  if (!nodeData.value?.controls?.includes(control)) return
  if (control.enabled && !window.confirm(t('devices.confirmAction'))) return
  return perform(async () => {
    await actOnDeviceNode({ action: control.enabled ? 'stop' : 'start', deviceId: control.deviceId }, AbortSignal.timeout(15_000))
    consoleQueries.invalidate(['device-nodes', 'enrollment'])
  })
}
function isDesktopNode(node: DeviceNode) {
  return node.transport === 'desktop-tauri' ||
    (enrollment.value?.devices.some((device) => device.deviceId === node.deviceId && device.kind === 'Desktop') ?? false)
}
function isDesktopEnrollment(device: EnrollmentDevice) {
  return device.kind === 'Desktop' ||
    (device.kind !== 'HostAgent' && (device.platform === 'macos' || device.platform === 'windows' || device.platform === 'linux'))
}
function transportCount(transport: (typeof transports)[number]) {
  if (!nodeData.value) return 0
  if (transport.id === 'desktop-tauri') return nodeData.value.nodes.filter(isDesktopNode).length
  if (transport.id === 'headless-daemon') {
    return nodeData.value.nodes.filter((item) => item.transport === 'headless-daemon' ||
      (item.transport === 'workflow' && (enrollment.value?.devices.some((device) => device.deviceId === item.deviceId && device.kind === 'HostAgent') ?? false))).length
  }
  return nodeData.value.nodes.filter((item) => item.transport === transport.id).length
}
const busy = ref(false)
const actionError = shallowRef<unknown>()
const codeError = ref('')
const approvedNotice = ref('')
const approvedTarget = ref<{ deviceId: string; name: string; online: boolean } | null>(null)
const approvedWaitMaxMs = 90_000
let approvedWaitUntil = 0
const invite = shallowRef<EnrollmentInvite>()
const copiedMode = ref<'none' | 'link' | 'json' | 'command'>('none')
const macFixCopied = ref(false)
const now = ref(Date.now())
const codes = reactive<Record<string, string>>(Object.create(null))
const platformLabels = { windows: 'Windows', macos: 'macOS', linux: 'Linux' } as const
const defaultReleaseBase = 'https://github.com/WoJiSama/shiloh-core/releases/latest/download'
const releasesPageUrl = 'https://github.com/WoJiSama/shiloh-core/releases/latest'
const macFixCommand = 'xattr -cr "/Applications/Shiloh Desktop.app"'
const downloadBaseUrl = computed(() => enrollment.value?.desktopDownloadBaseUrl || defaultReleaseBase)
const downloadTargets = computed(() => [
  { id: 'macos-arm', label: 'devices.downloadMacArm' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-macos-aarch64.dmg` },
  { id: 'macos-intel', label: 'devices.downloadMacIntel' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-macos-x86_64.dmg` },
  { id: 'windows', label: 'devices.downloadWin' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-windows-x86_64.exe` },
  { id: 'linux', label: 'devices.downloadLinux' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-linux-x86_64.deb` },
])
const statusLabels = {
  pending: 'status.pending', approved: 'devices.approved', revoked: 'devices.revoked', expired: 'devices.expired', denied: 'devices.denied',
} as const
const transports = [
  { id: 'desktop-tauri', label: 'devices.desktop', icon: Laptop, kind: 'Desktop' },
  { id: 'headless-daemon', label: 'devices.host', icon: Server, kind: 'HostAgent' },
  { id: 'ssh', label: 'devices.ssh', icon: Terminal },
] as const
const visibleEnrollment = computed(() => enrollment.value?.devices.filter((item) => item.deviceId !== enrollment.value?.self?.deviceId) ?? [])
const enrollmentById = computed(() => new Map(visibleEnrollment.value.map((device) => [device.deviceId, device])))
const pendingDevices = computed(() => canPair.value
  ? visibleEnrollment.value.filter((item) => !item.configurationManaged && item.status === 'pending' && (item.expiresAt ?? 0) > now.value)
  : [])
function isActiveEnrollment(device: EnrollmentDevice) {
  return device.status === 'approved' || (device.status === 'pending' && (device.expiresAt ?? 0) > now.value)
}
function effectiveEnrollmentStatus(device: EnrollmentDevice): EnrollmentDevice['status'] {
  if (device.status === 'pending' && (device.expiresAt ?? 0) <= now.value) return 'expired'
  return device.status
}
const activeEnrollments = computed(() => visibleEnrollment.value.filter(isActiveEnrollment))
const historicalEnrollments = computed(() => visibleEnrollment.value.filter((device) => !isActiveEnrollment(device)))
const inviteSeconds = computed(() => Math.max(0, Math.ceil(((invite.value?.bootstrap.expiresAt ?? 0) - now.value) / 1000)))

function canUsePet(node: DeviceNode) {
  if (!canPair.value || !pets.value) return false
  const record = enrollmentById.value.get(node.deviceId)
  if (record) return !record.configurationManaged && record.kind === 'Desktop' && record.status === 'approved'
  return !identity.value && enrollment.value?.managedBy !== 'platform' && node.transport === 'desktop-tauri'
}

function controlName(deviceId: string) {
  const self = enrollment.value?.self
  if (self?.deviceId === deviceId) return self.name
  return nodeData.value?.nodes.find(node => node.deviceId === deviceId)?.name ?? enrollmentById.value.get(deviceId)?.name ?? deviceId
}
const insecureHttp = globalThis.isSecureContext === false
const insecureAllowed = computed(() => allowsInsecureHttp() || enrollment.value?.allowInsecureHttp === true)
const missingEndpoint = computed(() => enrollment.value?.managedBy === 'platform' && !enrollment.value?.endpoint)

let tickTimer: ReturnType<typeof setInterval> | undefined
let pollTimer: ReturnType<typeof setInterval> | undefined
let dismissNoticeTimer: ReturnType<typeof setTimeout> | undefined
let approveRefreshTimer: ReturnType<typeof setTimeout> | undefined

function clearDismissNoticeTimer() {
  if (dismissNoticeTimer) {
    clearTimeout(dismissNoticeTimer)
    dismissNoticeTimer = undefined
  }
}

function clearApproveRefreshTimer() {
  if (approveRefreshTimer) {
    clearTimeout(approveRefreshTimer)
    approveRefreshTimer = undefined
  }
}

function dismissApprovedNotice() {
  clearDismissNoticeTimer()
  clearApproveRefreshTimer()
  approvedNotice.value = ''
  approvedTarget.value = null
  approvedWaitUntil = 0
}

function syncApprovedOnline() {
  const target = approvedTarget.value
  if (!target || target.online) return
  if (!nodeData.value?.nodes.some((node) => node.deviceId === target.deviceId && node.online)) return
  target.online = true
  approvedWaitUntil = 0
  clearApproveRefreshTimer()
  approvedNotice.value = t('devices.approvedOnline', { name: target.name })
  clearDismissNoticeTimer()
  dismissNoticeTimer = setTimeout(() => {
    dismissNoticeTimer = undefined
    approvedNotice.value = ''
    approvedTarget.value = null
  }, 4000)
}

watch([nodeData, approvedTarget], syncApprovedOnline, { immediate: true })

onMounted(() => {
  tickTimer = setInterval(() => { now.value = Date.now() }, 1000)
  pollTimer = setInterval(() => {
    if (busy.value) return
    if ((invite.value && invite.value.bootstrap.expiresAt > Date.now()) || pendingDevices.value.length > 0) {
      refreshEnrollment()
    }
    if (approvedTarget.value && !approvedTarget.value.online && Date.now() < approvedWaitUntil) {
      refreshNodes()
    }
  }, 2500)
})
onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer)
  if (pollTimer) clearInterval(pollTimer)
  clearDismissNoticeTimer()
  clearApproveRefreshTimer()
})

function remainingSeconds(expiresAt: number | null) {
  return Math.max(0, Math.ceil(((expiresAt ?? 0) - now.value) / 1000))
}

function statusTone(status: EnrollmentDevice['status']) {
  if (status === 'pending') return 'warn'
  if (status === 'approved') return 'ok'
  return undefined
}

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  actionError.value = undefined
  codeError.value = ''
  busy.value = true
  try { await work() }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

function refresh() {
  refreshNodes()
  refreshEnrollment()
}

function newInvite(kind: EnrollmentKind) {
  if (!canPair.value) return
  return perform(async () => {
    dismissApprovedNotice()
    invite.value = await post<EnrollmentInvite>('/api/enrollment/invite', { kind, preauthorizeLinux: false })
    now.value = Date.now()
    copiedMode.value = 'none'
  })
}

function decide(device: EnrollmentDevice, decision: 'approve' | 'deny' | 'revoke') {
  if (!canPair.value || device.configurationManaged) return
  if (decision === 'approve') {
    const code = codes[device.deviceId]?.trim() ?? ''
    if (!/^\d{6}$/.test(code) || (device.verificationCode && code !== device.verificationCode)) {
      codeError.value = t('devices.codeMismatch')
      return
    }
  } else if (!window.confirm(t('devices.confirmAction'))) {
    return
  }
  return perform(async () => {
    if (decision === 'approve') {
      clearDismissNoticeTimer()
      clearApproveRefreshTimer()
    }
    await post('/api/enrollment/decision', {
      deviceId: device.deviceId, decision, ...(decision === 'approve' ? { verificationCode: codes[device.deviceId]?.trim() } : {}),
    }, ['device-nodes', 'enrollment'])
    delete codes[device.deviceId]
    if (decision === 'approve') {
      if (isDesktopEnrollment(device) && enablePetOnApprove.value) {
        try {
          pets.value = await post<{ deviceIds: string[] }>('/api/platform/pet', { deviceId: device.deviceId, enabled: true }, [petTag])
        } catch { /* Enrollment succeeded even if pet endpoint is unavailable in legacy mode */ }
      }
      invite.value = undefined
      clearDismissNoticeTimer()
      clearApproveRefreshTimer()
      approvedWaitUntil = Date.now() + approvedWaitMaxMs
      approvedTarget.value = { deviceId: device.deviceId, name: device.name, online: false }
      approvedNotice.value = t('devices.approvedSuccess', { name: device.name })
      syncApprovedOnline()
      if (approvedTarget.value && !approvedTarget.value.online) {
        approveRefreshTimer = setTimeout(() => {
          approveRefreshTimer = undefined
          refreshNodes()
          refreshEnrollment()
        }, 2000)
      }
    }
  })
}

function copy(text: string, mode: 'link' | 'json' | 'command' = 'link') {
  return perform(async () => {
    await navigator.clipboard.writeText(text)
    copiedMode.value = mode
  })
}

function copyMacFix() {
  return perform(async () => {
    await navigator.clipboard.writeText(macFixCommand)
    macFixCopied.value = true
  })
}

function downloadBootstrap() {
  const bootstrap = invite.value?.bootstrap
  if (!bootstrap || bootstrap.expiresAt <= Date.now()) return
  const blob = new Blob([JSON.stringify(bootstrap, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'shiloh-enrollment.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function canUpgrade(node: DeviceNode) {
  return canUseSsh.value && nodeData.value && availableOperations(node, nodeData.value, Date.now()).some((operation) => operation.id === 'upgrade')
}

function requestUpgrade(node: DeviceNode) {
  if (!canUpgrade(node)) return
  return perform(async () => {
    await actOnDeviceNode({ action: 'request', deviceId: node.deviceId, operation: 'upgrade' }, AbortSignal.timeout(15_000))
    consoleQueries.invalidate(['device-nodes'])
  })
}

function approveUpgrade(node: DeviceNode) {
  if (!canUseSsh.value || !node.pending || !window.confirm(t('devices.confirmUpgrade'))) return
  const { taskId, approvalId } = node.pending
  return perform(async () => {
    await actOnDeviceNode({ action: 'approve', deviceId: node.deviceId, taskId, approvalId }, AbortSignal.timeout(15_000))
    consoleQueries.invalidate(['device-nodes', 'enrollment'])
  })
}
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.devices') }}</h1><p>{{ t('devices.description') }}</p></div>
      <div class="domain-actions">
        <button type="button" class="domain-button" @click="refresh"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <RouterLink v-if="canPair || canUseSsh" to="/devices/access" class="domain-button">{{ t('devices.manage') }}</RouterLink>
      </div>
    </header>
    <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <p v-if="codeError" class="domain-error" role="alert">{{ codeError }}</p>
    <div v-if="approvedNotice" class="device-approved-notice domain-row domain-split" role="status">
      <div class="domain-row">
        <CheckCircle2 :size="16" />
        <span>{{ approvedNotice }}</span>
      </div>
      <button
        type="button"
        class="device-notice-close"
        data-testid="dismiss-approved-notice"
        :aria-label="t('common.close')"
        @click="dismissApprovedNotice"
      >
        ×
      </button>
    </div>
    <section v-if="pendingDevices.length" class="device-approval-banner domain-stack" aria-live="polite" data-testid="pending-approval-banner">
      <div class="domain-row domain-split">
        <div class="domain-row">
          <span class="device-pulse" aria-hidden="true" />
          <BellRing :size="18" />
          <div>
            <h2>{{ t('devices.pendingTitle', { count: pendingDevices.length }) }}</h2>
            <p class="domain-muted">{{ t('devices.pendingHint') }}</p>
          </div>
        </div>
      </div>
      <div v-for="device in pendingDevices" :key="device.deviceId" class="device-approval-item domain-stack">
        <div class="domain-row domain-split">
          <div class="domain-row">
            <strong>{{ device.name }}</strong>
            <span class="domain-badge">{{ platformLabels[device.platform] }}</span>
            <span class="domain-badge" data-tone="warn">{{ t('status.pending') }}</span>
          </div>
          <span class="domain-muted domain-numeric">{{ t('devices.expiresIn', { seconds: remainingSeconds(device.expiresAt) }) }}</span>
        </div>
        <div v-if="device.verificationCode" class="device-hub-code domain-row">
          <span class="domain-muted">{{ t('devices.hubCode') }}</span>
          <strong class="device-code-value domain-numeric">{{ device.verificationCode }}</strong>
        </div>
        <form class="device-approval-form" @submit.prevent="decide(device, 'approve')">
          <label class="domain-field">
            {{ t('devices.code') }}
            <input
              v-model="codes[device.deviceId]"
              class="domain-input device-code-input"
              inputmode="numeric"
              maxlength="6"
              :placeholder="t('devices.codePlaceholder')"
              required
              autocomplete="off"
            />
          </label>
          <label v-if="isDesktopEnrollment(device)" class="device-pet-option domain-row">
            <input v-model="enablePetOnApprove" type="checkbox" data-testid="enable-pet-on-approve" />
            <span>{{ t('devices.enablePetOnApprove') }}</span>
          </label>
          <div class="domain-actions">
            <button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('devices.approveNow') }}</button>
            <button type="button" class="domain-button" :disabled="busy" @click="decide(device, 'deny')">{{ t('common.reject') }}</button>
          </div>
        </form>
      </div>
    </section>
    <div class="domain-metrics">
      <article v-for="transport in transports" :key="transport.id" class="sh-card domain-section">
        <div class="domain-row"><component :is="transport.icon" :size="18" /><h2>{{ t(transport.label) }}</h2></div>
        <strong v-if="nodeData" class="device-total domain-numeric">{{ transportCount(transport) }}</strong>
        <div>
          <button v-if="canPair && 'kind' in transport && enrollment && (enrollment.managedBy !== 'platform' || enrollment.endpoint)" type="button" class="domain-button" :disabled="busy" @click="newInvite(transport.kind)">{{ t('devices.invite') }}</button>
          <RouterLink v-else-if="canUseSsh && transport.id === 'ssh'" to="/devices/access" class="domain-button">{{ t('devices.manage') }}</RouterLink>
        </div>
      </article>
    </div>
    <article v-if="canPair && invite" class="sh-card domain-section">
      <header class="domain-header">
        <div>
          <h2>{{ t('devices.invitation') }}</h2>
          <p class="domain-muted">{{ t('devices.expires', { time: formatDate(locale, invite.bootstrap.expiresAt) }) }} · {{ t('devices.expiresIn', { seconds: inviteSeconds }) }}</p>
        </div>
        <button type="button" class="domain-button" @click="invite = undefined">{{ t('common.close') }}</button>
      </header>
      <p class="domain-muted">{{ t('devices.waitingDevice') }}</p>
      <RawContent :text="invite.command ?? invite.deepLink" />
      <div class="domain-actions">
        <button type="button" class="domain-button" data-tone="brand" :disabled="busy || inviteSeconds <= 0" @click="copy(invite.command ?? invite.deepLink, invite.command ? 'command' : 'link')"><Copy :size="14" />{{ t(invite.command ? 'devices.copyCommand' : 'devices.copyInvitation') }}</button>
        <button v-if="!invite.command" type="button" class="domain-button" :disabled="busy || inviteSeconds <= 0" @click="copy(JSON.stringify(invite.bootstrap, null, 2), 'json')"><Copy :size="14" />{{ t('devices.copyJson') }}</button>
        <button v-if="!invite.command" type="button" class="domain-button" :disabled="busy || inviteSeconds <= 0" @click="downloadBootstrap"><Download :size="14" />{{ t('devices.downloadJson') }}</button>
        <p v-if="copiedMode !== 'none'" class="domain-muted" role="status">{{ t(copiedMode === 'json' ? 'devices.copiedJson' : copiedMode === 'link' ? 'devices.copiedLink' : 'devices.copied') }}</p>
      </div>
    </article>
    <article class="sh-card domain-section">
      <div class="domain-row domain-split">
        <div>
          <h2>{{ t('devices.downloadTitle') }}</h2>
          <p class="domain-muted">{{ t('devices.downloadSubtitle') }}</p>
        </div>
        <a :href="releasesPageUrl" target="_blank" rel="noopener noreferrer" class="domain-button">{{ t('devices.downloadReleases') }}</a>
      </div>
      <div class="domain-actions">
        <a v-for="target in downloadTargets" :key="target.id" :href="target.href" target="_blank" rel="noopener noreferrer" class="domain-button" :data-tone="target.id === 'macos-arm' ? 'brand' : undefined">
          <Download :size="14" />{{ t(target.label) }}
        </a>
      </div>
      <p class="domain-muted">{{ t('devices.pairSteps') }}</p>
      <div class="device-mac-tip domain-stack">
        <p class="domain-muted">{{ t('devices.macUnsignedHint') }}</p>
        <div class="domain-actions">
          <RawContent :text="macFixCommand" />
          <button type="button" class="domain-button" :disabled="busy" @click="copyMacFix">{{ t(macFixCopied ? 'devices.macFixCopied' : 'devices.copyMacFix') }}</button>
        </div>
      </div>
    </article>
    <article v-if="nodeData?.controls?.length" class="sh-card domain-section">
      <h2>{{ t('devices.hostControls') }}</h2>
      <div v-for="control in nodeData.controls" :key="control.deviceId" class="device-row domain-row domain-split">
        <div class="domain-stack">
          <strong class="domain-wrap">{{ controlName(control.deviceId) }}</strong>
          <span>{{ t(control.enabled ? 'devices.nodeEnabled' : 'devices.nodeDisabled') }}</span>
        </div>
        <button type="button" class="domain-button" :disabled="busy" data-testid="device-host-toggle" @click="changeNode(control)">
          {{ t(control.enabled ? 'devices.stopNode' : 'devices.startNode') }}
        </button>
      </div>
    </article>
    <div class="domain-columns-even">
      <article class="sh-card domain-section">
        <h2 id="desktop-companion">{{ t('devices.connected') }}</h2>
        <div v-if="nodeError && insecureHttp && !insecureAllowed" class="domain-stack">
          <p class="domain-error" role="alert">{{ t('devices.secureGuide') }}</p>
          <div v-if="canManageHost"><RouterLink to="/settings#transport-security" class="domain-button">{{ t('devices.openTransportSettings') }}</RouterLink></div>
        </div>
        <p v-else-if="nodeError" class="domain-error" role="alert">{{ publicError(locale, nodeError) }}</p>
        <p v-else-if="insecureHttp && insecureAllowed" class="domain-muted">{{ t('devices.insecureActive') }}</p>
        <p v-else-if="nodeLoading && !nodeData" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <div v-else-if="!nodeData?.nodes.length" class="domain-empty-box">
          <p>{{ t('devices.emptyNodes') }}</p>
          <div class="domain-actions">
            <button v-if="canPair && enrollment && (enrollment.managedBy !== 'platform' || enrollment.endpoint)" type="button" class="domain-button" data-tone="brand" :disabled="busy" @click="newInvite('Desktop')">{{ t('devices.invite') }}</button>
            <RouterLink v-if="canPair || canUseSsh" to="/devices/access" class="domain-button">{{ t('devices.manage') }}</RouterLink>
          </div>
        </div>
        <div v-for="node in nodeData?.nodes" :key="node.deviceId" class="device-row domain-stack">
          <div class="domain-row domain-split">
            <div><h3 class="domain-wrap">{{ node.name }}</h3><p class="domain-muted domain-wrap">{{ [node.platform, node.deviceId].filter(Boolean).join(' · ') }}</p></div>
            <span v-if="enrollmentById.has(node.deviceId)" class="domain-badge">{{ t(enrollmentById.get(node.deviceId)?.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</span>
            <span class="domain-badge" :data-tone="node.online ? 'ok' : undefined">{{ t(node.online ? 'common.online' : 'common.offline') }}</span>
          </div>
          <button v-if="canUsePet(node)" class="domain-button" type="button" data-testid="device-pet-toggle"
            :disabled="busy" :aria-pressed="petDevices.has(node.deviceId)" @click="changePet(node, !petDevices.has(node.deviceId))">
            {{ t(petDevices.has(node.deviceId) ? 'workbench.disablePet' : 'workbench.enablePet') }}
          </button>
          <p v-if="node.transport === 'workflow' && node.online" class="domain-muted">
            {{ t(node.busy ? 'devices.workflowBusy' : node.workflowReady ? 'devices.workflowReady' : 'devices.workflowUnavailable') }}
          </p>
          <p v-if="node.online && node.connectedAt" class="domain-muted">{{ t('devices.connectedAt', { time: formatDate(locale, node.connectedAt) }) }}</p>
          <p v-else-if="!node.online && node.disconnectedAt" class="domain-muted">{{ t('devices.disconnectedAt', { time: formatDate(locale, node.disconnectedAt) }) }}</p>
          <p v-if="node.upgrade === 'pending'" class="domain-muted">{{ t('devices.upgradePending') }}</p>
          <p v-if="node.fingerprint" class="domain-muted domain-wrap">{{ node.fingerprint }}</p>
          <div v-if="canUseSsh && (canUpgrade(node) || node.pending?.operation === 'upgrade')" class="domain-actions">
            <button v-if="canUpgrade(node)" type="button" class="domain-button" :disabled="busy" @click="requestUpgrade(node)">{{ t('devices.upgrade') }}</button>
            <button v-else-if="node.pending?.operation === 'upgrade'" type="button" class="domain-button" :disabled="busy" @click="approveUpgrade(node)">{{ t('common.approve') }}</button>
          </div>
        </div>
        <div v-if="canPair"><RouterLink to="/devices/access" class="domain-button">{{ t('devices.transfers') }}</RouterLink></div>
      </article>
      <article class="sh-card domain-section">
        <h2>{{ t('devices.enrollment') }}</h2>
        <p v-if="enrollmentError" class="domain-error" role="alert">{{ publicError(locale, enrollmentError) }}</p>
        <p v-else-if="enrollmentLoading && !enrollment" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <template v-if="enrollment">
          <div v-if="enrollment.self || enrollment.endpoint" class="device-row domain-stack">
            <span class="domain-muted">{{ t(enrollment.self ? 'devices.hub' : 'devices.hubEndpoint') }}</span>
            <strong v-if="enrollment.self">{{ enrollment.self.name }}</strong>
            <p v-if="enrollment.endpoint" class="domain-muted domain-wrap">{{ enrollment.endpoint }}</p>
          </div>
          <div v-if="missingEndpoint" class="domain-stack">
            <p class="domain-muted">{{ t(canManageHost ? 'devices.endpointMissing' : 'devices.enrollmentEndpointUnavailable') }}</p>
            <div v-if="canManageHost"><RouterLink to="/settings#transport-security" class="domain-button">{{ t('devices.openTransportSettings') }}</RouterLink></div>
          </div>
          <div v-if="!activeEnrollments.length && !historicalEnrollments.length" class="domain-empty-box">
            <p>{{ t('devices.emptyEnrollment') }}</p>
          </div>
          <div v-for="device in activeEnrollments" :key="device.deviceId" class="device-row domain-stack" :class="{ 'device-row-pending': canPair && !device.configurationManaged && device.status === 'pending' && (device.expiresAt ?? 0) > now }">
            <div class="domain-row domain-split">
              <div class="domain-row"><h3>{{ device.name }}</h3><span v-if="device.platform" class="domain-muted">{{ platformLabels[device.platform] }}</span></div>
              <div class="domain-row">
                <span class="domain-badge">{{ t(device.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</span>
                <span class="domain-badge" :data-tone="statusTone(device.status)">{{ t(statusLabels[device.status]) }}</span>
              </div>
            </div>
            <div v-if="canPair && !device.configurationManaged && device.status === 'pending' && (device.expiresAt ?? 0) > now && device.verificationCode" class="device-hub-code domain-row">
              <span class="domain-muted">{{ t('devices.hubCode') }}</span>
              <strong class="device-code-value domain-numeric">{{ device.verificationCode }}</strong>
              <span class="domain-muted domain-numeric">· {{ t('devices.expiresIn', { seconds: remainingSeconds(device.expiresAt) }) }}</span>
            </div>
            <form v-if="canPair && !device.configurationManaged && device.status === 'pending' && (device.expiresAt ?? 0) > now" class="domain-stack" @submit.prevent="decide(device, 'approve')">
              <label class="domain-field">{{ t('devices.code') }}<input v-model="codes[device.deviceId]" class="domain-input device-code-input" inputmode="numeric" maxlength="6" :placeholder="t('devices.codePlaceholder')" required autocomplete="off" /></label>
              <label v-if="isDesktopEnrollment(device)" class="device-pet-option domain-row">
                <input v-model="enablePetOnApprove" type="checkbox" data-testid="enrollment-enable-pet-on-approve" />
                <span>{{ t('devices.enablePetOnApprove') }}</span>
              </label>
              <div class="domain-actions"><button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('devices.approveNow') }}</button><button type="button" class="domain-button" :disabled="busy" @click="decide(device, 'deny')">{{ t('common.reject') }}</button></div>
            </form>
            <div v-else-if="canPair && device.status === 'approved' && !device.configurationManaged"><button type="button" class="domain-button" data-tone="err" :disabled="busy" @click="decide(device, 'revoke')">{{ t('devices.revoke') }}</button></div>
          </div>
          <details v-if="historicalEnrollments.length" class="device-history domain-details" data-testid="enrollment-history">
            <summary>{{ t('devices.enrollmentHistory', { count: historicalEnrollments.length }) }}</summary>
            <div class="device-history-list domain-stack">
              <div v-for="device in historicalEnrollments" :key="device.deviceId" class="device-row device-row-history domain-stack">
                <div class="domain-row domain-split">
                  <div class="domain-row"><h3>{{ device.name }}</h3><span v-if="device.platform" class="domain-muted">{{ platformLabels[device.platform] }}</span></div>
                  <div class="domain-row">
                    <span class="domain-badge">{{ t(device.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</span>
                    <span class="domain-badge" :data-tone="statusTone(effectiveEnrollmentStatus(device))">{{ t(statusLabels[effectiveEnrollmentStatus(device)]) }}</span>
                  </div>
                </div>
              </div>
            </div>
          </details>
        </template>
      </article>
    </div>
  </section>
</template>

<style scoped>
.device-total { font-size: 25px; }
.device-row { border: 1px solid var(--sh-border); border-radius: 8px; padding: 10px; }
.device-row-pending { border: 2px solid var(--sh-warn); background: var(--sh-warn-soft); }
.device-mac-tip { border-top: 1px dashed var(--sh-border); padding-top: 10px; }
.device-approval-banner {
  padding: 16px;
  border-radius: 12px;
  border: 2px solid var(--sh-warn);
  background: var(--sh-warn-soft);
}
.device-approval-item {
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--sh-border-strong);
  background: var(--sh-card);
}
.device-approval-form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}
.device-approval-form .domain-field { flex: 1 1 180px; max-width: 240px; }
.device-pet-option { font-size: 13px; cursor: pointer; min-height: 34px; user-select: none; }
.device-pet-option input[type='checkbox'] { accent-color: var(--sh-brand); width: 15px; height: 15px; margin: 0; }
.device-hub-code { padding: 6px 10px; border-radius: 8px; background: var(--sh-subtle); width: fit-content; }
.device-code-value { font-family: ui-monospace, Consolas, monospace; font-size: 18px; letter-spacing: 0.18em; color: var(--sh-brand); }
.device-code-input { font-family: ui-monospace, Consolas, monospace; font-size: 16px; letter-spacing: 0.14em; }
.device-approved-notice {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--sh-ok);
  background: var(--sh-ok-soft);
  color: var(--sh-ok);
  font-weight: 600;
}
.device-notice-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  flex: none;
}
.device-notice-close:hover {
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.device-notice-close:focus-visible {
  outline: 2px solid var(--sh-ok);
  outline-offset: 2px;
}
.device-history > summary {
  font-size: 13px;
  color: var(--sh-text-2);
}
.device-history-list {
  margin-top: 10px;
}
.device-row-history {
  opacity: 0.82;
}
.device-pulse {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--sh-warn);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--sh-warn) 25%, transparent);
  flex: none;
}
</style>
