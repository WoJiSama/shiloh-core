<script setup lang="ts">
import { Clipboard, Download, Laptop, RefreshCw, Server, ShieldCheck } from 'lucide-vue-next'
import { NAlert, NButton, NSpin, NTag } from 'naive-ui'
import {
  computed,
  onDeactivated,
  onMounted,
  onUnmounted,
  reactive,
  ref,
  shallowRef,
  watch
} from 'vue'
import { ApiError, authState } from '../lib/api'
import { copyText } from '../lib/copyText'
import { useUiPreferences } from '../shared-ui'
import DeviceNodesPanel from './DeviceNodesPanel.vue'
import {
  decideEnrollment,
  fetchEnrollment,
  inviteEnrollment,
  type EnrollmentDecision,
  type EnrollmentDevice,
  type EnrollmentInvite,
  type EnrollmentKind,
  type EnrollmentStatus
} from '../lib/enrollmentApi'
import { useOpsResource } from '../lib/operations'

const { locale, t } = useUiPreferences()
const isEn = computed(() => locale.value === 'en-US')
const copy = {
  'zh-CN': {
    loadFailed: '无法加载设备登记。请刷新后重试。',
    title: 'Hub 设备登记',
    subtitle: '发放一次性邀请，核对新设备并管理接入权限。',
    refresh: '刷新登记',
    loading: '正在加载设备登记',
    currentHub: '当前 Hub',
    localNode: '本机节点',
    containerProcess: '容器内的 Hub 进程',
    localProcess: '本机 Hub 进程',
    hubNote: '（云端中枢）。中枢只负责统一编排与转发，不直接接管你的电脑或其它服务器；如需纳管设备，请在右侧生成一次性邀请，在目标设备上安装桌面客户端或宿主机代理完成登记。',
    endpointLabel: '接入地址',
    endpointMissing: '接入地址：尚未配置（需设置 HTTPS 地址',
    addDevice: '添加设备',
    inviteHint: '邀请有效期为 3 分钟，仅可使用一次。请只发给你要登记的设备。',
    deviceType: '设备类型',
    hostAgentOpt: '宿主机代理（HostAgent）',
    desktopOpt: '桌面客户端（Desktop）',
    downloadPrompt: '还没有安装 Hespera Desktop？直接下载安装包：',
    generateInvite: '生成一次性邀请',
    linuxPreauth: 'Linux 无人值守预授权',
    missingEndpointTitle: '需先配置接入地址，才能生成设备邀请',
    reasonLabel: '原因：',
    missingEndpointReason: '设备邀请内含一次性接入凭据，当前中枢尚未配置对外接入地址。',
    recommendedLabel: '推荐做法（免费 HTTPS）：',
    recommendedDesc: '使用免费的 Let\'s Encrypt IP 证书（无需买域名）或自有域名配合 Caddy 自动签发 HTTPS，然后在',
    transportLink: '系统设置 → 传输安全',
    recommendedSuffix: '填入 https://... 接入地址。',
    noHttpsLabel: '如果暂时没有 HTTPS：',
    noHttpsDesc: '也可前往',
    noHttpsSuffix: '手动开启「允许明文 HTTP 模式」并填入当前 http:// 地址即可全链路启用。',
    insecureTitle: '当前为非加密 HTTP 模式',
    insecurePrefix: '已启用明文 HTTP 邀请（',
    insecureMid: '）。桌面客户端登记时请勾选「允许非加密 HTTP 连接」，Linux 代理已自动附带',
    insecureSuffix: '；建议配置免费 HTTPS 证书后在',
    settingsLink: '系统设置',
    insecureClose: '关闭。',
    confirmSkipTitle: '确认跳过人工核对',
    confirmSkipDesc: '持有此邀请的 Linux 宿主机代理可直接登记，仅获得只读的 device.status 权限。请只在你控制的 Linux 主机上使用。',
    confirmLinuxBtn: '确认生成 Linux 预授权',
    cancel: '取消',
    oneTimeInvite: '一次性邀请',
    expiresIn: ' 秒后过期',
    inviteLink: '邀请链接',
    copyLink: '复制邀请链接',
    copyJson: '复制邀请 JSON',
    downloadJson: '下载引导 JSON',
    hideInvite: '隐藏邀请',
    linuxHint: '在目标 Linux 主机上运行。命令含一次性凭据。',
    linuxAria: 'Linux 启动命令',
    copyCommand: '复制启动命令',
    recordsTitle: '登记记录',
    noRecords: '暂无登记记录。生成邀请后，在目标设备上发起登记。',
    online: '在线',
    offline: '离线',
    verifyHint: '核对目标设备显示的六位验证码。两端一致后，输入该设备上的验证码。',
    hubShows: 'Hub 显示',
    deviceCode: '设备上的六位验证码',
    approve: '同意登记',
    deny: '拒绝登记',
    revoke: '撤销权限',
    revokeConfirm: '撤销后，此设备将失去接入权限。重新接入需要再次登记。',
    denyConfirm: '拒绝后，此设备需要新邀请才能重新发起登记。',
    confirmRevoke: '确认撤销',
    confirmDeny: '确认拒绝',
    copiedLink: '已复制邀请链接。',
    copiedJson: '已复制邀请 JSON。',
    copiedCommand: '已复制启动命令。',
    copyFailed: '无法访问剪贴板，请手动选择并复制。',
    inviteExpired: '邀请已过期，请重新生成。',
    inviteFailed: '生成邀请失败，请重试。',
    codeMismatch: '两端的六位验证码必须完全一致。',
    statusUpdated: '设备状态已更新为「{status}」。',
    submitFailed: '提交失败，请刷新并检查设备状态。',
    forbidden: '当前账号无权管理设备登记。',
    unauthorized: '登录状态已失效，请重新登录。',
    conflict: '登记状态已变化，请刷新后核对。',
    unavailable: '当前中枢尚未配置安全接入地址（SHILOH_PUBLIC_ORIGIN）或邀请签发过于频繁，请先配置 HTTPS 地址后重试。',
  },
  'en-US': {
    loadFailed: 'Could not load device registrations. Refresh and try again.',
    title: 'Hub Enrollment',
    subtitle: 'Issue one-time invitations, verify new devices, and manage access.',
    refresh: 'Refresh',
    loading: 'Loading device registrations',
    currentHub: 'Current Hub',
    localNode: 'This node',
    containerProcess: 'Containerized Hub process',
    localProcess: 'Local Hub process',
    hubNote: ' (central hub). The hub coordinates and relays requests; to manage a computer or server, generate a one-time invitation on the right and install the desktop client or host agent on the target device.',
    endpointLabel: 'Endpoint',
    endpointMissing: 'Endpoint: not configured yet (set HTTPS',
    addDevice: 'Add device',
    inviteHint: 'Invitations expire in 3 minutes and can only be used once. Share only with the device you want to enroll.',
    deviceType: 'Device type',
    hostAgentOpt: 'Host Agent (HostAgent)',
    desktopOpt: 'Desktop Client (Desktop)',
    downloadPrompt: 'Haven’t installed Hespera Desktop yet? Download the installer:',
    generateInvite: 'Create one-time invitation',
    linuxPreauth: 'Linux unattended pre-authorization',
    missingEndpointTitle: 'Configure a public endpoint before issuing invitations',
    reasonLabel: 'Why: ',
    missingEndpointReason: 'Device invitations contain a one-time credential, and this hub does not have a public endpoint configured yet.',
    recommendedLabel: 'Recommended (free HTTPS): ',
    recommendedDesc: 'Use a free Let’s Encrypt IP certificate (no domain needed) or your own domain with Caddy, then open ',
    transportLink: 'Settings → Transport security',
    recommendedSuffix: ' and enter the https://... origin.',
    noHttpsLabel: 'No HTTPS yet? ',
    noHttpsDesc: 'Open ',
    noHttpsSuffix: ' to enable plaintext HTTP mode and enter your http:// origin.',
    insecureTitle: 'Plaintext HTTP mode is active',
    insecurePrefix: 'Plaintext HTTP invitations are enabled (',
    insecureMid: '). Check "Allow plaintext HTTP connection" on desktop clients; Linux agents include ',
    insecureSuffix: '. Switch to free HTTPS and turn this off in ',
    settingsLink: 'Settings',
    insecureClose: '.',
    confirmSkipTitle: 'Confirm skipping manual verification',
    confirmSkipDesc: 'A Linux host agent using this invitation can enroll directly with read-only device.status access. Use only on Linux hosts you control.',
    confirmLinuxBtn: 'Confirm Linux pre-authorization',
    cancel: 'Cancel',
    oneTimeInvite: 'One-time invitation',
    expiresIn: 's remaining',
    inviteLink: 'Invitation link',
    copyLink: 'Copy invitation link',
    copyJson: 'Copy invitation JSON',
    downloadJson: 'Download bootstrap JSON',
    hideInvite: 'Hide invitation',
    linuxHint: 'Run on the target Linux host. This command contains a one-time credential.',
    linuxAria: 'Linux launch command',
    copyCommand: 'Copy command',
    recordsTitle: 'Registrations',
    noRecords: 'No device registrations yet. Create an invitation and start enrollment on your target device.',
    online: 'Online',
    offline: 'Offline',
    verifyHint: 'Compare the 6-digit code shown on the target device. Enter it once both sides match.',
    hubShows: 'Hub shows',
    deviceCode: '6-digit code on device',
    approve: 'Approve',
    deny: 'Decline',
    revoke: 'Revoke access',
    revokeConfirm: 'Revoking removes this device’s access. It must enroll again to reconnect.',
    denyConfirm: 'Declining requires a new invitation to retry enrollment.',
    confirmRevoke: 'Confirm revoke',
    confirmDeny: 'Confirm decline',
    copiedLink: 'Invitation link copied.',
    copiedJson: 'Invitation JSON copied.',
    copiedCommand: 'Launch command copied.',
    copyFailed: 'Could not access the clipboard. Select and copy manually.',
    inviteExpired: 'Invitation expired. Create a new one.',
    inviteFailed: 'Could not create invitation. Try again.',
    codeMismatch: 'Both 6-digit verification codes must match.',
    statusUpdated: 'Device status updated to "{status}".',
    submitFailed: 'Could not submit decision. Refresh and check device status.',
    forbidden: 'You do not have permission to manage device enrollment.',
    unauthorized: 'Your session expired. Sign in again.',
    conflict: 'Enrollment status changed. Refresh to review.',
    unavailable: 'Public origin (SHILOH_PUBLIC_ORIGIN) is not configured or rate limited. Configure HTTPS and try again.',
  },
} as const
const c = computed(() => copy[locale.value])
const canPair = computed(() => authState.value?.identity?.capabilities.includes('personal.devices') ?? true)
const canUseSsh = computed(() => authState.value?.identity?.capabilities.includes('host.ssh') ?? true)
const canManageHost = computed(() => authState.value?.identity?.capabilities.includes('host.manage') ?? true)
const emit = defineEmits<{ changed: [] }>()
const resource = useOpsResource(async (signal) => {
  try {
    return await fetchEnrollment(signal)
  } catch (error) {
    throw new Error(failureMessage(error, c.value.loadFailed))
  }
}, 5000)
const snapshot = resource.data
const loading = resource.loading
const loadError = resource.error
const kind = ref<EnrollmentKind>('HostAgent')
const confirmingLinux = ref(false)
const invite = shallowRef<EnrollmentInvite | null>(null)
const drafts = reactive<Record<string, string>>(Object.create(null))
const busy = ref(false)
const feedback = ref<{ type: 'success' | 'error'; text: string }>()
const confirmation = ref<{ deviceId: string; decision: 'deny' | 'revoke' }>()
const now = ref(Date.now())
let request: AbortController | undefined
let timer: ReturnType<typeof setInterval>

const kindLabels = computed(() => ({
  HostAgent: isEn.value ? 'Host agent' : '宿主机代理',
  Desktop: isEn.value ? 'Desktop client' : '桌面客户端',
}))
const platformLabels = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }
const statuses = computed<Record<EnrollmentStatus, { label: string; type: 'warning' | 'success' | 'default' }>>(() => ({
  pending: { label: isEn.value ? 'Pending review' : '等待核对', type: 'warning' },
  approved: { label: isEn.value ? 'Approved' : '已授权', type: 'success' },
  revoked: { label: isEn.value ? 'Revoked' : '已撤销', type: 'default' },
  expired: { label: isEn.value ? 'Expired' : '已过期', type: 'default' },
  denied: { label: isEn.value ? 'Declined' : '已拒绝', type: 'default' },
}))
const timeFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'short', timeStyle: 'short' }))
const devices = computed(() => {
  const list = snapshot.value?.devices ?? []
  return list
    .filter((item) => item.deviceId !== snapshot.value?.self?.deviceId)
    .sort((a, b) => {
      return (
        Number(b.status === 'pending') - Number(a.status === 'pending') || (b.createdAt ?? 0) - (a.createdAt ?? 0)
      )
    })
})
const invitationSeconds = computed(() =>
  Math.max(0, Math.ceil(((invite.value?.bootstrap.expiresAt ?? 0) - now.value) / 1000))
)
const missingEndpoint = computed(
  () => snapshot.value?.managedBy === 'platform' && !snapshot.value?.endpoint
)
const insecureHttpActive = computed(
  () => snapshot.value?.allowInsecureHttp === true && Boolean(snapshot.value?.endpoint?.startsWith('http://'))
)
const desktopDownloadBase = computed(
  () => snapshot.value?.desktopDownloadBaseUrl || 'https://github.com/WoJiSama/shiloh-core/releases/latest/download'
)

function currentStatus(device: EnrollmentDevice): EnrollmentStatus {
  return device.status === 'pending' && (device.expiresAt ?? 0) <= now.value ? 'expired' : device.status
}

watch([devices, now], ([list]) => {
  for (const id of Object.keys(drafts)) {
    if (!list.some((device) => device.deviceId === id && currentStatus(device) === 'pending'))
      delete drafts[id]
  }
  const target = confirmation.value
  if (
    target &&
    !list.some(
      (device) =>
        device.deviceId === target.deviceId &&
        currentStatus(device) === (target.decision === 'deny' ? 'pending' : 'approved')
    )
  )
    confirmation.value = undefined
})
watch(kind, () => {
  confirmingLinux.value = false
})

onMounted(() => {
  timer = setInterval(() => {
    now.value = Date.now()
    if (invite.value && !invitationSeconds.value) invite.value = null
  }, 1000)
})

function clearSensitiveState() {
  request?.abort()
  request = undefined
  busy.value = false
  invite.value = null
  confirmingLinux.value = false
  confirmation.value = undefined
  feedback.value = undefined
  for (const id of Object.keys(drafts)) delete drafts[id]
}

onDeactivated(clearSensitiveState)
onUnmounted(() => {
  clearInterval(timer)
  clearSensitiveState()
})

function failureMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 403) return c.value.forbidden
    if (error.status === 401) return c.value.unauthorized
    if (error.status === 409) return c.value.conflict
    if (error.status === 503) return c.value.unavailable
  }
  return fallback
}

function beginRequest() {
  feedback.value = undefined
  busy.value = true
  request = new AbortController()
  return request.signal
}

function endRequest(signal: AbortSignal) {
  if (signal.aborted) return
  request = undefined
  busy.value = false
}

async function generate(preauthorizeLinux: boolean) {
  if (!canPair.value || !snapshot.value || loadError.value || busy.value) return
  if (preauthorizeLinux && (!confirmingLinux.value || kind.value !== 'HostAgent')) return
  confirmingLinux.value = false
  invite.value = null
  const signal = beginRequest()
  try {
    const result = await inviteEnrollment(kind.value, preauthorizeLinux, signal)
    if (signal.aborted) return
    now.value = Date.now()
    if (result.bootstrap.expiresAt > now.value) invite.value = result
    else feedback.value = { type: 'error', text: c.value.inviteExpired }
  } catch (error) {
    if (!signal.aborted)
      feedback.value = {
        type: 'error',
        text: failureMessage(error, c.value.inviteFailed)
      }
  } finally {
    endRequest(signal)
  }
}

async function copyInvite(field: 'deepLink' | 'command' | 'json') {
  const value = invite.value
  if (!value || value.bootstrap.expiresAt <= Date.now()) return
  const payload = field === 'json' ? JSON.stringify(value.bootstrap, null, 2) : value[field]
  if (!payload) return
  const ok = await copyText(payload)
  if (invite.value !== value) return
  feedback.value = ok
    ? {
        type: 'success',
        text: field === 'deepLink' ? c.value.copiedLink : field === 'json' ? c.value.copiedJson : c.value.copiedCommand
      }
    : { type: 'error', text: c.value.copyFailed }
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

async function decide(device: EnrollmentDevice, action: EnrollmentDecision['decision']) {
  if (!canPair.value || device.configurationManaged || busy.value || loadError.value || device.deviceId === snapshot.value?.self?.deviceId) return
  now.value = Date.now()
  if (currentStatus(device) !== (action === 'revoke' ? 'approved' : 'pending')) return
  let decision: EnrollmentDecision
  if (action === 'approve') {
    const verificationCode = drafts[device.deviceId] ?? ''
    if (!/^\d{6}$/.test(verificationCode) || verificationCode !== device.verificationCode) {
      feedback.value = { type: 'error', text: c.value.codeMismatch }
      return
    }
    decision = { decision: action, verificationCode }
  } else {
    if (confirmation.value?.deviceId !== device.deviceId || confirmation.value.decision !== action)
      return
    decision = { decision: action }
  }
  confirmation.value = undefined
  const signal = beginRequest()
  try {
    const result = await decideEnrollment(device.deviceId, decision, signal)
    if (signal.aborted) return
    delete drafts[device.deviceId]
    resource.reset()
    emit('changed')
    feedback.value = {
      type: 'success',
      text: c.value.statusUpdated.replace('{status}', statuses.value[result.status].label)
    }
  } catch (error) {
    if (!signal.aborted) {
      feedback.value = {
        type: 'error',
        text: failureMessage(error, c.value.submitFailed)
      }
      void resource.refresh()
    }
  } finally {
    endRequest(signal)
  }
}
</script>

<template>
  <section class="enrollment" aria-labelledby="hub-enrollment-title">
    <header class="enrollment-heading">
      <div class="heading-copy">
        <span class="icon-tile" aria-hidden="true"><ShieldCheck :size="21" /></span>
        <div>
          <h2 id="hub-enrollment-title">{{ c.title }}</h2>
          <p class="muted">{{ c.subtitle }}</p>
        </div>
      </div>
      <NButton secondary size="small" :loading="loading" @click="resource.refresh">
        <template #icon><RefreshCw :size="14" /></template>
        {{ c.refresh }}
      </NButton>
    </header>

    <NAlert v-if="loadError" type="warning">{{ loadError }}</NAlert>
    <NSpin v-else-if="!snapshot && loading" size="small" :aria-label="c.loading" />
    <div v-if="snapshot" class="enrollment-overview">
      <section v-if="snapshot.self" class="enrollment-card">
        <div class="card-title">
          <Server :size="17" aria-hidden="true" />
          <h3>{{ c.currentHub }}</h3>
          <NTag round size="small" type="info">{{ c.localNode }}</NTag>
        </div>
        <strong>{{ snapshot.self.name }}</strong>
        <code class="muted">{{ snapshot.self.deviceId }}</code>
        <p class="muted">
          {{ snapshot.self.environment === 'container' ? c.containerProcess : c.localProcess }}{{ c.hubNote }}
        </p>
        <p v-if="snapshot.endpoint" class="muted">
          {{ c.endpointLabel }} <code>{{ snapshot.endpoint }}</code>
        </p>
        <p v-else-if="missingEndpoint" class="muted">
          {{ c.endpointMissing }} <code>SHILOH_PUBLIC_ORIGIN</code>）
        </p>
      </section>

      <section v-if="canPair" class="enrollment-card">
        <div class="card-title">
          <Laptop :size="17" aria-hidden="true" />
          <h3>{{ c.addDevice }}</h3>
        </div>
        <p class="muted">{{ c.inviteHint }}</p>
        <label class="enrollment-field">
          {{ c.deviceType }}
          <select v-model="kind" :disabled="busy">
            <option value="HostAgent">{{ c.hostAgentOpt }}</option>
            <option value="Desktop">{{ c.desktopOpt }}</option>
          </select>
        </label>
        <div v-if="kind === 'Desktop'" class="desktop-downloads">
          <p class="muted">{{ c.downloadPrompt }}</p>
          <div class="enrollment-actions">
            <a :href="`${desktopDownloadBase}/shiloh-desktop-macos-aarch64.dmg`" target="_blank" rel="noopener noreferrer">macOS (Apple Silicon .dmg)</a>
            <a :href="`${desktopDownloadBase}/shiloh-desktop-macos-x86_64.dmg`" target="_blank" rel="noopener noreferrer">macOS (Intel .dmg)</a>
            <a :href="`${desktopDownloadBase}/shiloh-desktop-windows-x86_64.exe`" target="_blank" rel="noopener noreferrer">Windows (.exe)</a>
            <a :href="`${desktopDownloadBase}/shiloh-desktop-linux-x86_64.deb`" target="_blank" rel="noopener noreferrer">Linux (.deb)</a>
          </div>
        </div>
        <div class="enrollment-actions">
          <NButton
            type="primary"
            :disabled="busy || !!loadError || missingEndpoint"
            @click="generate(false)"
          >
            {{ c.generateInvite }}
          </NButton>
          <NButton
            v-if="kind === 'HostAgent' && !confirmingLinux"
            secondary
            :disabled="busy || !!loadError || missingEndpoint"
            @click="confirmingLinux = true"
          >
            {{ c.linuxPreauth }}
          </NButton>
        </div>
        <NAlert v-if="missingEndpoint && canManageHost" type="warning" :title="c.missingEndpointTitle">
          <p>
            <strong>{{ c.reasonLabel }}</strong>{{ c.missingEndpointReason }}
          </p>
          <p>
            <strong>{{ c.recommendedLabel }}</strong>{{ c.recommendedDesc }}
            <RouterLink to="/settings#transport-security">{{ c.transportLink }}</RouterLink>
            {{ c.recommendedSuffix }}
          </p>
          <p>
            <strong>{{ c.noHttpsLabel }}</strong>{{ c.noHttpsDesc }}
            <RouterLink to="/settings#transport-security">{{ c.transportLink }}</RouterLink>
            {{ c.noHttpsSuffix }}
          </p>
        </NAlert>
        <NAlert v-else-if="missingEndpoint" type="warning">{{ t('devices.enrollmentEndpointUnavailable') }}</NAlert>
        <NAlert v-else-if="insecureHttpActive" type="warning" :title="c.insecureTitle">
          {{ c.insecurePrefix }}<code>{{ snapshot.endpoint }}</code>{{ c.insecureMid }}
          <code>--allow-insecure-http</code>{{ c.insecureSuffix }}
          <template v-if="canManageHost"><RouterLink to="/settings#transport-security">{{ c.settingsLink }}</RouterLink> {{ c.insecureClose }}</template>
        </NAlert>
        <div v-if="confirmingLinux" class="confirmation">
          <NAlert type="warning" :title="c.confirmSkipTitle">
            {{ c.confirmSkipDesc }}
          </NAlert>
          <div class="enrollment-actions">
            <NButton type="warning" :disabled="busy || !!loadError" @click="generate(true)">
              {{ c.confirmLinuxBtn }}
            </NButton>
            <NButton secondary @click="confirmingLinux = false">{{ c.cancel }}</NButton>
          </div>
        </div>
      </section>
    </div>

    <div v-if="invite && invitationSeconds" class="enrollment-card invite-result">
      <div class="enrollment-heading">
        <h3>{{ c.oneTimeInvite }}</h3>
        <NTag round size="small" type="warning">{{ invitationSeconds }}{{ c.expiresIn }}</NTag>
      </div>
      <label class="enrollment-field">
        {{ c.inviteLink }}
        <input :value="invite.deepLink" readonly autocomplete="off" spellcheck="false" />
      </label>
      <div class="enrollment-actions">
        <NButton secondary @click="copyInvite('deepLink')">
          <template #icon><Clipboard :size="15" /></template>
          {{ c.copyLink }}
        </NButton>
        <NButton secondary @click="copyInvite('json')">
          <template #icon><Clipboard :size="15" /></template>
          {{ c.copyJson }}
        </NButton>
        <NButton secondary @click="downloadBootstrap">
          <template #icon><Download :size="15" /></template>
          {{ c.downloadJson }}
        </NButton>
        <NButton text @click="invite = null">{{ c.hideInvite }}</NButton>
      </div>
      <template v-if="invite.command">
        <p class="muted">{{ c.linuxHint }}</p>
        <pre tabindex="0" :aria-label="c.linuxAria">{{ invite.command }}</pre>
        <div class="enrollment-actions">
          <NButton secondary @click="copyInvite('command')">{{ c.copyCommand }}</NButton>
        </div>
      </template>
    </div>

    <NAlert v-if="feedback" :type="feedback.type" role="status">{{ feedback.text }}</NAlert>

    <section v-if="snapshot" class="registrations" aria-labelledby="hub-enrollment-list">
      <h3 id="hub-enrollment-list">{{ c.recordsTitle }}</h3>
      <p v-if="!devices.length" class="muted">{{ c.noRecords }}</p>
      <article
        v-for="device in devices"
        :key="device.deviceId"
        class="enrollment-card device-record"
      >
        <header class="enrollment-heading">
          <div class="device-name">
            <strong>{{ device.name }}</strong>
            <span class="muted"
              >{{ platformLabels[device.platform] }} · {{ kindLabels[device.kind] }}</span
            >
          </div>
          <div class="enrollment-actions">
            <NTag round size="small">{{ t(device.configurationManaged ? 'devices.staticOwnership' : 'devices.personalOwnership') }}</NTag>
            <NTag round size="small" :type="statuses[currentStatus(device)].type">
              {{ statuses[currentStatus(device)].label }}
            </NTag>
            <NTag
              v-if="currentStatus(device) === 'approved'"
              round
              size="small"
              :type="device.online ? 'success' : 'default'"
            >
              {{ device.online ? c.online : c.offline }}
            </NTag>
          </div>
        </header>
        <p class="muted device-meta">
          <code>{{ device.deviceId }}</code>
          <time v-if="device.createdAt !== undefined" :datetime="new Date(device.createdAt).toISOString()">
            {{ timeFormat.format(device.createdAt) }}
          </time>
        </p>
        <form
          v-if="canPair && !device.configurationManaged && currentStatus(device) === 'pending'"
          class="verification"
          @submit.prevent="decide(device, 'approve')"
        >
          <p>{{ c.verifyHint }}</p>
          <div v-if="device.verificationCode" class="verification-code">
            <small class="muted">{{ c.hubShows }}</small>
            <code>{{ device.verificationCode }}</code>
          </div>
          <div class="enrollment-actions">
            <label class="enrollment-field">
              {{ c.deviceCode }}
              <input
                v-model="drafts[device.deviceId]"
                type="text"
                inputmode="numeric"
                pattern="[0-9]{6}"
                maxlength="6"
                placeholder="000000"
                autocomplete="off"
                spellcheck="false"
                :disabled="busy || !device.verificationCode"
              />
            </label>
            <NButton
              type="primary"
              attr-type="submit"
              :disabled="busy || !!loadError || !/^\d{6}$/.test(drafts[device.deviceId] ?? '')"
            >
              {{ c.approve }}
            </NButton>
            <NButton
              secondary
              :disabled="busy || !!loadError"
              @click="confirmation = { deviceId: device.deviceId, decision: 'deny' }"
            >
              {{ c.deny }}
            </NButton>
          </div>
        </form>
        <div v-else-if="canPair && !device.configurationManaged && currentStatus(device) === 'approved'" class="enrollment-actions">
          <NButton
            secondary
            type="error"
            :disabled="busy || !!loadError"
            @click="confirmation = { deviceId: device.deviceId, decision: 'revoke' }"
          >
            {{ c.revoke }}
          </NButton>
        </div>
        <div v-if="confirmation?.deviceId === device.deviceId" class="confirmation">
          <p>
            {{ confirmation.decision === 'revoke' ? c.revokeConfirm : c.denyConfirm }}
          </p>
          <div class="enrollment-actions">
            <NButton
              type="error"
              :disabled="busy || !!loadError"
              @click="decide(device, confirmation.decision)"
            >
              {{ confirmation.decision === 'revoke' ? c.confirmRevoke : c.confirmDeny }}
            </NButton>
            <NButton secondary @click="confirmation = undefined">{{ c.cancel }}</NButton>
          </div>
        </div>
      </article>
    </section>
    <DeviceNodesPanel v-if="canUseSsh" @changed="emit('changed')" />
  </section>
</template>

<style scoped>
.enrollment,
.enrollment-card,
.registrations,
.confirmation,
.verification {
  display: grid;
  gap: var(--sp-3);
  min-width: 0;
}
.enrollment {
  gap: var(--sp-4);
  padding: var(--sp-5);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-panel);
  overflow-wrap: anywhere;
}
.enrollment h2,
.enrollment h3,
.enrollment p {
  margin: 0;
}
.enrollment-heading,
.heading-copy,
.card-title,
.enrollment-actions,
.device-name,
.device-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.enrollment-heading {
  justify-content: space-between;
}
.heading-copy {
  gap: var(--sp-3);
}
.icon-tile {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border: 1px solid var(--c-border-accent);
  border-radius: var(--radius-md);
  background: var(--c-selected);
}
.enrollment-overview {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
  gap: var(--sp-3);
}
.enrollment-card {
  align-content: start;
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-soft);
}
.card-title,
.device-name {
  min-height: 26px;
}
.invite-result {
  border-color: var(--c-border-accent);
  background: var(--c-selected);
}
.enrollment-actions {
  align-items: end;
}
.enrollment-field {
  min-width: 0;
  display: grid;
  gap: var(--sp-1);
  font-size: 13px;
}
.enrollment-field :is(select, input),
pre {
  width: 100%;
  padding: var(--sp-2) var(--sp-3);
  border-radius: var(--radius-sm);
  border: 1px solid var(--c-border);
  background: var(--c-panel);
  color: inherit;
}
.enrollment-field :is(select, input) {
  min-height: 34px;
  font: inherit;
}
.verification .enrollment-field {
  max-width: 100%;
  width: 176px;
}
.verification-code {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}
.verification-code code {
  font-size: 20px;
  letter-spacing: 0.16em;
}
.device-meta {
  font-size: 12px;
}
.confirmation,
.verification {
  border-top: 1px solid var(--c-border);
  padding-top: var(--sp-3);
}
pre {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
@media (max-width: 840px) {
  .enrollment-overview {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 480px) {
  .enrollment,
  .enrollment-card {
    padding: var(--sp-3);
  }
}
</style>
