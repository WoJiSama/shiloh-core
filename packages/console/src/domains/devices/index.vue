<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { BellRing, CheckCircle2, ChevronRight, Copy, Download, Laptop, Plus, RefreshCw, Server, Terminal } from 'lucide-vue-next'
import { authState } from '../../lib/api'
import { activeConfirmDialog, confirmAction } from '../../lib/confirmDialog'
import { copyText } from '../../lib/copyText'
import { actOnDeviceNode, availableOperations, type DeviceNode, type DeviceNodesSnapshot } from '../../lib/deviceNodes'
import type { EnrollmentDevice, EnrollmentInvite, EnrollmentKind, EnrollmentSnapshot } from '../../lib/enrollmentApi'
import { allowsInsecureHttp } from '../../lib/workspace'
import { consoleQueries } from '../../lib/consoleQueries'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { accountPoolTag } from '../models/platformAccounts'
import { post, publicError, useDomainResource } from '../resource'
import DeviceDetailDrawer from './DeviceDetailDrawer.vue'
import '../domain.css'

const { locale, t } = useUiPreferences()
const route = useRoute()
const router = useRouter()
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

type TransportId = 'desktop-tauri' | 'headless-daemon' | 'ssh'
type DeviceFilter = 'all' | TransportId
type AddDeviceTab = 'Desktop' | 'HostAgent' | 'ssh'

interface UnifiedDeviceEntry {
  deviceId: string
  name: string
  platform: string
  transport: TransportId
  online: boolean
  node?: DeviceNode
  enrollment?: EnrollmentDevice
}

const transports = [
  { id: 'desktop-tauri' as const, label: 'devices.desktop' as const, icon: Laptop, kind: 'Desktop' as const },
  { id: 'headless-daemon' as const, label: 'devices.host' as const, icon: Server, kind: 'HostAgent' as const },
  { id: 'ssh' as const, label: 'devices.ssh' as const, icon: Terminal },
] as const

const statusLabels = {
  pending: 'status.pending',
  approved: 'devices.approved',
  revoked: 'devices.revoked',
  expired: 'devices.expired',
  denied: 'devices.denied',
} as const
const platformLabels: Record<string, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }
const defaultReleaseBase = 'https://github.com/WoJiSama/shiloh-core/releases/latest/download'
const releasesPageUrl = 'https://github.com/WoJiSama/shiloh-core/releases/latest'
const macFixCommand = 'open "x-apple.systempreferences:com.apple.preference.security"'

const downloadBaseUrl = computed(() => enrollment.value?.desktopDownloadBaseUrl || defaultReleaseBase)
const downloadTargets = computed(() => [
  { id: 'macos-arm', label: 'devices.downloadMacArm' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-macos-aarch64.dmg` },
  { id: 'macos-intel', label: 'devices.downloadMacIntel' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-macos-x86_64.dmg` },
  { id: 'windows', label: 'devices.downloadWin' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-windows-x86_64.exe` },
  { id: 'linux', label: 'devices.downloadLinux' as const, href: `${downloadBaseUrl.value}/shiloh-desktop-linux-x86_64.deb` },
])

const activeFilter = ref<DeviceFilter>('all')
const searchText = ref('')
const addDialog = ref<HTMLDialogElement>()
const addDialogOpen = ref(false)
const addTab = ref<AddDeviceTab>('Desktop')
const selectedId = ref<string>()
const refreshButton = ref<HTMLButtonElement>()
let detailTrigger: HTMLElement | undefined
const detailSession = computed(() => identity.value ? JSON.stringify([
  identity.value.tenantId, identity.value.userId, identity.value.sessionEpoch, identity.value.role,
]) : '')
const detailLabels = computed(() => locale.value === 'zh-CN'
  ? { open: '查看设备详情', trigger: '查看「{name}」的设备详情' }
  : { open: 'View device details', trigger: 'View details for {name}' })

const busy = ref(false)
const actionError = shallowRef<unknown>()
const actionNotice = ref('')
const codeErrors = reactive<Record<string, string>>(Object.create(null))
const approvedNotice = ref('')
const approvedTarget = ref<{ deviceId: string; name: string; online: boolean } | null>(null)
const approvedWaitMaxMs = 90_000
let approvedWaitUntil = 0
const invite = shallowRef<EnrollmentInvite>()
const copiedMode = ref<'none' | 'link' | 'json' | 'command' | 'failed'>('none')
const macFixCopied = ref<'idle' | 'ok' | 'failed'>('idle')
const now = ref(Date.now())
const codes = reactive<Record<string, string>>(Object.create(null))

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
const canCreateInvite = computed(() => canPair.value && Boolean(enrollment.value) && (enrollment.value?.managedBy !== 'platform' || Boolean(enrollment.value?.endpoint)))
const canOpenAddDialog = computed(() => canPair.value || canUseSsh.value)

function isDesktopNode(node: DeviceNode) {
  return node.transport === 'desktop-tauri' ||
    (enrollment.value?.devices.some((device) => device.deviceId === node.deviceId && device.kind === 'Desktop') ?? false)
}

function isDesktopEnrollment(device: EnrollmentDevice) {
  return device.kind === 'Desktop' ||
    (device.kind !== 'HostAgent' && (device.platform === 'macos' || device.platform === 'windows' || device.platform === 'linux'))
}

function classifyNodeTransport(node: DeviceNode): TransportId {
  if (node.transport === 'ssh') return 'ssh'
  if (isDesktopNode(node)) return 'desktop-tauri'
  return 'headless-daemon'
}

function classifyEnrollmentTransport(device: EnrollmentDevice): TransportId {
  return isDesktopEnrollment(device) ? 'desktop-tauri' : 'headless-daemon'
}

function transportLabelKey(transport: TransportId) {
  if (transport === 'desktop-tauri') return 'devices.desktop' as const
  if (transport === 'ssh') return 'devices.ssh' as const
  return 'devices.host' as const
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

const unifiedDevices = computed<UnifiedDeviceEntry[]>(() => {
  const byId = new Map<string, UnifiedDeviceEntry>()
  for (const node of nodeData.value?.nodes ?? []) {
    const record = enrollmentById.value.get(node.deviceId)
    byId.set(node.deviceId, {
      deviceId: node.deviceId,
      name: node.name,
      platform: node.platform,
      transport: classifyNodeTransport(node),
      online: Boolean(node.online),
      node,
      enrollment: record,
    })
  }
  for (const record of activeEnrollments.value) {
    if (record.status === 'pending') continue
    if (byId.has(record.deviceId)) continue
    byId.set(record.deviceId, {
      deviceId: record.deviceId,
      name: record.name,
      platform: record.platform,
      transport: classifyEnrollmentTransport(record),
      online: Boolean(record.online),
      enrollment: record,
    })
  }
  return [...byId.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
})

const filteredDevices = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  return unifiedDevices.value.filter((item) => {
    if (activeFilter.value !== 'all' && item.transport !== activeFilter.value) return false
    if (!q) return true
    return [item.name, item.deviceId, item.platform].some((field) => field.toLowerCase().includes(q))
  })
})

const selectedDevice = computed(() => unifiedDevices.value.find((item) => item.deviceId === selectedId.value))
const selectedEnrollment = computed(() => selectedDevice.value?.enrollment)
const selectedCanRevoke = computed(() => canRevoke(selectedEnrollment.value))
const selectedCanTransfer = computed(() => {
  if (!canPair.value) return false
  const record = selectedEnrollment.value
  return record ? canRevoke(record) && isDesktopEnrollment(record) :
    !identity.value && enrollment.value?.managedBy !== 'platform' && selectedDevice.value?.transport === 'desktop-tauri'
})
const selectedPetEnabled = computed(() => {
  const device = selectedDevice.value
  if (!device || !canPair.value || !pets.value) return
  const record = device.enrollment
  const personalDesktop = record && !record.configurationManaged && record.kind === 'Desktop' && record.status === 'approved'
  if (personalDesktop || device.node && canUsePet(device.node)) return petDevices.value.has(device.deviceId)
})

const onlineCount = computed(() => unifiedDevices.value.filter((item) => item.online).length)

function canUsePet(node: DeviceNode) {
  if (!canPair.value || !pets.value) return false
  const record = enrollmentById.value.get(node.deviceId)
  if (record) return !record.configurationManaged && record.kind === 'Desktop' && record.status === 'approved'
  return !identity.value && enrollment.value?.managedBy !== 'platform' && node.transport === 'desktop-tauri'
}

function canRevoke(device: EnrollmentDevice | undefined): device is EnrollmentDevice {
  return canPair.value && device?.status === 'approved' && !device.configurationManaged
}

function openDeviceDetail(deviceId: string, trigger: EventTarget | null) {
  if (addDialogOpen.value || activeConfirmDialog.value) return
  detailTrigger = trigger instanceof HTMLElement ? trigger : undefined
  selectedId.value = deviceId
}

function closeDeviceDetail() {
  if (!selectedId.value) return
  const previous = detailTrigger
  detailTrigger = undefined
  selectedId.value = undefined
  void nextTick(() => (previous?.isConnected ? previous : refreshButton.value)?.focus())
}

watch(detailSession, closeDeviceDetail)
watch(selectedDevice, (device) => { if (!device) closeDeviceDetail() })

function controlName(deviceId: string) {
  const self = enrollment.value?.self
  if (self?.deviceId === deviceId) return self.name
  return nodeData.value?.nodes.find((node) => node.deviceId === deviceId)?.name ?? enrollmentById.value.get(deviceId)?.name ?? deviceId
}

const insecureHttp = globalThis.isSecureContext === false
const insecureAllowed = computed(() => allowsInsecureHttp() || enrollment.value?.allowInsecureHttp === true)
const missingEndpoint = computed(() => enrollment.value?.managedBy === 'platform' && !enrollment.value?.endpoint)

let tickTimer: ReturnType<typeof setInterval> | undefined
let pollTimer: ReturnType<typeof setInterval> | undefined
let dismissNoticeTimer: ReturnType<typeof setTimeout> | undefined
let actionNoticeTimer: ReturnType<typeof setTimeout> | undefined
let approveRefreshTimer: ReturnType<typeof setTimeout> | undefined

function showActionNotice(text: string) {
  if (actionNoticeTimer) clearTimeout(actionNoticeTimer)
  actionNotice.value = text
  actionNoticeTimer = setTimeout(() => {
    actionNoticeTimer = undefined
    actionNotice.value = ''
  }, 4000)
}

function clearActionNotice() {
  if (actionNoticeTimer) {
    clearTimeout(actionNoticeTimer)
    actionNoticeTimer = undefined
  }
  actionNotice.value = ''
}

function openAddDialog(tab?: AddDeviceTab) {
  if (!canOpenAddDialog.value) return
  closeDeviceDetail()
  addTab.value = tab ?? (canPair.value ? 'Desktop' : 'ssh')
  actionError.value = undefined
  addDialogOpen.value = true
  if (addDialog.value && !addDialog.value.open) {
    if (typeof addDialog.value.showModal === 'function') addDialog.value.showModal()
    else addDialog.value.setAttribute('open', '')
  }
}

function closeAddDialog() {
  if (addDialog.value?.open) {
    if (typeof addDialog.value.close === 'function') addDialog.value.close()
    else addDialog.value.removeAttribute('open')
  }
  addDialogOpen.value = false
}

function onAddDialogClose() {
  addDialogOpen.value = false
}

function focusPendingBanner(deviceId: string) {
  void nextTick(() => {
    const item = document.querySelector<HTMLElement>(`[data-testid="pending-approval-item"][data-device-id="${CSS.escape ? CSS.escape(deviceId) : deviceId}"]`)
    const banner = item ?? document.querySelector<HTMLElement>('[data-testid="pending-approval-banner"]')
    banner?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    item?.querySelector<HTMLInputElement>('input.device-code-input')?.focus?.()
  })
}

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
watch(() => pendingDevices.value.length, (next, prev) => {
  if (next > (prev ?? 0) && addDialogOpen.value) {
    closeAddDialog()
    const newest = pendingDevices.value[0]
    if (newest) focusPendingBanner(newest.deviceId)
  }
})

watch(() => route.query.add, (value) => {
  if (!value || !canOpenAddDialog.value) return
  const tab: AddDeviceTab | undefined =
    value === 'Desktop' || value === 'HostAgent' || value === 'ssh' ? value : undefined
  void nextTick(() => {
    openAddDialog(tab)
    const { add: _removed, ...rest } = route.query
    void router.replace({ query: rest, hash: route.hash })
  })
}, { immediate: true })

onMounted(() => {
  tickTimer = setInterval(() => { now.value = Date.now() }, 1000)
  pollTimer = setInterval(() => {
    if (document.hidden || busy.value) return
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
  clearActionNotice()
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
  clearActionNotice()
  busy.value = true
  try { await work() }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

function refresh() {
  refreshNodes()
  refreshEnrollment()
}

function changePet(node: DeviceNode, enabled: boolean) {
  if (!canUsePet(node)) return
  return perform(async () => {
    pets.value = await post('/api/platform/pet', { deviceId: node.deviceId, enabled }, [petTag])
    showActionNotice(t(enabled ? 'devices.petEnabled' : 'devices.petDisabled', { name: node.name }))
  })
}

async function changeNode(control: NonNullable<DeviceNodesSnapshot['controls']>[number]) {
  if (!nodeData.value?.controls?.includes(control)) return
  if (
    control.enabled &&
    !(await confirmAction({
      title: t('devices.stopNode'),
      message: t('devices.confirmAction'),
      confirmText: t('common.confirm'),
      cancelText: t('common.cancel'),
      danger: true,
    }))
  ) return
  const nextStart = !control.enabled
  return perform(async () => {
    await actOnDeviceNode({ action: nextStart ? 'start' : 'stop', deviceId: control.deviceId }, AbortSignal.timeout(15_000))
    consoleQueries.invalidate(['device-nodes', 'enrollment'])
    showActionNotice(t(nextStart ? 'devices.nodeStarted' : 'devices.nodeStopped', { name: controlName(control.deviceId) }))
  })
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

async function decide(device: EnrollmentDevice, decision: 'approve' | 'deny' | 'revoke') {
  if (!canPair.value || device.configurationManaged) return
  if (decision === 'approve') {
    const code = codes[device.deviceId]?.trim() ?? ''
    if (!/^\d{6}$/.test(code) || (device.verificationCode && code !== device.verificationCode)) {
      codeErrors[device.deviceId] = t('devices.codeMismatch')
      return
    }
    delete codeErrors[device.deviceId]
  } else {
    const session = detailSession.value
    const latest = () => enrollmentById.value.get(device.deviceId)
    if (decision === 'revoke' && !canRevoke(latest())) return
    const confirmed = await confirmAction({
      title: t(decision === 'revoke' ? 'devices.revoke' : 'common.reject'), message: t('devices.confirmAction'),
      confirmText: t('common.confirm'), cancelText: t('common.cancel'), danger: true,
    })
    if (!confirmed || session !== detailSession.value || !canPair.value || decision === 'revoke' && !canRevoke(latest())) return
  }
  return perform(async () => {
    if (decision === 'approve') {
      clearDismissNoticeTimer()
      clearApproveRefreshTimer()
    }
    await post('/api/enrollment/decision', {
      deviceId: device.deviceId, decision, ...(decision === 'approve' ? { verificationCode: codes[device.deviceId]?.trim() } : {}),
    }, ['device-nodes', 'enrollment', accountPoolTag])
    delete codes[device.deviceId]
    delete codeErrors[device.deviceId]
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
    } else {
      showActionNotice(t(decision === 'revoke' ? 'devices.revokedNotice' : 'devices.deniedNotice', { name: device.name }))
    }
  })
}

async function copy(text: string, mode: 'link' | 'json' | 'command' = 'link') {
  const ok = await copyText(text)
  copiedMode.value = ok ? mode : 'failed'
}

async function copyMacFix() {
  const ok = await copyText(macFixCommand)
  macFixCopied.value = ok ? 'ok' : 'failed'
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

function refreshDeviceDetail() {
  refresh()
  if (identity.value?.role === 'owner') consoleQueries.invalidate([accountPoolTag])
}

function requestUpgrade(node: DeviceNode) {
  if (!canUpgrade(node)) return
  return perform(async () => {
    await actOnDeviceNode({ action: 'request', deviceId: node.deviceId, operation: 'upgrade' }, AbortSignal.timeout(15_000))
    consoleQueries.invalidate(['device-nodes'])
    showActionNotice(t('devices.upgradeRequested', { name: node.name }))
  })
}

async function approveUpgrade(node: DeviceNode) {
  if (!canUseSsh.value || !node.pending) return
  if (
    !(await confirmAction({
      title: t('devices.upgrade'),
      message: t('devices.confirmUpgrade'),
      confirmText: t('common.approve'),
      cancelText: t('common.cancel'),
    }))
  ) return
  const { taskId, approvalId } = node.pending
  return perform(async () => {
    await actOnDeviceNode({ action: 'approve', deviceId: node.deviceId, taskId, approvalId }, AbortSignal.timeout(15_000))
    consoleQueries.invalidate(['device-nodes', 'enrollment'])
    showActionNotice(t('devices.upgradeApproved', { name: node.name }))
  })
}
</script>

<template>
  <section class="domain" :inert="!!selectedDevice">
    <header class="domain-header">
      <div><h1>{{ t('nav.devices') }}</h1><p>{{ t('devices.description') }}</p></div>
      <div class="domain-actions">
        <button ref="refreshButton" type="button" class="domain-button" @click="refresh"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <button
          v-if="canOpenAddDialog"
          type="button"
          class="domain-button"
          data-tone="brand"
          data-testid="open-add-device"
          @click="openAddDialog()"
        >
          <Plus :size="15" />{{ t('devices.add') }}
        </button>
      </div>
    </header>

    <div
      v-if="(enrollment && (enrollment.self || enrollment.endpoint || missingEndpoint)) || nodeData?.controls?.length || canPair || canUseSsh"
      class="wb-status-bar"
    >
      <div class="wb-status-bar-main">
        <span class="wb-dot" :data-tone="missingEndpoint ? 'warn' : 'ok'" aria-hidden="true" />
        <template v-if="enrollment?.self">
          <span>{{ t('devices.hub') }}</span>
          <strong>{{ enrollment.self.name }}</strong>
        </template>
        <span v-else-if="enrollment?.endpoint">{{ t('devices.hubEndpoint') }}</span>
        <span v-if="enrollment?.endpoint" class="domain-muted domain-wrap">{{ enrollment.endpoint }}</span>
        <span v-else-if="missingEndpoint" class="domain-muted">
          {{ t(canManageHost ? 'devices.endpointMissing' : 'devices.enrollmentEndpointUnavailable') }}
        </span>
        <template v-for="control in nodeData?.controls" :key="control.deviceId">
          <span class="domain-muted">·</span>
          <span>{{ controlName(control.deviceId) }}: {{ t(control.enabled ? 'devices.nodeEnabled' : 'devices.nodeDisabled') }}</span>
          <button type="button" class="wb-ghost-btn" data-tone="brand" :disabled="busy" data-testid="device-host-toggle" @click="changeNode(control)">
            {{ t(control.enabled ? 'devices.stopNode' : 'devices.startNode') }}
          </button>
        </template>
      </div>
      <div class="domain-actions">
        <RouterLink v-if="missingEndpoint && canManageHost" to="/settings#transport-security" class="wb-ghost-btn" data-tone="brand">
          {{ t('devices.openTransportSettings') }}
        </RouterLink>
        <RouterLink v-if="canPair || canUseSsh" to="/devices/access" class="wb-ghost-btn">
          {{ t(canUseSsh && canPair ? 'devices.moreActions' : canPair ? 'devices.transfers' : 'devices.openSsh') }}
        </RouterLink>
      </div>
    </div>

    <div v-if="nodeData || enrollment" class="wb-kpi-grid">
      <div class="wb-kpi">
        <span class="wb-kpi-label">{{ t('devices.connected') }}</span>
        <strong class="wb-kpi-value" :data-tone="onlineCount > 0 ? 'ok' : undefined">{{ onlineCount }} / {{ unifiedDevices.length }}</strong>
        <span class="wb-kpi-sub">{{ t('devices.summaryOnline', { online: onlineCount, total: unifiedDevices.length }) }}</span>
      </div>
      <div v-for="transport in transports" :key="transport.id" class="wb-kpi">
        <span class="wb-kpi-label">
          <span>{{ t(transport.label) }}</span>
          <component :is="transport.icon" :size="14" aria-hidden="true" />
        </span>
        <strong v-if="nodeData" class="wb-kpi-value device-total">{{ transportCount(transport) }}</strong>
        <strong v-else class="wb-kpi-value">—</strong>
      </div>
    </div>

    <p v-if="actionError && !addDialogOpen && !selectedDevice" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <div v-if="actionNotice" class="device-approved-notice domain-row domain-split" role="status">
      <div class="domain-row">
        <CheckCircle2 :size="16" />
        <span>{{ actionNotice }}</span>
      </div>
      <button type="button" class="device-notice-close" :aria-label="t('common.close')" @click="clearActionNotice">×</button>
    </div>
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
          <BellRing :size="16" />
          <div>
            <h2>{{ t('devices.pendingTitle', { count: pendingDevices.length }) }}</h2>
            <p class="domain-muted">{{ t('devices.pendingHint') }}</p>
          </div>
        </div>
      </div>
      <div class="wb-card-grid-wide">
        <div v-for="device in pendingDevices" :key="device.deviceId" class="device-approval-item domain-stack" data-testid="pending-approval-item" :data-device-id="device.deviceId">
          <div class="domain-row domain-split">
            <div class="domain-row">
              <strong>{{ device.name }}</strong>
              <span class="domain-badge">{{ platformLabels[device.platform] ?? device.platform }}</span>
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
                @input="delete codeErrors[device.deviceId]"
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
          <p v-if="codeErrors[device.deviceId]" class="domain-error" role="alert">{{ codeErrors[device.deviceId] }}</p>
        </div>
      </div>
    </section>

    <section class="domain-stack" data-testid="device-fleet-card">
      <div class="wb-toolbar">
        <div class="domain-row">
          <h2 id="desktop-companion" class="wb-section-title">{{ t('devices.connected') }} ({{ filteredDevices.length }})</h2>
          <div class="wb-pills" role="group" :aria-label="t('devices.summaryFilterHint')">
            <button type="button" class="wb-pill" :aria-pressed="activeFilter === 'all'" @click="activeFilter = 'all'">
              <span>{{ t('devices.summaryAll') }}</span>
              <strong class="domain-numeric">{{ unifiedDevices.length }}</strong>
            </button>
            <button
              v-for="transport in transports"
              :key="transport.id"
              type="button"
              class="wb-pill"
              :aria-pressed="activeFilter === transport.id"
              @click="activeFilter = activeFilter === transport.id ? 'all' : transport.id"
            >
              <component :is="transport.icon" :size="13" aria-hidden="true" />
              <span>{{ t(transport.label) }}</span>
            </button>
          </div>
        </div>
        <input
          v-if="unifiedDevices.length > 2"
          v-model="searchText"
          type="search"
          class="wb-search"
          :placeholder="t('devices.connected')"
          :aria-label="t('devices.connected')"
        />
      </div>

      <div v-if="nodeError && insecureHttp && !insecureAllowed" class="domain-stack">
        <p class="domain-error" role="alert">{{ t('devices.secureGuide') }}</p>
        <div v-if="canManageHost"><RouterLink to="/settings#transport-security" class="domain-button">{{ t('devices.openTransportSettings') }}</RouterLink></div>
      </div>
      <p v-else-if="nodeError" class="domain-error" role="alert">{{ publicError(locale, nodeError) }}</p>
      <p v-if="enrollmentError" class="domain-error" role="alert">{{ publicError(locale, enrollmentError) }}</p>
      <p v-if="insecureHttp && insecureAllowed" class="domain-muted">{{ t('devices.insecureActive') }}</p>
      <p v-else-if="(nodeLoading && !nodeData) && (enrollmentLoading && !enrollment)" class="domain-muted" role="status">{{ t('common.loading') }}</p>

      <div v-else-if="!unifiedDevices.length" class="domain-empty-box">
        <p>{{ t('devices.emptyNodes') }}</p>
        <div class="domain-actions">
          <button v-if="canOpenAddDialog" type="button" class="domain-button" data-tone="brand" :disabled="busy" @click="openAddDialog()">
            <Plus :size="14" />{{ t('devices.add') }}
          </button>
          <RouterLink v-if="canManageHost && missingEndpoint" to="/settings#transport-security" class="domain-button">
            {{ t('devices.openTransportSettings') }}
          </RouterLink>
        </div>
      </div>

      <div v-else-if="!filteredDevices.length" class="domain-empty-box">
        <p>{{ t('devices.emptyFiltered') }}</p>
        <button type="button" class="domain-button" @click="activeFilter = 'all'; searchText = ''">{{ t('devices.showAll') }}</button>
      </div>

      <div v-else class="wb-card-grid-wide">
        <article
          v-for="item in filteredDevices"
          :key="item.deviceId"
          class="wb-tile device-tile"
          data-testid="device-item"
          :data-device-id="item.deviceId"
        >
          <div class="wb-tile-head">
            <div class="wb-tile-title">
              <span class="wb-dot" :data-tone="item.online ? 'ok' : undefined" aria-hidden="true" />
              <h3 class="device-tile-name">
                <button
                  type="button"
                  class="device-open-details"
                  data-testid="device-open-details"
                  :aria-label="detailLabels.trigger.replace('{name}', () => item.name)"
                  :title="detailLabels.open"
                  aria-haspopup="dialog"
                  @click.stop="openDeviceDetail(item.deviceId, $event.currentTarget)"
                >
                  <span class="domain-truncate">{{ item.name }}</span>
                  <ChevronRight :size="14" aria-hidden="true" />
                </button>
              </h3>
            </div>
            <span class="domain-badge" :data-tone="item.online ? 'ok' : undefined">
              {{ item.node ? t(item.online ? 'common.online' : 'common.offline') : t('devices.waitingOnline') }}
            </span>
          </div>

          <div class="domain-actions">
            <span class="domain-badge">{{ t(transportLabelKey(item.transport)) }}</span>
            <span v-if="item.platform" class="domain-badge">{{ platformLabels[item.platform] ?? item.platform }}</span>
            <span v-if="item.enrollment" class="domain-badge">
              {{ t(item.enrollment.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}
            </span>
          </div>

          <div class="wb-tile-body">
            <span class="domain-truncate" :title="item.deviceId">{{ item.deviceId }}</span>
            <span v-if="item.node?.transport === 'workflow' && item.node.online">
              {{ t(item.node.busy ? 'devices.workflowBusy' : item.node.workflowReady ? 'devices.workflowReady' : 'devices.workflowUnavailable') }}
            </span>
            <span v-if="item.node?.online && item.node.connectedAt">
              {{ t('devices.connectedAt', { time: formatDate(locale, item.node.connectedAt) }) }}
            </span>
            <span v-else-if="item.node && !item.node.online && item.node.disconnectedAt">
              {{ t('devices.disconnectedAt', { time: formatDate(locale, item.node.disconnectedAt) }) }}
            </span>
            <span v-if="item.node?.upgrade === 'pending'">{{ t('devices.upgradePending') }}</span>
            <span v-if="item.node?.fingerprint" class="domain-truncate" :title="item.node.fingerprint">{{ item.node.fingerprint }}</span>
          </div>

          <div class="wb-tile-foot">
            <div class="domain-actions">
              <button
                v-if="item.node && canUsePet(item.node)"
                class="wb-ghost-btn"
                data-tone="brand"
                type="button"
                data-testid="device-pet-toggle"
                :disabled="busy"
                :aria-pressed="petDevices.has(item.deviceId)"
                @click.stop="changePet(item.node, !petDevices.has(item.deviceId))"
              >
                {{ t(petDevices.has(item.deviceId) ? 'workbench.disablePet' : 'workbench.enablePet') }}
              </button>
              <button
                v-if="item.node && canUseSsh && canUpgrade(item.node)"
                type="button"
                class="wb-ghost-btn"
                :disabled="busy"
                @click.stop="requestUpgrade(item.node)"
              >
                {{ t('devices.upgrade') }}
              </button>
              <button
                v-else-if="item.node && canUseSsh && item.node.pending?.operation === 'upgrade'"
                type="button"
                class="wb-ghost-btn"
                data-tone="brand"
                :disabled="busy"
                @click.stop="approveUpgrade(item.node)"
              >
                {{ t('common.approve') }}
              </button>
            </div>
            <button
              v-if="canRevoke(item.enrollment)"
              type="button"
              class="wb-ghost-btn"
              data-tone="err"
              :disabled="busy"
              @click.stop="decide(item.enrollment, 'revoke')"
            >
              {{ t('devices.revoke') }}
            </button>
          </div>
        </article>
      </div>
    </section>

    <DeviceDetailDrawer
      v-if="selectedDevice"
      :key="selectedDevice.deviceId"
      :name="selectedDevice.name"
      :device-id="selectedDevice.deviceId"
      :platform="platformLabels[selectedDevice.platform] ?? selectedDevice.platform"
      :transport="t(transportLabelKey(selectedDevice.transport))"
      :online="selectedDevice.online"
      :node="selectedDevice.node"
      :enrollment="selectedEnrollment"
      :can-read-inventory="identity?.role === 'owner'"
      :can-transfer="selectedCanTransfer"
      :can-revoke="selectedCanRevoke"
      :pet-state="selectedPetEnabled ? 'enabled' : selectedPetEnabled === false ? 'disabled' : undefined"
      :loading="nodeLoading || enrollmentLoading"
      :revoking="busy"
      :error="actionError ?? nodeError ?? enrollmentError"
      @close="closeDeviceDetail"
      @refresh="refreshDeviceDetail"
      @revoke="selectedEnrollment && decide(selectedEnrollment, 'revoke')"
    />

    <details v-if="historicalEnrollments.length" class="device-history domain-details" data-testid="enrollment-history">
      <summary>{{ t('devices.enrollmentHistory', { count: historicalEnrollments.length }) }}</summary>
      <div class="wb-table-wrap device-history-list">
        <table class="wb-table">
          <tbody>
            <tr v-for="device in historicalEnrollments" :key="device.deviceId" class="device-row-history">
              <td>
                <span class="wb-cell-title">{{ device.name }}</span>
                <span v-if="device.platform" class="wb-cell-sub">{{ platformLabels[device.platform] ?? device.platform }}</span>
              </td>
              <td><span class="domain-badge">{{ t(device.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</span></td>
              <td class="col-actions"><span class="domain-badge" :data-tone="statusTone(effectiveEnrollmentStatus(device))">{{ t(statusLabels[effectiveEnrollmentStatus(device)]) }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>

    <dialog
      ref="addDialog"
      class="domain-dialog device-add-dialog"
      data-testid="add-device-dialog"
      :aria-label="t('devices.add')"
      @close="onAddDialogClose"
      @cancel="onAddDialogClose"
    >
      <div class="domain-section">
        <header class="domain-header">
          <div>
            <h2>{{ t('devices.add') }}</h2>
            <p class="domain-muted">{{ t('devices.addDesc') }}</p>
          </div>
          <button type="button" class="domain-button" @click="closeAddDialog">{{ t('common.close') }}</button>
        </header>

        <div class="domain-actions" role="tablist">
          <button
            v-if="canPair"
            type="button"
            class="domain-button"
            role="tab"
            :aria-selected="addTab === 'Desktop'"
            :data-tone="addTab === 'Desktop' ? 'brand' : undefined"
            @click="addTab = 'Desktop'"
          >
            <Laptop :size="14" />{{ t('devices.desktop') }}
          </button>
          <button
            v-if="canPair"
            type="button"
            class="domain-button"
            role="tab"
            :aria-selected="addTab === 'HostAgent'"
            :data-tone="addTab === 'HostAgent' ? 'brand' : undefined"
            @click="addTab = 'HostAgent'"
          >
            <Server :size="14" />{{ t('devices.host') }}
          </button>
          <button
            v-if="canUseSsh"
            type="button"
            class="domain-button"
            role="tab"
            :aria-selected="addTab === 'ssh'"
            :data-tone="addTab === 'ssh' ? 'brand' : undefined"
            @click="addTab = 'ssh'"
          >
            <Terminal :size="14" />{{ t('devices.ssh') }}
          </button>
        </div>

        <p v-if="actionError && addDialogOpen" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>

        <template v-if="addTab === 'Desktop' || addTab === 'HostAgent'">
          <p class="domain-muted">
            {{ t(addTab === 'Desktop' ? 'devices.addDesktopHint' : 'devices.addHostHint') }}
          </p>

          <div v-if="missingEndpoint" class="domain-stack">
            <p class="domain-error" role="alert">{{ t(canManageHost ? 'devices.endpointMissing' : 'devices.enrollmentEndpointUnavailable') }}</p>
            <div v-if="canManageHost">
              <RouterLink to="/settings#transport-security" class="domain-button" @click="closeAddDialog">
                {{ t('devices.openTransportSettings') }}
              </RouterLink>
            </div>
          </div>

          <div v-else class="domain-actions">
            <button
              type="button"
              class="domain-button"
              data-tone="brand"
              data-testid="generate-invite-btn"
              :disabled="busy || !canCreateInvite"
              @click="newInvite(addTab)"
            >
              {{ t('devices.invite') }}
            </button>
          </div>

          <div v-if="canPair && invite" class="device-invite-box domain-stack" data-testid="device-invite-result">
            <div class="domain-row domain-split">
              <strong>{{ t('devices.invitation') }}</strong>
              <span class="domain-muted domain-numeric">
                {{ t('devices.expires', { time: formatDate(locale, invite.bootstrap.expiresAt) }) }} · {{ t('devices.expiresIn', { seconds: inviteSeconds }) }}
              </span>
            </div>
            <p class="domain-muted">{{ t('devices.waitingDevice') }}</p>
            <RawContent :text="invite.command ?? invite.deepLink" />
            <div class="domain-actions">
              <button type="button" class="domain-button" data-tone="brand" :disabled="busy || inviteSeconds <= 0" @click="copy(invite.command ?? invite.deepLink, invite.command ? 'command' : 'link')">
                <Copy :size="14" />{{ t(invite.command ? 'devices.copyCommand' : 'devices.copyInvitation') }}
              </button>
              <button v-if="!invite.command" type="button" class="domain-button" :disabled="busy || inviteSeconds <= 0" @click="copy(JSON.stringify(invite.bootstrap, null, 2), 'json')">
                <Copy :size="14" />{{ t('devices.copyJson') }}
              </button>
              <button v-if="!invite.command" type="button" class="domain-button" :disabled="busy || inviteSeconds <= 0" @click="downloadBootstrap">
                <Download :size="14" />{{ t('devices.downloadJson') }}
              </button>
            </div>
            <p v-if="copiedMode !== 'none'" :class="copiedMode === 'failed' ? 'domain-error' : 'domain-muted'" :role="copiedMode === 'failed' ? 'alert' : 'status'">
              {{ t(copiedMode === 'failed' ? 'devices.copyFailed' : copiedMode === 'json' ? 'devices.copiedJson' : copiedMode === 'link' ? 'devices.copiedLink' : 'devices.copied') }}
            </p>
          </div>

          <section v-if="addTab === 'Desktop'" class="device-download-box domain-stack">
            <div class="domain-row domain-split">
              <h3>{{ t('devices.downloadTitle') }}</h3>
              <a :href="releasesPageUrl" target="_blank" rel="noopener noreferrer" class="domain-button">{{ t('devices.downloadReleases') }}</a>
            </div>
            <div class="domain-actions">
              <a v-for="target in downloadTargets" :key="target.id" :href="target.href" target="_blank" rel="noopener noreferrer" class="domain-button">
                <Download :size="14" />{{ t(target.label) }}
              </a>
            </div>
            <p class="domain-muted">{{ t('devices.pairSteps') }}</p>
            <details class="domain-details">
              <summary>{{ t('devices.macTroubleshooting') }}</summary>
              <div class="device-mac-tip domain-stack">
                <p class="domain-muted">{{ t('devices.macUnsignedHint') }}</p>
                <div class="domain-actions">
                  <RawContent :text="macFixCommand" />
                  <button type="button" class="domain-button" :disabled="busy" @click="copyMacFix">
                    {{ t(macFixCopied === 'ok' ? 'devices.macFixCopied' : 'devices.copyMacFix') }}
                  </button>
                  <span v-if="macFixCopied === 'failed'" class="domain-error" role="alert">{{ t('devices.copyFailed') }}</span>
                </div>
              </div>
            </details>
          </section>
        </template>

        <template v-else-if="addTab === 'ssh'">
          <p class="domain-muted">{{ t('devices.addSshHint') }}</p>
          <div class="domain-actions">
            <RouterLink to="/devices/access" class="domain-button" data-tone="brand" @click="closeAddDialog">
              {{ t('devices.openSsh') }}
            </RouterLink>
          </div>
        </template>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
.device-tile { position: relative; }
.device-tile-name { min-width: 0; }
.device-open-details {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: start;
}
.device-open-details::after { position: absolute; inset: 0; content: ''; border-radius: var(--sh-radius-md); }
.device-open-details svg { flex: none; color: var(--sh-text-3); }
.device-open-details:focus-visible { outline: none; }
.device-open-details:focus-visible::after { outline: 2px solid var(--sh-brand); outline-offset: 2px; }
.device-tile .wb-tile-foot button { position: relative; z-index: 1; }
.device-total {
  font-size: 12px;
}
.device-add-dialog {
  width: min(640px, calc(100vw - 32px));
}
.device-invite-box,
.device-download-box {
  padding: 12px;
  border: 1px solid var(--sh-border);
  border-radius: 10px;
  background: var(--sh-subtle);
}
.device-mac-tip {
  margin-top: 10px;
}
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
