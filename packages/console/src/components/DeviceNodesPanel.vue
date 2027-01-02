<script setup lang="ts">
import { NAlert, NButton } from 'naive-ui'
import { computed, onDeactivated, onMounted, onUnmounted, reactive, ref } from 'vue'
import { usePluginLabels } from '../lib/pluginLabels'
import { useShilohText } from '../lib/shilohI18n'
import { ApiError } from '../lib/api'
import { allowsInsecureHttp } from '../lib/workspace'
import { useOpsResource } from '../lib/operations'
import {
  actOnDeviceNode,
  availableOperations,
  canEraseSsh,
  deviceTransports,
  fetchDeviceNodes,
  isFileOperation,
  operationLabel,
  verifyPinnedHost,
  type DeviceNode,
  type DeviceNodeAction,
  type Operation,
  type PinnedHost
} from '../lib/deviceNodes'

const { capabilityName, riskLabel } = usePluginLabels()
const { s, isEn, fmt, formatDateTimeMedium, formatPlatform } = useShilohText()
const labels = computed(() => isEn.value ? {
  title: 'Device nodes', refresh: 'Refresh nodes', add: 'Add SSH device', loadFailed: 'Unable to load device nodes.',
  secureOnly: 'Open the console over HTTPS or a secure local connection to manage device nodes.',
  insecureReason: 'The current public HTTP connection leaves credentials unencrypted. Node access is restricted by default.',
  secureOptions: 'Configure HTTPS, review the HTTP setting under Transport security, or connect through a local SSH tunnel.',
  insecureTitle: 'Device management over unencrypted HTTP',
  insecureWarning: 'This connection sends SSH private keys and device credentials without encryption. Configure HTTPS and disable public HTTP in Settings.',
  transportSettings: 'Transport security', settings: 'Settings', sshUnavailable: 'SSH access is disabled on this host.',
  name: 'Device name', jumpHelp: 'Use a jump host with the same private key', target: 'Target host', jump: 'Jump host',
  host: 'Host address', port: 'Port', user: 'SSH user', hostKey: 'Host public key (ssh-ed25519)',
  fingerprint: 'SHA256 fingerprint (without padding)', keyFile: 'Choose a local Ed25519 private key file',
  replaceFile: 'Private key selected · Choose another', pinsConfirmed: 'I verified the host public key and SHA256 fingerprint through an independent trusted source.',
  confirmAdd: 'Confirm and add', noDevices: 'No devices', online: 'Online', offline: 'Offline', onDemand: 'Connects on demand',
  capabilities: 'Capabilities', check: 'Check SSH status', switchAccess: 'Review access switch', eraseAccess: 'Remove SSH access',
  reviewResult: 'Check the outcome of {operation}. This reads the execution status.', reconcile: 'Check execution status',
  emergency: 'Emergency revocation', emergencyHelp: 'Revocation cancels the invitation, removes the linked headless agent, and erases the SSH key. The task outcome will remain unknown.',
  confirmRevocation: 'Revoke access and erase key', pending: 'Awaiting approval', expires: 'Expires {time}', path: 'File path',
  contentHash: 'Content SHA256', installerHash: 'Installer SHA256', incomplete: 'Approval details are incomplete. Deny this request.',
  approve: 'Approve and run', deny: 'Deny request', diagnosticHelp: 'Run the host’s configured diagnostics.',
  writeApprovalHelp: 'If the Hub restarts or reloads its device services, submit the file write again for approval.',
  writeApprovalExpired: 'The pending file write expired when the Hub restarted or reloaded its device services. Enter the text again and submit a new approval request.',
  upgradeHelp: 'After approval, the host installs a fixed version of the headless agent as a Linux systemd user service. Once it is online, you can erase the SSH key and switch access.',
  content: 'Text to write', request: 'Request approval',
  switchHelp: 'The headless agent is online. Confirm to erase this SSH key and switch access permanently.',
  eraseHelp: 'The host will erase this SSH key and remove access. Add the device again to restore access.',
  confirmSwitch: 'Erase SSH key and switch', confirmErase: 'Erase SSH private key',
  expiredSession: 'Sign in again to continue.', forbidden: 'Your account needs permission for this action.',
  conflict: 'The device state changed. Refresh and check it again.', outcome: 'Node operation status · {status}',
  unconfirmed: 'The operation outcome could not be confirmed. Check device status.',
  invalidPin: 'Check the device name, host public key, and independently obtained SHA256 fingerprint.',
  oversizedKey: 'Choose an Ed25519 private key file of 32 KiB or less.',
  invalidKey: 'Choose an OpenSSH Ed25519 private key.', keyReadFailed: 'Unable to read the file or verify the host fingerprint.',
} : {
  title: '设备节点', refresh: '刷新节点', add: '添加 SSH 设备', loadFailed: '无法加载设备节点。',
  secureOnly: '请通过 HTTPS 或本机安全连接管理设备节点。',
  insecureReason: '当前通过明文公网 HTTP 访问控制台，为保护 SSH 私钥与节点凭证，默认拦截节点读写。',
  secureOptions: '可配置 HTTPS 证书、在传输安全设置中核对 HTTP 模式，或使用本机 SSH 隧道。',
  insecureTitle: '当前通过非加密 HTTP 模式管理节点',
  insecureWarning: '明文 HTTP 下上传的 SSH 私钥与凭证未加密传输。建议配置 HTTPS 后在系统设置关闭 HTTP 模式。',
  transportSettings: '系统设置 → 传输安全', settings: '系统设置', sshUnavailable: 'Hub 尚未启用 SSH 接入。',
  name: '设备名称', jumpHelp: '使用跳板机（共用上传的私钥）', target: '目标主机', jump: '跳板机',
  host: '主机地址', port: '端口', user: 'SSH 用户', hostKey: '主机公钥（ssh-ed25519）',
  fingerprint: 'SHA256 指纹（无填充）', keyFile: '选择本地 Ed25519 私钥文件',
  replaceFile: '已选择私钥文件 · 重新选择', pinsConfirmed: '我已通过独立可信渠道核对所填主机公钥与 SHA256 指纹。',
  confirmAdd: '确认添加', noDevices: '暂无设备', online: '在线', offline: '离线', onDemand: '按需连接，断网不保活',
  capabilities: '能力', check: '检查 SSH 状态', switchAccess: '进入切换确认', eraseAccess: '移除 SSH 接入',
  reviewResult: '{operation}的执行结果待核对。对账仅读取执行状态。', reconcile: '只读对账',
  emergency: '紧急撤权', emergencyHelp: '这会撤销升级邀请和已绑定的无头节点，擦除 SSH 私钥。任务仍待核实，不能再用此密钥对账。',
  confirmRevocation: '确认撤权并删钥', pending: '待审批', expires: '{time} 到期', path: '文件路径',
  contentHash: '写入内容 SHA256', installerHash: '固定安装包 SHA256', incomplete: '审批详情不完整，请拒绝此申请。',
  approve: '批准并执行', deny: '拒绝申请', diagnosticHelp: '运行 Hub 预设的诊断指令。',
  writeApprovalHelp: 'Hub 重启或重新加载设备服务后，待审批的文件写入会失效，请重新提交审批。',
  writeApprovalExpired: 'Hub 重启或重新加载设备服务后，待审批的文件写入已失效。请重新输入写入内容并提交审批。',
  upgradeHelp: '审批后，Hub 会在 Linux 目标上安装固定版本的无头代理，作为 systemd 用户服务运行。代理上线后，可确认擦除 SSH 私钥并切换接入方式。',
  content: '写入的文本', request: '提交审批申请',
  switchHelp: '无头代理已上线。确认后，Hub 将安全擦除此节点的 SSH 私钥并切换到无头代理。此操作不可撤销。',
  eraseHelp: 'Hub 将安全擦除此节点的 SSH 私钥并移除 SSH 接入。重新接入时需要重新添加设备。',
  confirmSwitch: '确认擦除私钥并切换', confirmErase: '确认擦除 SSH 私钥',
  expiredSession: '登录状态已失效，请重新登录。', forbidden: '当前账号无权执行此操作。',
  conflict: '设备状态已变化，请刷新后核对。', outcome: '节点操作状态：{status}',
  unconfirmed: '操作结果未能确认，请核对设备状态。', invalidPin: '请核对设备名称、主机公钥和独立取得的 SHA256 指纹。',
  oversizedKey: '请选择大小不超过 32 KiB 的 Ed25519 私钥文件。',
  invalidKey: '请选择 OpenSSH 格式的 Ed25519 私钥。', keyReadFailed: '无法读取文件或核对主机指纹。',
})
const transportNames = { 'desktop-tauri': 'Desktop client', 'headless-daemon': 'Headless agent', ssh: 'SSH access' }
const operationNames: Record<string, string> = {
  exec: 'Run diagnostics', repo_diff: 'Review repository changes', sftp_file_read: 'Read text file',
  sftp_file_write: 'Write text file', upgrade: 'Upgrade to headless agent', status: 'Check SSH status',
}
const statusNames: Record<string, readonly [string, string]> = {
  online: ['在线', 'Online'], offline: ['离线', 'Offline'], running: ['运行中', 'In progress'],
  unknown: ['待核实', 'Awaiting verification'], on_demand: ['按需连接', 'On demand'],
  registered: ['已登记', 'Registered'], pending: ['待审批', 'Awaiting approval'],
  succeeded: ['已完成', 'Completed'], failed: ['失败', 'Failed'], denied: ['已拒绝', 'Denied'],
  retired: ['已移除', 'Removed'], 'headless-daemon': ['已切换至无头代理', 'Switched to headless agent'],
}

function displayOperation(id: string) {
  if (Object.hasOwn(operationNames, id)) return isEn.value ? operationNames[id]! : id === 'status' ? labels.value.check : operationLabel(id)
  return capabilityName(id)
}

function displayStatus(status: string) {
  if (Object.hasOwn(statusNames, status)) return statusNames[status]![isEn.value ? 1 : 0]
  return statusNames.unknown![isEn.value ? 1 : 0]
}

const emit = defineEmits<{ changed: [] }>()
const browserSecure = globalThis.isSecureContext !== false
const insecureAllowed = computed(() => allowsInsecureHttp())
const secure = computed(() => browserSecure || insecureAllowed.value)
const { data, error, loading, refresh, reset } = useOpsResource(async (signal) => {
  try {
    return await fetchDeviceNodes(signal)
  } catch (cause) {
    throw new Error(failure(cause, labels.value.loadFailed))
  }
}, 5000)

const tiers = computed(() =>
  deviceTransports.map((tier) => ({
    ...tier,
    label: isEn.value ? transportNames[tier.id] : tier.label,
    nodes: data.value?.nodes.filter((node) => node.transport === tier.id) ?? []
  }))
)
const hostFields = [
  { id: 'host', type: 'text' }, { id: 'port', type: 'number' }, { id: 'user', type: 'text' },
  { id: 'hostKey', type: 'text' }, { id: 'fingerprint', type: 'text' }
] as const
const blankHost = () => ({ host: '', port: '22', user: '', hostKey: '', fingerprint: '' })
const target = reactive(blankHost())
const jump = reactive(blankHost())
const endpoints = computed(() =>
  useJump.value
    ? [
        { id: 'target', fields: target },
        { id: 'jump', fields: jump }
      ]
    : [{ id: 'target', fields: target }]
)
const useJump = ref(false)
const name = ref('')
const pinsConfirmed = ref(false)
const adding = ref(false)
const keyInput = ref<HTMLInputElement>()
const keySelected = ref(false)
const busy = ref(false)
const off = computed(() => busy.value || !!error.value)
const now = ref(Date.now())
const feedback = ref<{ deviceId?: string; text: string; output?: string; failed?: boolean }>()
const draft = ref<{ deviceId: string; operation: Operation; path: string; content: string }>()
const erase = ref<string>()
let controller: AbortController | undefined
let timer: ReturnType<typeof setInterval>
const upgradeLabels = computed(() => isEn.value ? {
  idle: 'Upgrade available', pending: 'Waiting for headless agent to connect',
  online: 'Headless agent online · Ready to switch', expired: 'Upgrade expired', revoked: 'Upgrade revoked',
} : {
  idle: '尚未升级',
  pending: '等待无头代理上线',
  online: '无头代理已上线，等待切换',
  expired: '升级已过期',
  revoked: '升级已撤销'
})

onMounted(() => {
  timer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
})
onDeactivated(clear)
onUnmounted(() => {
  clearInterval(timer)
  clear()
})

function clear() {
  controller?.abort()
  controller = undefined
  busy.value = false
  feedback.value = undefined
  erase.value = undefined
  draft.value = undefined
  clearAdd()
}

function clearAdd() {
  if (keyInput.value) keyInput.value.value = ''
  keySelected.value = false
  name.value = ''
  Object.assign(target, blankHost())
  Object.assign(jump, blankHost())
  useJump.value = false
  pinsConfirmed.value = false
  adding.value = false
}

function failure(cause: unknown, fallback: string) {
  if (!secure.value) return labels.value.secureOnly
  if (cause instanceof ApiError) {
    if (cause.status === 401) return labels.value.expiredSession
    if (cause.status === 403) return labels.value.forbidden
    if (cause.status === 409) return labels.value.conflict
  }
  return fallback
}

function begin() {
  busy.value = true
  feedback.value = undefined
  controller = new AbortController()
  return controller.signal
}

function finish(signal: AbortSignal) {
  if (signal.aborted) return
  controller = undefined
  busy.value = false
}

async function perform(action: DeviceNodeAction, signal: AbortSignal) {
  const deviceId = 'deviceId' in action ? action.deviceId : undefined
  try {
    const result = await actOnDeviceNode(action, signal)
    if (signal.aborted) return
    const showOutput = action.action === 'approve' || action.action === 'status'
    feedback.value = {
      deviceId,
      text: fmt(labels.value.outcome, { status: displayStatus(result.status) }),
      output: showOutput ? result.output : undefined
    }
    emit('changed')
  } catch (cause) {
    if (!signal.aborted)
      feedback.value = {
        deviceId,
        failed: true,
        text: failure(cause, labels.value.unconfirmed)
      }
  } finally {
    if (!signal.aborted) reset()
    finish(signal)
  }
}

function send(action: DeviceNodeAction) {
  if (off.value || !secure.value) return
  void perform(action, begin())
}

function normalizeHost(fields: ReturnType<typeof blankHost>): PinnedHost {
  return {
    host: fields.host.trim(),
    port: Number(fields.port),
    user: fields.user.trim(),
    hostKey: fields.hostKey.trim(),
    fingerprint: fields.fingerprint.trim()
  }
}

async function addSsh() {
  if (off.value || !secure.value || !data.value?.sshReady || !pinsConfirmed.value) return
  const input = keyInput.value
  const file = input?.files?.[0]
  if (!input || !file) return
  input.value = ''
  keySelected.value = false
  const nodeName = name.value.trim()
  const pin = normalizeHost(target)
  const jumpPin = useJump.value ? normalizeHost(jump) : undefined
  const signal = begin()
  try {
    if (
      !nodeName ||
      !(await verifyPinnedHost(pin)) ||
      (jumpPin && !(await verifyPinnedHost(jumpPin)))
    ) {
      feedback.value = { failed: true, text: labels.value.invalidPin }
      return
    }
    if (file.size > 32 * 1024) {
      feedback.value = { failed: true, text: labels.value.oversizedKey }
      return
    }
    if (signal.aborted) return
    const privateKey = await file.text()
    if (signal.aborted) return
    if (!privateKey.trimStart().startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')) {
      feedback.value = { failed: true, text: labels.value.invalidKey }
      return
    }
    clearAdd()
    await perform(
      {
        action: 'add',
        name: nodeName,
        target: { ...pin, ...(jumpPin ? { jump: jumpPin } : {}) },
        privateKey,
        confirmed: true
      },
      signal
    )
  } catch {
    if (!signal.aborted) feedback.value = { failed: true, text: labels.value.keyReadFailed }
  } finally {
    finish(signal)
  }
}

function openRequest(node: DeviceNode, operation: Operation) {
  erase.value = undefined
  draft.value = { deviceId: node.deviceId, operation, path: '', content: '' }
}

function submitRequest(node: DeviceNode) {
  const value = draft.value
  if (
    off.value ||
    !value ||
    value.deviceId !== node.deviceId ||
    !data.value ||
    !availableOperations(node, data.value, Date.now()).some(({ id }) => id === value.operation)
  )
    return
  const { operation, path, content } = value
  if (isFileOperation(operation) && !path.trim()) return
  draft.value = undefined
  send({
    action: 'request',
    deviceId: node.deviceId,
    operation,
    ...(isFileOperation(operation) ? { path } : {}),
    ...(operation === 'sftp_file_write' ? { content } : {})
  })
}

function reviewable(pending: NonNullable<DeviceNode['pending']>) {
  if (isFileOperation(pending.operation) && !pending.path) return false
  if (pending.operation === 'sftp_file_write') return !!pending.contentSha256
  if (pending.operation === 'upgrade') return !!pending.artifactSha256
  return (
    pending.operation === 'exec' ||
    pending.operation === 'repo_diff' ||
    pending.operation === 'sftp_file_read'
  )
}

function decide(node: DeviceNode, action: 'approve' | 'deny') {
  const pending = node.pending
  if (
    !pending ||
    pending.expiresAt <= Date.now() ||
    node.unknown ||
    (action === 'approve' && !reviewable(pending))
  )
    return
  send({ action, deviceId: node.deviceId, taskId: pending.taskId, approvalId: pending.approvalId })
}

function confirmErase(deviceId: string) {
  erase.value = deviceId
  draft.value = undefined
}

function eraseSsh(node: DeviceNode) {
  if (erase.value !== node.deviceId || !canEraseSsh(node, Date.now()) || off.value) return
  erase.value = undefined
  send({ action: 'erase', deviceId: node.deviceId })
}
</script>

<template>
  <section class="nodes" aria-labelledby="device-nodes-title">
    <header class="actions">
      <h3 id="device-nodes-title" class="wb-section-title">{{ labels.title }}</h3>
      <NButton
        secondary
        size="small"
        :loading="loading"
        :disabled="busy || !secure"
        @click="refresh"
        >{{ labels.refresh }}</NButton
      >
      <NButton v-if="data?.sshReady && !adding" size="small" :disabled="off" @click="adding = true"
        >{{ labels.add }}</NButton
      >
    </header>
    <NAlert v-if="!secure" type="warning" :title="labels.secureOnly">
      <p>{{ labels.insecureReason }}</p>
      <p v-if="!isEn">
        <strong>怎么解决（三选一）：</strong>
        ① <strong>推荐：免费 HTTPS 证书</strong>（Let's Encrypt 免费 IP 证书无需域名，或自有域名 + Caddy 自动续期）；
        ② <strong>立刻手动放开 HTTP</strong>：前往
        <a href="#/settings">系统设置 → 传输安全</a>
        开启「允许明文 HTTP 模式」并查看免费 HTTPS 配置教程；
        ③ <strong>本机 SSH 隧道</strong>：本地执行 <code>ssh -L 8787:127.0.0.1:8787 root@服务器IP</code> 后访问 <code>http://127.0.0.1:8787</code>。
      </p>
      <p v-else>
        {{ labels.secureOptions }} <a href="#/settings">{{ labels.transportSettings }}</a>
      </p>
    </NAlert>
    <NAlert v-else-if="!browserSecure && insecureAllowed" type="warning" :title="labels.insecureTitle">
      {{ labels.insecureWarning }} <a href="#/settings">{{ labels.settings }}</a>
    </NAlert>
    <NAlert v-if="secure && error" type="error">{{ error }}</NAlert>
    <p v-else-if="secure && data && !data.sshReady" class="domain-muted">{{ labels.sshUnavailable }}</p>

    <form
      v-if="adding && data?.sshReady"
      class="node-card"
      autocomplete="off"
      @submit.prevent="addSsh"
    >
      <h4>{{ labels.add }}</h4>
      <label class="field">{{ labels.name }}<input v-model="name" required :disabled="busy" /></label>
      <label
        ><input
          v-model="useJump"
          type="checkbox"
          :disabled="busy"
          @change="pinsConfirmed = false"
        />{{ labels.jumpHelp }}</label
      >
      <fieldset v-for="endpoint in endpoints" :key="endpoint.id" :disabled="busy">
        <legend>{{ endpoint.id === 'target' ? labels.target : labels.jump }}</legend>
        <label v-for="field in hostFields" :key="field.id" class="field">
          {{ labels[field.id] }}
          <input
            v-model="endpoint.fields[field.id]"
            :type="field.type"
            required
            :min="field.id === 'port' ? 1 : undefined"
            :max="field.id === 'port' ? 65535 : undefined"
            spellcheck="false"
            @input="pinsConfirmed = false"
          />
        </label>
      </fieldset>
      <label class="file-picker">
        <span>{{ keySelected ? labels.replaceFile : labels.keyFile }}</span>
        <input
          ref="keyInput"
          type="file"
          :aria-label="labels.keyFile"
          required
          :disabled="busy"
          @change="keySelected = Boolean(keyInput?.files?.length)"
        />
      </label>
      <label
        ><input
          v-model="pinsConfirmed"
          type="checkbox"
          :disabled="busy"
        />{{ labels.pinsConfirmed }}</label
      >
      <div class="actions">
        <NButton type="primary" attr-type="submit" :disabled="off || !pinsConfirmed || !keySelected"
          >{{ labels.confirmAdd }}</NButton
        >
        <NButton secondary :disabled="busy" @click="clearAdd">{{ s.common.cancel }}</NButton>
      </div>
    </form>

    <NAlert
      v-if="
        feedback &&
        (!feedback.deviceId || !data?.nodes.some((node) => node.deviceId === feedback?.deviceId))
      "
      :type="feedback.failed ? 'error' : 'info'"
      role="status"
      >{{ feedback.text }}</NAlert
    >

    <section v-for="tier in data ? tiers : []" :key="tier.id" class="tier">
      <h4 class="wb-section-title">{{ tier.label }}</h4>
      <p v-if="!tier.nodes.length" class="domain-muted">{{ labels.noDevices }}</p>
      <article v-for="node in tier.nodes" :key="node.deviceId" class="node-card wb-tile">
        <header class="actions">
          <strong>{{ node.name }}</strong>
          <span class="domain-muted">{{ formatPlatform(node.platform) }}</span>
          <span class="domain-badge" :data-tone="node.online ? 'ok' : undefined">{{ node.transport === 'ssh' ? labels.onDemand : node.online ? labels.online : labels.offline }}</span>
          <span v-if="!['online', 'offline', 'on_demand'].includes(node.status)" class="domain-badge">{{ displayStatus(node.status) }}</span>
        </header>
        <p v-if="node.fingerprint">
          {{ labels.fingerprint }} <code>{{ node.fingerprint }}</code>
        </p>
        <p v-if="node.capabilities.length">
          {{ labels.capabilities }}
          {{
            node.capabilities
              .map((item) => displayOperation(item.id) + ' (' + riskLabel(item.riskTier) + ')')
              .join(isEn ? ', ' : '、')
          }}
        </p>
        <template v-if="node.transport === 'ssh' && data">
          <NAlert v-if="node.fileWriteApprovalExpired" type="warning" class="detail" role="status">
            {{ labels.writeApprovalExpired }}
          </NAlert>
          <p v-if="node.upgrade">{{ upgradeLabels[node.upgrade] }}</p>
          <div class="actions">
            <NButton
              secondary
              size="small"
              :disabled="off || !data.sshReady"
              @click="send({ action: 'status', deviceId: node.deviceId })"
              >{{ labels.check }}</NButton
            >
            <NButton
              v-for="operation in availableOperations(node, data, now)"
              :key="operation.id"
              secondary
              size="small"
              :disabled="off"
              @click="openRequest(node, operation.id)"
              >{{ displayOperation(operation.id) }}</NButton
            >
            <NButton
              v-if="canEraseSsh(node, now) && erase !== node.deviceId"
              secondary
              size="small"
              :disabled="off"
              @click="confirmErase(node.deviceId)"
              >{{ node.upgrade === 'online' ? labels.switchAccess : labels.eraseAccess }}</NButton
            >
          </div>
          <div v-if="node.unknown" class="detail">
            <p>
              {{ fmt(labels.reviewResult, { operation: displayOperation(node.unknown.operation) }) }}
            </p>
            <NButton
              secondary
              size="small"
              :disabled="off"
              @click="
                send({
                  action: 'reconcile',
                  deviceId: node.deviceId,
                  taskId: node.unknown.taskId,
                  executionId: node.unknown.executionId
                })
              "
              >{{ labels.reconcile }}</NButton
            >
            <details>
              <summary>{{ labels.emergency }}</summary>
              <p>{{ labels.emergencyHelp }}</p>
              <NButton type="error" size="small" :disabled="off"
                @click="send({ action: 'retire-unknown', deviceId: node.deviceId, executionId: node.unknown.executionId })"
              >{{ labels.confirmRevocation }}</NButton>
            </details>
          </div>
          <div v-else-if="node.pending && node.pending.expiresAt > now" class="detail">
            <p>
              <strong>{{ labels.pending }}</strong> · {{ displayOperation(node.pending.operation) }} ·
              {{ fmt(labels.expires, { time: formatDateTimeMedium(node.pending.expiresAt) }) }}
            </p>
            <p v-if="node.pending.path">
              {{ labels.path }} <code>{{ node.pending.path }}</code>
            </p>
            <p v-if="node.pending.contentSha256">
              {{ labels.contentHash }} <code>{{ node.pending.contentSha256 }}</code>
            </p>
            <p v-if="node.pending.operation === 'sftp_file_write'">{{ labels.writeApprovalHelp }}</p>
            <p v-if="node.pending.artifactSha256">
              {{ labels.installerHash }} <code>{{ node.pending.artifactSha256 }}</code>
            </p>
            <p v-if="!reviewable(node.pending)">{{ labels.incomplete }}</p>
            <div class="actions">
              <NButton
                type="primary"
                size="small"
                :disabled="off || !reviewable(node.pending)"
                @click="decide(node, 'approve')"
                >{{ labels.approve }}</NButton
              >
              <NButton secondary size="small" :disabled="off" @click="decide(node, 'deny')"
                >{{ labels.deny }}</NButton
              >
            </div>
          </div>
          <form
            v-else-if="draft?.deviceId === node.deviceId"
            class="detail"
            @submit.prevent="submitRequest(node)"
          >
            <strong>{{ displayOperation(draft.operation) }}</strong>
            <p v-if="draft.operation === 'exec'">{{ labels.diagnosticHelp }}</p>
            <p v-if="draft.operation === 'upgrade'">{{ labels.upgradeHelp }}</p>
            <label v-if="isFileOperation(draft.operation)" class="field"
              >{{ labels.path }}<input v-model="draft.path" required autocomplete="off" spellcheck="false"
            /></label>
            <label v-if="draft.operation === 'sftp_file_write'" class="field"
              >{{ labels.content }}<textarea
                v-model="draft.content"
                rows="5"
                autocomplete="off"
                spellcheck="false"
              ></textarea>
            </label>
            <div class="actions">
              <NButton attr-type="submit" size="small" :disabled="off">{{ labels.request }}</NButton>
              <NButton secondary size="small" @click="draft = undefined">{{ s.common.cancel }}</NButton>
            </div>
          </form>
          <div v-if="erase === node.deviceId && canEraseSsh(node, now)" class="detail">
            <p>{{ node.upgrade === 'online' ? labels.switchHelp : labels.eraseHelp }}</p>
            <div class="actions">
              <NButton type="error" size="small" :disabled="off" @click="eraseSsh(node)">{{
                node.upgrade === 'online' ? labels.confirmSwitch : labels.confirmErase
              }}</NButton>
              <NButton secondary size="small" @click="erase = undefined">{{ s.common.cancel }}</NButton>
            </div>
          </div>
        </template>
        <div v-if="feedback?.deviceId === node.deviceId && feedback" class="detail" role="status">
          <NAlert :type="feedback.failed ? 'error' : 'info'">{{ feedback.text }}</NAlert>
          <pre v-if="feedback.output" tabindex="0">{{ feedback.output }}</pre>
        </div>
      </article>
    </section>
  </section>
</template>

<style scoped>
.nodes,
.tier,
.node-card,
.detail,
fieldset {
  display: grid;
  gap: var(--sp-3);
  min-width: 0;
  overflow-wrap: anywhere;
}
.node-card,
fieldset {
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  padding: var(--sp-3);
  margin: 0;
}
.node-card {
  background: var(--c-soft);
}
.nodes :is(h3, h4, p, pre) {
  margin: 0;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  align-items: center;
}
.actions h3 {
  margin-inline-end: auto;
}
.detail {
  border-top: 1px solid var(--c-border);
  padding-top: var(--sp-3);
  justify-items: start;
}
.field {
  display: grid;
  gap: var(--sp-1);
  width: 100%;
  min-width: 0;
}
.field :is(input, textarea),
pre {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  background: var(--c-panel);
  color: inherit;
  font: inherit;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-sm);
  padding: var(--sp-2);
}
.file-picker {
  position: relative;
  justify-self: start;
  display: inline-block;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-sm);
  padding: var(--sp-2);
}
.file-picker:focus-within {
  outline: 2px solid currentColor;
}
.file-picker input {
  position: absolute;
  inset: 0;
  width: 100%;
  opacity: 0;
  cursor: pointer;
}
pre {
  white-space: pre-wrap;
  max-height: 24rem;
  overflow: auto;
  font-family: monospace;
}
</style>
