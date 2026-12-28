<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { hasNative, invoke, type DirectPeer, type DirectState } from './bridge'

const props = defineProps<{ paired: boolean; active: boolean }>()
const state = ref<DirectState>()
const enabled = ref(false)
const publicEnabled = ref(false)
const publicEndpoint = ref('')
const operation = ref<'configure' | 'send' | 'directory'>()
const refreshing = ref(false)
const message = ref('')
const stateUnavailable = ref(false)
let revision = 0
let timer: ReturnType<typeof setInterval> | undefined

const routes: Record<DirectPeer['route'], string> = {
  lan: '局域网', mesh: 'Mesh 专网', public: '公网直连', hub: 'Hub 中转',
}
const phases: Record<string, string> = {
  disabled: '直连接收已关闭', unavailable: '暂不可用', discovering: '正在查找路由',
  ready: '可传输', sending: '正在传输', received: '已接收文件', failed: '传输失败',
  sent: '已发送', cancelled: '已取消',
}
const dirty = computed(() => !!state.value && (
  enabled.value !== state.value.enabled || publicEnabled.value !== state.value.publicEnabled ||
  publicEndpoint.value !== state.value.publicEndpoint
))
const directLimit = computed(() => {
  const bytes = state.value?.maxBytes ?? 2 * 1024 ** 3
  if (bytes % (1024 ** 3) === 0) return bytes / 1024 ** 3 + ' GiB'
  return (bytes / 1024 ** 2).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MiB'
})
const status = computed(() => stateUnavailable.value ? '状态暂不可用' : state.value
  ? phases[state.value.phase] ?? '正在检查'
  : '正在读取')

function apply(next: DirectState, resetDraft = false) {
  const updateDraft = resetDraft || !dirty.value
  state.value = next
  stateUnavailable.value = false
  if (updateDraft) {
    enabled.value = next.enabled
    publicEnabled.value = next.publicEnabled
    publicEndpoint.value = next.publicEndpoint
  }
}

async function refresh() {
  if (refreshing.value || operation.value === 'configure' || !hasNative || !props.paired) return
  refreshing.value = true
  const version = revision
  try {
    const next = await invoke<DirectState>('direct_state')
    if (version === revision) apply(next)
  } catch {
    if (version === revision) stateUnavailable.value = true
  } finally {
    refreshing.value = false
  }
}

async function run(kind: NonNullable<typeof operation.value>, action: () => Promise<void>, failure: string | ((error: unknown) => string)) {
  if (operation.value || !props.paired) return
  operation.value = kind
  revision += 1
  message.value = ''
  try { await action() }
  catch (error) {
    if (props.paired) message.value = typeof failure === 'string' ? failure : failure(error)
  }
  finally {
    revision += 1
    operation.value = undefined
  }
}

function configure() {
  const endpoint = publicEndpoint.value.trim()
  const publicOptIn = enabled.value && publicEnabled.value
  if (publicOptIn && !endpoint) return
  return run('configure', async () => {
    const next = await invoke<DirectState>('direct_configure', {
      enabled: enabled.value,
      publicEnabled: publicOptIn,
      publicEndpoint: publicOptIn ? endpoint : '',
    })
    if (props.paired) {
      apply(next, true)
      message.value = '已保存此设备的接收设置。'
    }
  }, '无法保存设置。请检查公网地址和端口，或稍后重试。')
}

function sendFailure(error: unknown) {
  switch (error) {
    case 'direct-relay-size-limit': return '超过 50 MiB 的文件无法通过 Hub 中转。请等待直连可用，或选择较小的文件。'
    case 'direct-file-too-large': return `文件超过直连上限 ${directLimit.value}。请选择较小的文件。`
    case 'direct-receipt-pending': return '接收设备已校验文件，正在等待最终回执。请先核对接收目录，避免重复发送。'
    case 'direct-peer-denied': return '接收设备拒绝了传输。请确认设备仍已配对，并让接收方检查设置。'
    case 'direct-clipboard-filtered': return '剪贴板为空，或内容未通过敏感信息、来源检查。请复制可分享的文本后重试。'
    case 'direct-clipboard-unavailable': return '无法读取剪贴板。请确认包含文本，且大小在 1 MiB 以内。'
    default: return '无法发送。请检查设备连接和内容大小后重试。'
  }
}

function send(peer: DirectPeer, kind: 'file' | 'text') {
  return run('send', async () => {
    const next = kind === 'file'
      ? await invoke<DirectState>('direct_send', { toDeviceId: peer.deviceId })
      : await invoke<DirectState>('direct_send_text', { toDeviceId: peer.deviceId })
    if (props.paired) apply(next)
  }, sendFailure)
}

function openDirectory() {
  return run('directory', async () => { await invoke('direct_open_received') }, '无法打开本机接收文件夹。')
}

watch([() => props.paired, () => props.active], ([paired, active]) => {
  clearInterval(timer)
  if (!paired) {
    revision += 1
    state.value = undefined
    message.value = ''
    stateUnavailable.value = false
  }
  if (hasNative && paired && active) {
    void refresh()
    timer = setInterval(() => void refresh(), 3000)
  }
}, { immediate: true })
onUnmounted(() => {
  revision += 1
  clearInterval(timer)
})
</script>

<template>
  <section class="panel transfer" aria-labelledby="transfer-title">
    <div class="section-head">
      <h2 id="transfer-title">设备传文件</h2>
      <button v-if="hasNative && paired" type="button" :disabled="refreshing || operation === 'configure'" @click="refresh">刷新状态</button>
    </div>
    <p v-if="!hasNative" class="empty">请在桌面应用中使用设备传输。</p>
    <p v-else-if="!paired" class="empty">配对此设备后，即可向其他已配对设备发送文件。</p>
    <template v-else>
      <div class="transfer-summary card">
        <p>可向指定设备手动发送文件或当前剪贴板文本。传输不会自动触发 AI 处理。</p>
        <p class="transfer-status" role="status">{{ message || status }}</p>
      </div>

      <template v-if="state">
        <div class="section-head">
          <h3>已配对设备</h3>
          <span class="transfer-muted">直连上限 {{ directLimit }}</span>
        </div>
        <p v-if="!state.peers.length" class="empty">暂无其他已配对设备。</p>
        <ul v-else class="transfer-peers">
          <li v-for="peer in state.peers" :key="peer.deviceId" class="transfer-peer card">
            <div>
              <strong>{{ peer.name || '已配对设备' }}</strong>
              <p class="transfer-muted">
                {{ peer.online ? '在线' : '离线' }} · {{ routes[peer.route] }}
                <span v-if="peer.rttMs != null"> · RTT {{ peer.rttMs }} ms</span>
              </p>
            </div>
            <div class="transfer-send-actions">
              <button type="button" :disabled="!!operation || stateUnavailable || (!peer.online && peer.route !== 'hub')"
                :aria-label="`选文件发送给${peer.name || '已配对设备'}`" @click="send(peer, 'file')">选文件发送</button>
              <button type="button" :disabled="!!operation || stateUnavailable || (!peer.online && peer.route !== 'hub')"
                :aria-label="`发送当前剪贴板给${peer.name || '已配对设备'}`" @click="send(peer, 'text')">发剪贴板</button>
            </div>
          </li>
        </ul>

        <div class="section-head transfer-received">
          <span>本机已接收 {{ state.received }} 个文件</span>
          <button type="button" :disabled="!!operation" @click="openDirectory">打开接收文件夹</button>
        </div>

        <form class="transfer-config card" @submit.prevent="configure">
          <h3>本机接收设置</h3>
          <label class="toggle"><input v-model="enabled" type="checkbox" :disabled="!!operation">启用直连监听</label>
          <label v-if="enabled" class="toggle">
            <input v-model="publicEnabled" type="checkbox" :disabled="!!operation">允许公网直连
          </label>
          <label v-if="enabled && publicEnabled" class="transfer-endpoint">
            公网地址和端口
            <input v-model="publicEndpoint" type="text" maxlength="300" required :disabled="!!operation"
              autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="主机名:端口">
            <span class="transfer-muted">填写可从公网访问的 IPv4、[IPv6] 或 DDNS 主机名及端口。</span>
          </label>
          <button class="primary" type="submit" :disabled="!!operation || !dirty || (enabled && publicEnabled && !publicEndpoint.trim())">保存接收设置</button>
        </form>
      </template>

      <details class="card transfer-routes">
        <summary>路由优先级与离线中转</summary>
        <p>局域网 → Mesh 专网 → 公网直连 → Hub 中转。</p>
        <p>直连默认上限 2 GiB，可调整。Hub 通过 TLS 传输，文件以普通文件存放在 Hub 本机磁盘，上限 50 MiB，保留 7 天。接收设备上线后可取回。</p>
        <p>256 KiB 以内的文本可通过「剪贴板」经 Hub 离线同步。此页的定向剪贴板发送上限为 1 MiB，超过 256 KiB 的文本会保留原始 UTF-8 内容并作为 .bin 文件发送。</p>
      </details>
    </template>
  </section>
</template>

<style scoped>
.transfer, .transfer-config { display: grid; gap: 8px; }
.transfer h3 { font-size: 13px; margin: 0; }
.transfer .empty { margin-top: 0; }
.transfer-summary { display: grid; gap: 6px; background: var(--tint); }
.transfer-status { color: var(--accent); font-weight: 700; }
.transfer-muted { color: var(--muted); }
.transfer-peers { display: grid; gap: 5px; list-style: none; margin: 0; padding: 0; }
.transfer-peer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-block: 7px; }
.transfer-peer div { min-width: 0; overflow-wrap: anywhere; }
.transfer-send-actions { display: flex; flex-wrap: wrap; gap: 5px; }
.transfer-config { justify-items: start; }
.transfer-config .toggle { min-height: 26px; }
.transfer-endpoint { display: grid; width: 100%; gap: 4px; }
.transfer-endpoint input { min-width: 0; }
.transfer-routes p { margin-top: 5px; }
</style>
