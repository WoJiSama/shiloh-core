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

const { t } = useUiPreferences()
const canPair = computed(() => authState.value?.identity?.capabilities.includes('personal.devices') ?? true)
const canUseSsh = computed(() => authState.value?.identity?.capabilities.includes('host.ssh') ?? true)
const canManageHost = computed(() => authState.value?.identity?.capabilities.includes('host.manage') ?? true)
const emit = defineEmits<{ changed: [] }>()
const resource = useOpsResource(async (signal) => {
  try {
    return await fetchEnrollment(signal)
  } catch (error) {
    throw new Error(failureMessage(error, '无法加载设备登记。请刷新后重试。'))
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

const kindLabels = { HostAgent: '宿主机代理', Desktop: '桌面客户端' }
const platformLabels = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }
const statuses: Record<
  EnrollmentStatus,
  { label: string; type: 'warning' | 'success' | 'default' }
> = {
  pending: { label: '等待核对', type: 'warning' },
  approved: { label: '已授权', type: 'success' },
  revoked: { label: '已撤销', type: 'default' },
  expired: { label: '已过期', type: 'default' },
  denied: { label: '已拒绝', type: 'default' }
}
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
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
    if (error.status === 403) return '当前账号无权管理设备登记。'
    if (error.status === 401) return '登录状态已失效，请重新登录。'
    if (error.status === 409) return '登记状态已变化，请刷新后核对。'
    if (error.status === 503)
      return '当前中枢尚未配置安全接入地址（SHILOH_PUBLIC_ORIGIN）或邀请签发过于频繁，请先配置 HTTPS 地址后重试。'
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
    else feedback.value = { type: 'error', text: '邀请已过期，请重新生成。' }
  } catch (error) {
    if (!signal.aborted)
      feedback.value = {
        type: 'error',
        text: failureMessage(error, '生成邀请失败，请重试。')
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
  try {
    await navigator.clipboard.writeText(payload)
    if (invite.value === value)
      feedback.value = {
        type: 'success',
        text: field === 'deepLink' ? '已复制邀请链接。' : field === 'json' ? '已复制邀请 JSON。' : '已复制启动命令。'
      }
  } catch {
    if (invite.value === value)
      feedback.value = { type: 'error', text: '无法访问剪贴板，请手动选择并复制。' }
  }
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
      feedback.value = { type: 'error', text: '两端的六位验证码必须完全一致。' }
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
      text: `设备状态已更新为「${statuses[result.status].label}」。`
    }
  } catch (error) {
    if (!signal.aborted) {
      feedback.value = {
        type: 'error',
        text: failureMessage(error, '提交失败，请刷新并检查设备状态。')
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
          <h2 id="hub-enrollment-title">Hub 设备登记</h2>
          <p class="muted">发放一次性邀请，核对新设备并管理接入权限。</p>
        </div>
      </div>
      <NButton secondary size="small" :loading="loading" @click="resource.refresh">
        <template #icon><RefreshCw :size="14" /></template>
        刷新登记
      </NButton>
    </header>

    <NAlert v-if="loadError" type="warning">{{ loadError }}</NAlert>
    <NSpin v-else-if="!snapshot && loading" size="small" aria-label="正在加载设备登记" />
    <div v-if="snapshot" class="enrollment-overview">
      <section v-if="snapshot.self" class="enrollment-card">
        <div class="card-title">
          <Server :size="17" aria-hidden="true" />
          <h3>当前 Hub</h3>
          <NTag round size="small" type="info">本机节点</NTag>
        </div>
        <strong>{{ snapshot.self.name }}</strong>
        <code class="muted">{{ snapshot.self.deviceId }}</code>
        <p class="muted">
          {{ snapshot.self.environment === 'container' ? '容器内的 Hub 进程' : '本机 Hub 进程' }}（云端中枢）。
          中枢只负责统一编排与转发，不直接接管你的电脑或其它服务器；如需纳管设备，请在右侧生成一次性邀请，在目标设备上安装桌面客户端或宿主机代理完成登记。
        </p>
        <p v-if="snapshot.endpoint" class="muted">
          接入地址 <code>{{ snapshot.endpoint }}</code>
        </p>
        <p v-else-if="missingEndpoint" class="muted">
          接入地址：尚未配置（需设置 HTTPS 地址 <code>SHILOH_PUBLIC_ORIGIN</code>）
        </p>
      </section>

      <section v-if="canPair" class="enrollment-card">
        <div class="card-title">
          <Laptop :size="17" aria-hidden="true" />
          <h3>添加设备</h3>
        </div>
        <p class="muted">邀请有效期为 3 分钟，仅可使用一次。请只发给你要登记的设备。</p>
        <label class="enrollment-field">
          设备类型
          <select v-model="kind" :disabled="busy">
            <option value="HostAgent">宿主机代理（HostAgent）</option>
            <option value="Desktop">桌面客户端（Desktop）</option>
          </select>
        </label>
        <div v-if="kind === 'Desktop'" class="desktop-downloads">
          <p class="muted">还没有安装 Shiloh Desktop？直接下载安装包：</p>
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
            生成一次性邀请
          </NButton>
          <NButton
            v-if="kind === 'HostAgent' && !confirmingLinux"
            secondary
            :disabled="busy || !!loadError || missingEndpoint"
            @click="confirmingLinux = true"
          >
            Linux 无人值守预授权
          </NButton>
        </div>
        <NAlert v-if="missingEndpoint && canManageHost" type="warning" title="需先配置接入地址，才能生成设备邀请">
          <p>
            <strong>原因：</strong>设备邀请内含一次性接入凭据，当前中枢尚未配置对外接入地址。
          </p>
          <p>
            <strong>推荐做法（免费 HTTPS）：</strong>使用免费的 Let's Encrypt IP 证书（无需买域名）或自有域名配合 Caddy 自动签发 HTTPS，然后在
            <a href="#/settings">系统设置 → 传输安全</a>
            填入 <code>https://...</code> 接入地址。
          </p>
          <p>
            <strong>如果暂时没有 HTTPS：</strong>也可前往
            <a href="#/settings">系统设置 → 传输安全</a>
            手动开启「允许明文 HTTP 模式」并填入当前 <code>http://</code> 地址即可全链路启用。
          </p>
        </NAlert>
        <NAlert v-else-if="missingEndpoint" type="warning">{{ t('devices.enrollmentEndpointUnavailable') }}</NAlert>
        <NAlert v-else-if="insecureHttpActive" type="warning" title="当前为非加密 HTTP 模式">
          已启用明文 HTTP 邀请（<code>{{ snapshot.endpoint }}</code>）。桌面客户端登记时请勾选「允许非加密 HTTP 连接」，Linux 代理已自动附带
          <code>--allow-insecure-http</code>；建议配置免费 HTTPS 证书后在
          <template v-if="canManageHost"><a href="#/settings">系统设置</a> 关闭。</template>
        </NAlert>
        <div v-if="confirmingLinux" class="confirmation">
          <NAlert type="warning" title="确认跳过人工核对">
            持有此邀请的 Linux 宿主机代理可直接登记，仅获得只读的
            <code>device.status</code> 权限。请只在你控制的 Linux 主机上使用。
          </NAlert>
          <div class="enrollment-actions">
            <NButton type="warning" :disabled="busy || !!loadError" @click="generate(true)">
              确认生成 Linux 预授权
            </NButton>
            <NButton secondary @click="confirmingLinux = false">取消</NButton>
          </div>
        </div>
      </section>
    </div>

    <div v-if="invite && invitationSeconds" class="enrollment-card invite-result">
      <div class="enrollment-heading">
        <h3>一次性邀请</h3>
        <NTag round size="small" type="warning">{{ invitationSeconds }} 秒后过期</NTag>
      </div>
      <label class="enrollment-field">
        邀请链接
        <input :value="invite.deepLink" readonly autocomplete="off" spellcheck="false" />
      </label>
      <div class="enrollment-actions">
        <NButton secondary @click="copyInvite('deepLink')">
          <template #icon><Clipboard :size="15" /></template>
          复制邀请链接
        </NButton>
        <NButton secondary @click="copyInvite('json')">
          <template #icon><Clipboard :size="15" /></template>
          复制邀请 JSON
        </NButton>
        <NButton secondary @click="downloadBootstrap">
          <template #icon><Download :size="15" /></template>
          下载引导 JSON
        </NButton>
        <NButton text @click="invite = null">隐藏邀请</NButton>
      </div>
      <template v-if="invite.command">
        <p class="muted">在目标 Linux 主机上运行。命令含一次性凭据。</p>
        <pre tabindex="0" aria-label="Linux 启动命令">{{ invite.command }}</pre>
        <div class="enrollment-actions">
          <NButton secondary @click="copyInvite('command')">复制启动命令</NButton>
        </div>
      </template>
    </div>

    <NAlert v-if="feedback" :type="feedback.type" role="status">{{ feedback.text }}</NAlert>

    <section v-if="snapshot" class="registrations" aria-labelledby="hub-enrollment-list">
      <h3 id="hub-enrollment-list">登记记录</h3>
      <p v-if="!devices.length" class="muted">暂无登记记录。生成邀请后，在目标设备上发起登记。</p>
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
              {{ device.online ? '在线' : '离线' }}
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
          <p>核对目标设备显示的六位验证码。两端一致后，输入该设备上的验证码。</p>
          <div v-if="device.verificationCode" class="verification-code">
            <small class="muted">Hub 显示</small>
            <code>{{ device.verificationCode }}</code>
          </div>
          <div class="enrollment-actions">
            <label class="enrollment-field">
              设备上的六位验证码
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
              同意登记
            </NButton>
            <NButton
              secondary
              :disabled="busy || !!loadError"
              @click="confirmation = { deviceId: device.deviceId, decision: 'deny' }"
            >
              拒绝登记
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
            撤销权限
          </NButton>
        </div>
        <div v-if="confirmation?.deviceId === device.deviceId" class="confirmation">
          <p>
            {{
              confirmation.decision === 'revoke'
                ? '撤销后，此设备将失去接入权限。重新接入需要再次登记。'
                : '拒绝后，此设备需要新邀请才能重新发起登记。'
            }}
          </p>
          <div class="enrollment-actions">
            <NButton
              type="error"
              :disabled="busy || !!loadError"
              @click="decide(device, confirmation.decision)"
            >
              {{ confirmation.decision === 'revoke' ? '确认撤销' : '确认拒绝' }}
            </NButton>
            <NButton secondary @click="confirmation = undefined">取消</NButton>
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
