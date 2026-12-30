<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { invoke, listen, type DesktopState, type DirectState } from './bridge'
import { bubbleReason, petAction, useCompanionText, type PetCommand, type PetStatus } from './companion'
import { loadVisualSkin } from './companionSkin'

const { labels: l } = useCompanionText()
interface Drop { id: string; name: string; bytes: number }
const state = ref<PetStatus>({ enabled: false })
const drop = ref<Drop>()
const choices = ref<DirectState['peers']>([])
const destination = ref<'direct' | 'relay' | 'chat' | 'draft' | ''>('')
const peer = ref('')
const confirmed = ref(false)
const busy = ref(false)
const menu = ref(false)
const docked = ref(false)
const orb = ref(false)
const skin = ref<string[]>([])
const frame = ref(0)
const muteRevision = ref<number>()
const status = ref('')
let timer: ReturnType<typeof setInterval> | undefined
let closed = false
let activityVersion = 0
let pairingVersion = 0
let skinVersion = 0
const subscriptions: Array<() => void> = []
const signal = computed(() => state.value.signal)
const reason = computed(() => !state.value.enabled || muteRevision.value === signal.value?.revision ? undefined : bubbleReason(signal.value))
const open = computed(() => Boolean(reason.value || menu.value || drop.value || status.value))
const isDevice = computed(() => destination.value === 'direct' || destination.value === 'relay')

watch(open, async value => {
  try {
    await invoke('pet_surface', { expanded: value })
    if (!value && docked.value) await invoke('pet_dock', { docked: true })
  } catch { /* The companion still works in its existing window. */ }
})
watch([destination, peer], () => { confirmed.value = false })
watch(skin, images => {
  if (timer) clearInterval(timer)
  frame.value = 0
  if (images.length > 1 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    timer = setInterval(() => { frame.value = (frame.value + 1) % images.length }, 125)
  }
})

async function importSkin(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const files = Array.from(input.files ?? []).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  input.value = ''
  const version = ++skinVersion
  if (!files.length) return
  try {
    const images = await loadVisualSkin(files)
    if (closed || version !== skinVersion) return
    skin.value = images
    orb.value = false
    menu.value = false
  } catch { if (version === skinVersion) status.value = l.value.skinFailed }
}
function resetSkin() { skinVersion += 1; skin.value = []; menu.value = false }
async function targetWindow(target: string) {
  try { await invoke('open_companion_window', { target }); menu.value = false }
  catch { status.value = l.value.failed }
}
function clearDrop() {
  if (drop.value) void invoke('companion_discard_drop', { id: drop.value.id }).catch(() => {})
  drop.value = undefined
  destination.value = ''
  peer.value = ''
  confirmed.value = false
}
function dismiss() {
  if (signal.value) muteRevision.value = signal.value.revision
  menu.value = false
  status.value = ''
  clearDrop()
}
async function dock() {
  try {
    const next = !docked.value
    dismiss()
    await invoke('pet_dock', { docked: next })
    docked.value = next
  } catch { status.value = l.value.failed }
}
async function hide() { dismiss(); await invoke('hide_window').catch(() => {}) }
async function act(action: PetCommand['action']) {
  if (busy.value || !signal.value) return
  const version = pairingVersion
  busy.value = true
  const revision = signal.value.revision
  try {
    const reply = await petAction({ action, revision })
    if (closed || version !== pairingVersion) return
    if (reply.ok && action !== 'status') muteRevision.value = revision
    status.value = reply.ok ? reply.message : l.value.failed
  } catch { if (!closed && version === pairingVersion) status.value = l.value.failed }
  finally { busy.value = false }
}
async function sendDrop() {
  if (!drop.value || !destination.value || !confirmed.value || busy.value || (isDevice.value && !peer.value)) return
  const id = drop.value.id
  const version = pairingVersion
  busy.value = true
  try {
    if (destination.value === 'direct' || destination.value === 'relay') {
      await invoke('companion_send_drop', { id, target: peer.value, relay: destination.value === 'relay' })
      if (!closed && version === pairingVersion) status.value = l.value.sendSuccess
    } else {
      const reply = await petAction({ action: destination.value, dropId: id })
      if (!closed && version === pairingVersion) status.value = reply.ok ? (reply.message || l.value.sendSuccess) : l.value.failed
    }
  } catch { if (!closed && version === pairingVersion) status.value = l.value.failed }
  finally { if (drop.value?.id === id) clearDrop(); busy.value = false }
}
async function subscribe<T>(name: string, fn: (payload: T) => void) {
  const stop = await listen(name, fn)
  if (closed) stop()
  else subscriptions.push(stop)
}
onMounted(async () => {
  await Promise.allSettled([
    subscribe<DesktopState>('desktop-state', value => {
      if (closed || value.phase !== 'enrolling') return
      pairingVersion += 1
      activityVersion += 1
      state.value = { enabled: false }
      muteRevision.value = undefined
      choices.value = []
      status.value = ''
      clearDrop()
    }),
    subscribe<PetStatus>('pet-status', value => { activityVersion += 1; state.value = value }),
    subscribe<{ Ok?: Drop; Err?: string }>('companion-drop', value => {
      clearDrop()
      menu.value = false
      status.value = value.Err ? l.value.dropFailed : ''
      drop.value = value.Ok
      const version = pairingVersion
      if (value.Ok) void invoke<DirectState>('direct_state').then(value => {
        if (!closed && version === pairingVersion) choices.value = value.peers
      }).catch(() => { if (!closed && version === pairingVersion) choices.value = [] })
    }),
  ])
  const version = activityVersion
  try {
    const value = await invoke<PetStatus>('pet_status')
    if (!closed && version === activityVersion) state.value = value
  } catch { /* Local companion controls remain available. */ }
})
onUnmounted(() => {
  closed = true
  subscriptions.forEach(stop => stop())
  if (timer) clearInterval(timer)
})
</script>

<template>
  <section class="pet-window" :class="{ expanded: open }" @keydown.esc="dismiss">
    <div class="pet-head">
      <button type="button" class="pet-avatar" :class="[{ orb }, signal?.state ?? 'idle']"
        :aria-label="l.companion + ' · ' + l[signal?.state ?? 'idle']" :title="l[signal?.state ?? 'idle']"
        @click="menu = !menu" @contextmenu.prevent="menu = !menu">
        <img v-if="!orb && skin.length" :src="skin[frame]" alt="">
        <span v-else-if="orb" aria-hidden="true">✦</span>
        <span v-else class="companion-face" aria-hidden="true"><i></i><i></i><b></b></span>
      </button>
      <div class="pet-handle" data-tauri-drag-region :title="l.companion"></div>
      <button v-if="open" class="companion-icon" type="button" :aria-label="l.close" @click="dismiss">×</button>
    </div>
    <div v-if="open" class="pet-content">
      <template v-if="drop">
        <strong>{{ l.drop }}</strong>
        <p class="companion-wrap">{{ drop.name }} · {{ Math.ceil(drop.bytes / 1024) }} KB</p>
        <label>{{ l.selectDestination }}
          <select v-model="destination">
            <option value="" disabled>{{ l.selectDestination }}</option>
            <option value="direct">{{ l.direct }}</option><option value="relay">{{ l.relay }}</option>
            <option value="chat" :disabled="!state.enabled">{{ l.role }}</option>
            <option value="draft" :disabled="!state.enabled">{{ l.taskBook }}</option>
          </select>
        </label>
        <label v-if="isDevice">{{ l.device }}<select v-model="peer">
          <option value="" disabled>{{ l.device }}</option>
          <option v-for="device in choices" :key="device.deviceId" :value="device.deviceId">{{ device.name }}</option>
        </select></label>
        <p v-if="destination === 'direct'">{{ l.routeHint }}</p>
        <p v-if="destination === 'draft'">{{ l.draftHint }}</p>
        <label v-if="destination" class="companion-check"><input v-model="confirmed" type="checkbox"> {{ l.confirmShare }}</label>
        <button type="button" class="companion-primary" :disabled="!confirmed || busy || (isDevice && !peer)" @click="sendDrop">{{ l.confirmSend }}</button>
      </template>
      <template v-else-if="menu">
        <button type="button" @click="targetWindow('commander')">{{ l.open }}</button>
        <button type="button" @click="targetWindow('settings')">{{ l.settings }}</button>
        <button type="button" @click="orb = !orb; menu = false">{{ orb ? l.pet : l.orb }}</button>
        <button type="button" @click="dock">{{ docked ? l.undock : l.dock }}</button>
        <label class="companion-file">{{ l.skin }}<input type="file" accept=".png,.gif,image/png,image/gif" multiple @change="importSkin"></label>
        <button v-if="skin.length" type="button" @click="resetSkin">{{ l.resetSkin }}</button>
        <button type="button" @click="hide">{{ l.hide }}</button>
      </template>
      <template v-else-if="reason">
        <strong>{{ l[reason] }}</strong>
        <p v-if="signal?.title" class="companion-wrap">{{ signal.title }}</p>
        <div class="companion-actions">
          <button v-if="reason === 'approval'" class="companion-primary" type="button" :disabled="busy" @click="act('approve')">{{ l.approve }}</button>
          <button v-if="reason === 'approval'" type="button" :disabled="busy" @click="act('reject')">{{ l.reject }}</button>
          <button v-if="reason === 'loop'" class="companion-primary" type="button" :disabled="busy" @click="act('add_round')">{{ l.addRound }}</button>
          <button type="button" :disabled="busy" @click="act('status')">{{ l.details }}</button>
        </div>
      </template>
      <p v-if="status" class="companion-wrap" role="status">{{ status }}</p>
    </div>
  </section>
</template>
