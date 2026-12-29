<script setup lang="ts">
import { NAlert, NButton } from 'naive-ui'
import { computed, onDeactivated, onMounted, onUnmounted, reactive, ref } from 'vue'
import { usePluginLabels } from '../lib/pluginLabels'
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
const emit = defineEmits<{ changed: [] }>()
const browserSecure = globalThis.isSecureContext !== false
const insecureAllowed = computed(() => allowsInsecureHttp())
const secure = computed(() => browserSecure || insecureAllowed.value)
const { data, error, loading, refresh, reset } = useOpsResource(async (signal) => {
  try {
    return await fetchDeviceNodes(signal)
  } catch (cause) {
    throw new Error(failure(cause, '无法加载设备节点。'))
  }
}, 5000)

const tiers = computed(() =>
  deviceTransports.map((tier) => ({
    ...tier,
    nodes: data.value?.nodes.filter((node) => node.transport === tier.id) ?? []
  }))
)
const hostFields = [
  { id: 'host', label: '主机地址', type: 'text' },
  { id: 'port', label: '端口', type: 'number' },
  { id: 'user', label: 'SSH 用户', type: 'text' },
  { id: 'hostKey', label: '主机公钥（ssh-ed25519）', type: 'text' },
  { id: 'fingerprint', label: 'SHA256 指纹（无填充）', type: 'text' }
] as const
const blankHost = () => ({ host: '', port: '22', user: '', hostKey: '', fingerprint: '' })
const target = reactive(blankHost())
const jump = reactive(blankHost())
const endpoints = computed(() =>
  useJump.value
    ? [
        { label: '目标主机', fields: target },
        { label: '跳板机', fields: jump }
      ]
    : [{ label: '目标主机', fields: target }]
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
const expiryFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const upgradeLabels = {
  idle: '尚未升级',
  pending: '等待无头代理上线',
  online: '无头代理已上线，等待切换',
  expired: '升级已过期',
  revoked: '升级已撤销'
}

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
  if (!secure.value) return '请通过 HTTPS 或本机安全连接管理设备节点。'
  if (cause instanceof ApiError) {
    if (cause.status === 401) return '登录状态已失效，请重新登录。'
    if (cause.status === 403) return '当前账号无权执行此操作。'
    if (cause.status === 409) return '设备状态已变化，请刷新后核对。'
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
      text: `节点操作状态：${result.status}`,
      output: showOutput ? result.output : undefined
    }
    emit('changed')
  } catch (cause) {
    if (!signal.aborted)
      feedback.value = {
        deviceId,
        failed: true,
        text: failure(cause, '操作结果未能确认，请核对设备状态。')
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
      feedback.value = { failed: true, text: '请核对设备名称、主机公钥和独立取得的 SHA256 指纹。' }
      return
    }
    if (file.size > 32 * 1024) {
      feedback.value = { failed: true, text: '请选择大小不超过 32 KiB 的 Ed25519 私钥文件。' }
      return
    }
    if (signal.aborted) return
    const privateKey = await file.text()
    if (signal.aborted) return
    if (!privateKey.trimStart().startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')) {
      feedback.value = { failed: true, text: '请选择 OpenSSH 格式的 Ed25519 私钥。' }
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
    if (!signal.aborted) feedback.value = { failed: true, text: '无法读取文件或核对主机指纹。' }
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
      <h3 id="device-nodes-title">设备节点</h3>
      <NButton
        secondary
        size="small"
        :loading="loading"
        :disabled="busy || !secure"
        @click="refresh"
        >刷新节点</NButton
      >
      <NButton v-if="data?.sshReady && !adding" size="small" :disabled="off" @click="adding = true"
        >添加 SSH 设备</NButton
      >
    </header>
    <NAlert v-if="!secure" type="warning" title="请通过 HTTPS 或本机安全连接管理设备节点">
      <p>
        <strong>原因：</strong>当前通过明文公网 HTTP 访问控制台，为保护 SSH 私钥与节点凭证，默认拦截节点读写。
      </p>
      <p>
        <strong>怎么解决（三选一）：</strong>
        ① <strong>推荐：免费 HTTPS 证书</strong>（Let's Encrypt 免费 IP 证书无需域名，或自有域名 + Caddy 自动续期）；
        ② <strong>立刻手动放开 HTTP</strong>：前往
        <a href="#/settings">系统设置 → 传输安全</a>
        开启「允许明文 HTTP 模式」并查看免费 HTTPS 配置教程；
        ③ <strong>本机 SSH 隧道</strong>：本地执行 <code>ssh -L 8787:127.0.0.1:8787 root@服务器IP</code> 后访问 <code>http://127.0.0.1:8787</code>。
      </p>
    </NAlert>
    <NAlert v-else-if="!browserSecure && insecureAllowed" type="warning" title="当前通过非加密 HTTP 模式管理节点">
      明文 HTTP 下上传的 SSH 私钥与凭证未加密传输；建议配好免费 HTTPS 后在
      <a href="#/settings">系统设置</a> 关闭 HTTP 模式。
    </NAlert>
    <NAlert v-if="secure && error" type="error">{{ error }}</NAlert>
    <p v-else-if="secure && data && !data.sshReady">Hub 尚未启用 SSH 接入。</p>

    <form
      v-if="adding && data?.sshReady"
      class="node-card"
      autocomplete="off"
      @submit.prevent="addSsh"
    >
      <h4>添加 SSH 设备</h4>
      <label class="field">设备名称<input v-model="name" required :disabled="busy" /></label>
      <label
        ><input
          v-model="useJump"
          type="checkbox"
          :disabled="busy"
          @change="pinsConfirmed = false"
        />使用跳板机（共用上传的私钥）</label
      >
      <fieldset v-for="endpoint in endpoints" :key="endpoint.label" :disabled="busy">
        <legend>{{ endpoint.label }}</legend>
        <label v-for="field in hostFields" :key="field.id" class="field">
          {{ field.label }}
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
        <span>{{ keySelected ? '已选择私钥文件 · 重新选择' : '选择本地 Ed25519 私钥文件' }}</span>
        <input
          ref="keyInput"
          type="file"
          aria-label="选择本地 Ed25519 私钥文件"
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
        />我已通过独立可信渠道核对所填主机公钥与 SHA256 指纹。</label
      >
      <div class="actions">
        <NButton type="primary" attr-type="submit" :disabled="off || !pinsConfirmed || !keySelected"
          >确认添加</NButton
        >
        <NButton secondary :disabled="busy" @click="clearAdd">取消</NButton>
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
      <h4>{{ tier.label }}</h4>
      <p v-if="!tier.nodes.length">暂无设备</p>
      <article v-for="node in tier.nodes" :key="node.deviceId" class="node-card">
        <header class="actions">
          <strong>{{ node.name }}</strong>
          <span v-if="node.transport === 'ssh'">{{ node.platform }} · 按需连接，断网不保活 · {{ node.status }}</span>
          <span v-else>{{ node.platform }} · {{ node.online ? '在线' : '离线' }} · {{ node.status }}</span>
        </header>
        <p v-if="node.fingerprint">
          主机指纹 <code>{{ node.fingerprint }}</code>
        </p>
        <p v-if="node.capabilities.length">
          能力
          {{
            node.capabilities
              .map((item) => capabilityName(operationLabel(item.id)) + ' (' + riskLabel(item.riskTier) + ')')
              .join('、')
          }}
        </p>
        <template v-if="node.transport === 'ssh' && data">
          <p v-if="node.upgrade">{{ upgradeLabels[node.upgrade] }}</p>
          <div class="actions">
            <NButton
              secondary
              size="small"
              :disabled="off || !data.sshReady"
              @click="send({ action: 'status', deviceId: node.deviceId })"
              >检查 SSH 状态</NButton
            >
            <NButton
              v-for="operation in availableOperations(node, data, now)"
              :key="operation.id"
              secondary
              size="small"
              :disabled="off"
              @click="openRequest(node, operation.id)"
              >{{ operation.label }}</NButton
            >
            <NButton
              v-if="canEraseSsh(node, now) && erase !== node.deviceId"
              secondary
              size="small"
              :disabled="off"
              @click="confirmErase(node.deviceId)"
              >{{ node.upgrade === 'online' ? '进入切换确认' : '移除 SSH 接入' }}</NButton
            >
          </div>
          <div v-if="node.unknown" class="detail">
            <p>
              {{ operationLabel(node.unknown.operation) }}的执行结果待核对。对账仅读取执行状态。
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
              >只读对账</NButton
            >
            <details>
              <summary>紧急撤权</summary>
              <p>这会撤销升级邀请和已绑定的无头节点，擦除 SSH 私钥。任务仍待核实，不能再用此密钥对账。</p>
              <NButton type="error" size="small" :disabled="off"
                @click="send({ action: 'retire-unknown', deviceId: node.deviceId, executionId: node.unknown.executionId })"
              >确认撤权并删钥</NButton>
            </details>
          </div>
          <div v-else-if="node.pending && node.pending.expiresAt > now" class="detail">
            <p>
              <strong>待审批</strong> · {{ operationLabel(node.pending.operation) }} ·
              {{ expiryFormat.format(node.pending.expiresAt) }} 到期
            </p>
            <p v-if="node.pending.path">
              文件路径 <code>{{ node.pending.path }}</code>
            </p>
            <p v-if="node.pending.contentSha256">
              写入内容 SHA256 <code>{{ node.pending.contentSha256 }}</code>
            </p>
            <p v-if="node.pending.artifactSha256">
              固定安装包 SHA256 <code>{{ node.pending.artifactSha256 }}</code>
            </p>
            <p v-if="!reviewable(node.pending)">审批详情不完整，请拒绝此申请。</p>
            <div class="actions">
              <NButton
                type="primary"
                size="small"
                :disabled="off || !reviewable(node.pending)"
                @click="decide(node, 'approve')"
                >批准并执行</NButton
              >
              <NButton secondary size="small" :disabled="off" @click="decide(node, 'deny')"
                >拒绝申请</NButton
              >
            </div>
          </div>
          <form
            v-else-if="draft?.deviceId === node.deviceId"
            class="detail"
            @submit.prevent="submitRequest(node)"
          >
            <strong>{{ operationLabel(draft.operation) }}</strong>
            <p v-if="draft.operation === 'exec'">运行 Hub 预设的诊断指令。</p>
            <p v-if="draft.operation === 'upgrade'">
              审批后，Hub 会在 Linux 目标上安装固定版本的无头代理，作为 systemd
              用户服务运行。代理上线后，可确认擦除 SSH 私钥并切换接入方式。
            </p>
            <label v-if="isFileOperation(draft.operation)" class="field"
              >文件路径<input v-model="draft.path" required autocomplete="off" spellcheck="false"
            /></label>
            <label v-if="draft.operation === 'sftp_file_write'" class="field"
              >写入的文本<textarea
                v-model="draft.content"
                rows="5"
                autocomplete="off"
                spellcheck="false"
              ></textarea>
            </label>
            <div class="actions">
              <NButton attr-type="submit" size="small" :disabled="off">提交审批申请</NButton>
              <NButton secondary size="small" @click="draft = undefined">取消</NButton>
            </div>
          </form>
          <div v-if="erase === node.deviceId && canEraseSsh(node, now)" class="detail">
            <p v-if="node.upgrade === 'online'">
              无头代理已上线。确认后，Hub 将安全擦除此节点的 SSH
              私钥并切换到无头代理。此操作不可撤销。
            </p>
            <p v-else>
              Hub 将安全擦除此节点的 SSH 私钥并移除 SSH 接入。重新接入时需要重新添加设备。
            </p>
            <div class="actions">
              <NButton type="error" size="small" :disabled="off" @click="eraseSsh(node)">{{
                node.upgrade === 'online' ? '确认擦除私钥并切换' : '确认擦除 SSH 私钥'
              }}</NButton>
              <NButton secondary size="small" @click="erase = undefined">取消</NButton>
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
