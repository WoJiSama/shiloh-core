<script setup lang="ts">
import { useUiPreferences } from '../../../../packages/console/src/shared-ui/index'
import { computed, onUnmounted, ref, watch } from 'vue'
import { hasNative, invoke, type DirectPeer, type DirectState } from './bridge'

const { locale, t } = useUiPreferences()
const props = defineProps<{ paired: boolean; active: boolean; enrollmentEpoch?: string }>()
const enrollmentEpoch = props.enrollmentEpoch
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

const routes = computed<Record<DirectPeer['route'], string>>(() => ({
  lan: t('desktop.lan'), mesh: t('desktop.mesh'), public: t('desktop.public'), hub: t('desktop.relay'),
}))
const phases = computed<Record<string, string>>(() => ({
  disabled: t('desktop.disabled'), unavailable: t('desktop.unavailable'), discovering: t('desktop.discovering'),
  ready: t('desktop.ready'), sending: t('desktop.sending'), received: t('desktop.fileReceived'), failed: t('desktop.transferFailed'),
  sent: t('desktop.sent'), cancelled: t('desktop.cancelled'),
}))
const dirty = computed(() => !!state.value && (
  enabled.value !== state.value.enabled || publicEnabled.value !== state.value.publicEnabled ||
  publicEndpoint.value !== state.value.publicEndpoint
))
const directLimit = computed(() => {
  const bytes = state.value?.maxBytes ?? 2 * 1024 ** 3
  if (bytes % (1024 ** 3) === 0) return bytes / 1024 ** 3 + ' GiB'
  return (bytes / 1024 ** 2).toLocaleString(locale.value, { maximumFractionDigits: 2 }) + ' MiB'
})
const status = computed(() => stateUnavailable.value ? t('desktop.statusUnknown') : state.value
  ? phases.value[state.value.phase] ?? t('desktop.checking')
  : t('desktop.reading'))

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
      message.value = t('desktop.receiveSaved')
    }
  }, t('desktop.receiveError'))
}

function sendFailure(error: unknown) {
  switch (error) {
    case 'direct-relay-size-limit': return t('desktop.relayLimit')
    case 'direct-file-too-large': return t('desktop.fileLimit', { limit: directLimit.value })
    case 'direct-receipt-pending': return t('desktop.receiptPending')
    case 'direct-peer-denied': return t('desktop.peerDenied')
    case 'direct-clipboard-filtered': return t('desktop.textFiltered')
    case 'direct-clipboard-unavailable': return t('desktop.textUnavailable')
    default: return t('desktop.sendError')
  }
}

function send(peer: DirectPeer, kind: 'file' | 'text') {
  return run('send', async () => {
    const args = { toDeviceId: peer.deviceId, ...(enrollmentEpoch ? { enrollmentEpoch } : {}) }
    const next = kind === 'file'
      ? await invoke<DirectState>('direct_send', args)
      : await invoke<DirectState>('direct_send_text', args)
    if (props.paired) apply(next)
  }, sendFailure)
}

function openDirectory() {
  return run('directory', async () => {
    await invoke('direct_open_received', enrollmentEpoch ? { enrollmentEpoch } : undefined)
  }, t('desktop.directoryError'))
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
      <h2 id="transfer-title">{{ t('desktop.transferTitle') }}</h2>
      <button v-if="hasNative && paired" type="button" :disabled="refreshing || operation === 'configure'" @click="refresh">{{ t('desktop.refreshTransfer') }}</button>
    </div>
    <p v-if="!hasNative" class="empty">{{ t('desktop.desktopOnly') }}</p>
    <p v-else-if="!paired" class="empty">{{ t('desktop.pairToTransfer') }}</p>
    <template v-else>
      <div class="transfer-summary card">
        <p>{{ t('desktop.transferHint') }}</p>
        <p class="transfer-status" role="status">{{ message || status }}</p>
      </div>

      <template v-if="state">
        <div class="section-head">
          <h3>{{ t('desktop.peers') }}</h3>
          <span class="transfer-muted">{{ t('desktop.directLimit', { limit: directLimit }) }}</span>
        </div>
        <p v-if="!state.peers.length" class="empty">{{ t('desktop.noPeers') }}</p>
        <ul v-else class="transfer-peers">
          <li v-for="peer in state.peers" :key="peer.deviceId" class="transfer-peer card">
            <div>
              <strong>{{ peer.name || t('desktop.peers') }}</strong>
              <p class="transfer-muted">
                {{ t(peer.online ? 'common.online' : 'common.offline') }} · {{ routes[peer.route] }}
                <span v-if="peer.rttMs != null"> · RTT {{ peer.rttMs }} ms</span>
              </p>
            </div>
            <div class="transfer-send-actions">
              <button type="button" :disabled="!!operation || stateUnavailable || (!peer.online && peer.route !== 'hub')"
                :aria-label="t('desktop.sendFileTo', { name: peer.name || t('desktop.peers') })" @click="send(peer, 'file')">{{ t('desktop.sendFile') }}</button>
              <button type="button" :disabled="!!operation || stateUnavailable || (!peer.online && peer.route !== 'hub')"
                :aria-label="t('desktop.sendTextTo', { name: peer.name || t('desktop.peers') })" @click="send(peer, 'text')">{{ t('desktop.sendText') }}</button>
            </div>
          </li>
        </ul>

        <div class="section-head transfer-received">
          <span>{{ t('desktop.received', { count: state.received }) }}</span>
          <button type="button" :disabled="!!operation" @click="openDirectory">{{ t('desktop.inbox') }}</button>
        </div>

        <form class="transfer-config card" @submit.prevent="configure">
          <h3>{{ t('desktop.receiveSettings') }}</h3>
          <label class="toggle"><input v-model="enabled" type="checkbox" :disabled="!!operation">{{ t('desktop.enableDirect') }}</label>
          <label v-if="enabled" class="toggle">
            <input v-model="publicEnabled" type="checkbox" :disabled="!!operation">{{ t('desktop.allowPublic') }}
          </label>
          <label v-if="enabled && publicEnabled" class="transfer-endpoint">
            {{ t('desktop.publicEndpoint') }}
            <input v-model="publicEndpoint" type="text" maxlength="300" required :disabled="!!operation"
              autocomplete="off" autocapitalize="off" spellcheck="false" :placeholder="t('desktop.hostPort')">
            <span class="transfer-muted">{{ t('desktop.publicHint') }}</span>
          </label>
          <button class="primary" type="submit" :disabled="!!operation || !dirty || (enabled && publicEnabled && !publicEndpoint.trim())">{{ t('desktop.saveReceive') }}</button>
        </form>
      </template>

      <details class="card transfer-routes">
        <summary>{{ t('desktop.routes') }}</summary>
        <p>{{ t('desktop.routeOrder') }}</p>
        <p>{{ t('desktop.relayHint') }}</p>
        <p>{{ t('desktop.clipboardHint') }}</p>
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
