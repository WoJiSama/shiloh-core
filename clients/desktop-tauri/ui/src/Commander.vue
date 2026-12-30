<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { invoke, listen, type DesktopState, type DirectState } from './bridge'
import { petAction, useCompanionText, type CaptureDisplay, type CaptureResult, type PetCommand, type PetStatus } from './companion'
import { screenshotUrl } from './local'

const { labels: l, locale, setLocale } = useCompanionText()
const tabs = ['chat', 'progress', 'devices', 'workflow'] as const
const tab = ref<typeof tabs[number]>('chat')
const state = ref<PetStatus>({ enabled: false })
const peers = ref<DirectState['peers']>([])
const displays = ref<CaptureDisplay[]>([])
const display = ref<number>()
const target = ref('')
const workflow = ref('')
const message = ref('')
const reply = ref('')
const busy = ref(false)
const photo = ref<{ id: string; url: string }>()
const confirmed = ref(false)
const subscriptions: Array<() => void> = []
let closed = false
let activityVersion = 0
let pairingVersion = 0

async function call(command: PetCommand): Promise<boolean> {
  if (busy.value || !state.value.enabled) return false
  const version = pairingVersion
  busy.value = true
  reply.value = ''
  try {
    const result = await petAction(command)
    if (closed || version !== pairingVersion) return false
    reply.value = result.ok ? result.message : l.value.failed
    return result.ok
  } catch {
    if (!closed && version === pairingVersion) reply.value = l.value.failed
    return false
  }
  finally { busy.value = false }
}
function clearPhoto() { photo.value = undefined; confirmed.value = false }
async function sendChat() {
  if (photo.value && !confirmed.value) return
  if (!message.value.trim() && !photo.value) return
  const succeeded = await call({
    action: 'chat',
    message: message.value.trim() || undefined,
    screenshotId: photo.value?.id,
  })
  if (photo.value) clearPhoto()
  if (succeeded) message.value = ''
}
async function capture() {
  if (busy.value) return
  const version = pairingVersion
  busy.value = true
  clearPhoto()
  try {
    const result = await invoke<CaptureResult>('capture_screen', { display: display.value })
    if (closed || version !== pairingVersion) return
    photo.value = { id: result.id, url: screenshotUrl(result.png) }
    reply.value = ''
  } catch (error) {
    if (!closed && version === pairingVersion && error !== 'capture-cancelled') reply.value = l.value.captureFailed
  }
  finally { busy.value = false }
}
async function refreshLocal() {
  const version = pairingVersion
  await Promise.allSettled([
    invoke<DirectState>('direct_state').then(value => {
      if (!closed && version === pairingVersion) peers.value = value.peers
    }),
    invoke<CaptureDisplay[]>('capture_displays').then(value => { displays.value = value }),
  ])
}
function navigate(next: typeof tabs[number]) {
  tab.value = next
  reply.value = ''
  if (next === 'devices' || next === 'chat') void refreshLocal()
}
function close() { void invoke('hide_window').catch(() => {}) }
function settings() { void invoke('open_companion_window', { target: 'settings' }).catch(() => {}) }
onMounted(async () => {
  await Promise.allSettled([
    listen<DesktopState>('desktop-state', value => {
      if (closed || value.phase !== 'enrolling') return
      pairingVersion += 1
      activityVersion += 1
      state.value = { enabled: false }
      peers.value = []
      target.value = ''
      workflow.value = ''
      message.value = ''
      reply.value = ''
      clearPhoto()
    }),
    listen<PetStatus>('pet-status', value => { activityVersion += 1; state.value = value }),
  ]).then(results => {
    for (const result of results) {
      if (result.status !== 'fulfilled') continue
      if (closed) result.value()
      else subscriptions.push(result.value)
    }
  })
  try {
    const version = activityVersion
    const value = await invoke<PetStatus>('pet_status')
    if (!closed && version === activityVersion) state.value = value
  } catch { /* Connection state remains unavailable. */ }
  if (!closed) await refreshLocal()
})
onUnmounted(() => { closed = true; subscriptions.forEach(stop => stop()) })
</script>

<template>
  <div class="commander-window" @keydown.esc="close">
    <header class="commander-header" data-tauri-drag-region>
      <span class="commander-mark" data-tauri-drag-region aria-hidden="true">✦</span>
      <h1 data-tauri-drag-region>{{ l.commander }}</h1>
      <button type="button" class="companion-icon" :aria-label="l.settings" @click="settings">⚙</button>
      <button type="button" @click="setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')">{{ locale === 'zh-CN' ? 'EN' : '中文' }}</button>
      <button type="button" class="companion-icon" :aria-label="l.close" @click="close">×</button>
    </header>
    <nav class="commander-tabs" :aria-label="l.commander">
      <button v-for="item in tabs" :key="item" type="button" :aria-current="tab === item ? 'page' : undefined" :disabled="busy" @click="navigate(item)">{{ l[item] }}</button>
    </nav>
    <main class="commander-content">
      <p v-if="!state.enabled" class="companion-note" role="status">{{ l.offline }}</p>
      <form v-if="tab === 'chat'" class="companion-form" @submit.prevent="sendChat">
        <label>{{ l.message }}<textarea v-model="message" maxlength="3200" rows="3" :disabled="busy || !state.enabled"></textarea></label>
        <div class="companion-actions">
          <label>{{ l.chooseScreen }}
            <select v-model="display" :disabled="busy">
              <option :value="undefined">{{ l.currentScreen }}</option>
              <option v-for="item in displays" :key="item.id" :value="item.id">{{ item.name || (item.id + 1) }} ({{ item.width }} × {{ item.height }})</option>
            </select>
          </label>
          <button type="button" :disabled="busy" @click="capture">{{ l.takeScreen }}</button>
        </div>
        <figure v-if="photo" class="companion-screenshot">
          <img :src="photo.url" :alt="l.preview">
          <figcaption>
            <button type="button" :disabled="busy" @click="clearPhoto">{{ l.clearPreview }}</button>
            <label class="companion-check"><input v-model="confirmed" type="checkbox" :disabled="busy || !state.enabled"> {{ l.confirmScreenshot }}</label>
          </figcaption>
        </figure>
        <button class="companion-primary" type="submit" :disabled="busy || !state.enabled || (!photo && !message.trim()) || Boolean(photo && !confirmed)">{{ l.send }}</button>
      </form>
      <section v-else-if="tab === 'progress'" class="companion-form">
        <p class="commander-state"><i :class="state.signal?.state || 'idle'"></i>{{ l[state.signal?.state || 'idle'] }}</p>
        <p v-if="state.signal?.title" class="companion-wrap">{{ state.signal.title }}</p>
        <div class="companion-actions">
          <button class="companion-primary" type="button" :disabled="busy || !state.enabled" @click="call({ action: 'status' })">{{ l.status }}</button>
          <button v-if="state.signal?.runId" type="button" :disabled="busy" @click="call({ action: 'status', revision: state.signal?.revision })">{{ l.details }}</button>
        </div>
      </section>
      <form v-else-if="tab === 'devices'" class="companion-form" @submit.prevent="call({ action: 'device', target, message: workflow.trim() })">
        <label>{{ l.device }}<select v-model="target" :disabled="busy">
          <option value="" disabled>{{ l.device }}</option>
          <option v-for="peer in peers" :key="peer.deviceId" :value="peer.deviceId">{{ peer.name }}</option>
        </select></label>
        <label>{{ l.workflowId }}<input v-model="workflow" maxlength="128" :disabled="busy"></label>
        <button class="companion-primary" type="submit" :disabled="!target || !workflow.trim() || busy || !state.enabled">{{ l.runDevice }}</button>
      </form>
      <form v-else class="companion-form" @submit.prevent="call({ action: 'workflow', target: workflow.trim() })">
        <button type="button" :disabled="busy || !state.enabled" @click="call({ action: 'workflow' })">{{ l.workflowList }}</button>
        <label>{{ l.workflowId }}<input v-model="workflow" maxlength="128" :disabled="busy"></label>
        <button class="companion-primary" type="submit" :disabled="!workflow.trim() || busy || !state.enabled">{{ l.startWorkflow }}</button>
      </form>
      <p v-if="reply" class="commander-reply companion-wrap" role="status">{{ reply }}</p>
    </main>
  </div>
</template>
