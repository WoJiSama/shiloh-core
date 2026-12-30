<script setup lang="ts">
import { computed, reactive, ref, shallowRef } from 'vue'
import { Download, Laptop, RefreshCw, Server, Terminal } from 'lucide-vue-next'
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
const busy = ref(false)
const actionError = shallowRef<unknown>()
const invite = shallowRef<EnrollmentInvite>()
const copied = ref(false)
const macFixCopied = ref(false)
const codes = reactive<Record<string, string>>(Object.create(null))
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

function canUsePet(node: DeviceNode) {
  if (!canPair.value || !pets.value) return false
  const record = enrollmentById.value.get(node.deviceId)
  if (record) return !record.configurationManaged && record.kind === 'Desktop' && record.status === 'approved'
  return !identity.value && enrollment.value?.managedBy !== 'platform' && node.transport === 'desktop-tauri'
}

function countTransport(transport: (typeof transports)[number]) {
  return nodeData.value?.nodes.filter((node) => node.transport === transport.id ||
    (node.transport === 'workflow' && 'kind' in transport && enrollmentById.value.get(node.deviceId)?.kind === transport.kind)).length
}

function controlName(deviceId: string) {
  const self = enrollment.value?.self
  if (self?.deviceId === deviceId) return self.name
  return nodeData.value?.nodes.find(node => node.deviceId === deviceId)?.name ?? enrollmentById.value.get(deviceId)?.name ?? deviceId
}
const insecureHttp = globalThis.isSecureContext === false
const insecureAllowed = computed(() => allowsInsecureHttp() || enrollment.value?.allowInsecureHttp === true)
const missingEndpoint = computed(() => enrollment.value?.managedBy === 'platform' && !enrollment.value?.endpoint)

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  actionError.value = undefined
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
    invite.value = await post<EnrollmentInvite>('/api/enrollment/invite', { kind, preauthorizeLinux: false })
    copied.value = false
  })
}

function decide(device: EnrollmentDevice, decision: 'approve' | 'deny' | 'revoke') {
  if (!canPair.value || device.configurationManaged || !window.confirm(t('devices.confirmAction'))) return
  return perform(async () => {
    await post('/api/enrollment/decision', {
      deviceId: device.deviceId, decision, ...(decision === 'approve' ? { verificationCode: codes[device.deviceId]?.trim() } : {}),
    }, ['device-nodes', 'enrollment'])
    delete codes[device.deviceId]
  })
}

function copy(text: string) {
  return perform(async () => {
    await navigator.clipboard.writeText(text)
    copied.value = true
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
    <div class="domain-metrics">
      <article v-for="transport in transports" :key="transport.id" class="sh-card domain-section">
        <div class="domain-row"><component :is="transport.icon" :size="18" /><h2>{{ t(transport.label) }}</h2></div>
        <strong v-if="nodeData" class="device-total domain-numeric">{{ countTransport(transport) }}</strong>
        <div>
          <button v-if="canPair && 'kind' in transport && enrollment && (enrollment.managedBy !== 'platform' || enrollment.endpoint)" type="button" class="domain-button" :disabled="busy" @click="newInvite(transport.kind)">{{ t('devices.invite') }}</button>
          <RouterLink v-else-if="canUseSsh && transport.id === 'ssh'" to="/devices/access" class="domain-button">{{ t('devices.manage') }}</RouterLink>
        </div>
      </article>
    </div>
    <article v-if="canPair && invite" class="sh-card domain-section">
      <header class="domain-header"><h2>{{ t('devices.invitation') }}</h2><button type="button" class="domain-button" @click="invite = undefined">{{ t('common.close') }}</button></header>
      <p class="domain-muted">{{ t('devices.expires', { time: formatDate(locale, invite.bootstrap.expiresAt) }) }}</p>
      <RawContent :text="invite.command ?? invite.deepLink" />
      <div class="domain-actions">
        <button type="button" class="domain-button" data-tone="brand" :disabled="busy || invite.bootstrap.expiresAt <= Date.now()" @click="copy(invite.command ?? invite.deepLink)">{{ t(invite.command ? 'devices.copyCommand' : 'devices.copyInvitation') }}</button>
        <button v-if="!invite.command" type="button" class="domain-button" :disabled="busy || invite.bootstrap.expiresAt <= Date.now()" @click="downloadBootstrap"><Download :size="14" />{{ t('devices.downloadJson') }}</button>
        <p v-if="copied" class="domain-muted" role="status">{{ t('devices.copied') }}</p>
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
          <div v-if="!visibleEnrollment.length" class="domain-empty-box">
            <p>{{ t('devices.emptyEnrollment') }}</p>
          </div>
          <div v-for="device in visibleEnrollment" :key="device.deviceId" class="device-row domain-stack">
            <div class="domain-row domain-split"><h3>{{ device.name }}</h3>
              <span class="domain-badge">{{ t(device.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</span>
              <span class="domain-badge">{{ t(statusLabels[device.status]) }}</span></div>
            <form v-if="canPair && !device.configurationManaged && device.status === 'pending' && (device.expiresAt ?? 0) > Date.now()" class="domain-stack" @submit.prevent="decide(device, 'approve')">
              <label class="domain-field">{{ t('devices.code') }}<input v-model="codes[device.deviceId]" class="domain-input" maxlength="16" required autocomplete="off" /></label>
              <div class="domain-actions"><button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.approve') }}</button><button type="button" class="domain-button" :disabled="busy" @click="decide(device, 'deny')">{{ t('common.reject') }}</button></div>
            </form>
            <div v-else-if="canPair && device.status === 'approved' && !device.configurationManaged"><button type="button" class="domain-button" data-tone="err" :disabled="busy" @click="decide(device, 'revoke')">{{ t('devices.revoke') }}</button></div>
          </div>
        </template>
      </article>
    </div>
  </section>
</template>

<style scoped>
.device-total { font-size: 25px; }
.device-row { border: 1px solid var(--sh-border); border-radius: 8px; padding: 10px; }
.device-mac-tip { border-top: 1px dashed var(--sh-border); padding-top: 10px; }
</style>
