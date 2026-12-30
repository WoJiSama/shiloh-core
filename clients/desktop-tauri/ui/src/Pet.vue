<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  invoke, listen,
  type DesktopState, type DirectState, type PetPrefs, type UpdateInfo, type UpdateProgress,
} from './bridge'
import {
  bubbleReason, clampPetOpacity, clampPetSize, petAction, useCompanionText,
  type PetCommand, type PetStatus,
} from './companion'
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
const passthrough = ref(false)
const size = ref(72)
const opacity = ref(1)
const skin = ref<string[]>([])
const frame = ref(0)
const muteRevision = ref<number>()
const status = ref('')
const hoverBar = ref(false)
const updateInfo = ref<UpdateInfo | null>(null)
const updateProgress = ref<UpdateProgress | null>(null)
const mutedUpdateVersion = ref('')
const checkingUpdate = ref(false)
const installingUpdate = ref(false)

let timer: ReturnType<typeof setInterval> | undefined
let leaveTimer: ReturnType<typeof setTimeout> | undefined
let dragResetTimer: ReturnType<typeof setTimeout> | undefined
let closed = false
let activityVersion = 0
let pairingVersion = 0
let skinVersion = 0
let pointerStart: { x: number; y: number } | null = null
let dragged = false
let dragging = false
let lastSurface = { expanded: false, hoverBar: false }
const subscriptions: Array<() => void> = []

const signal = computed(() => state.value.signal)
const reason = computed(() => !state.value.enabled || muteRevision.value === signal.value?.revision ? undefined : bubbleReason(signal.value))
const hasUpdate = computed(() => Boolean(updateInfo.value?.available && (updateInfo.value.version ?? 'latest') !== mutedUpdateVersion.value))
const updateBubble = computed(() => Boolean(hasUpdate.value || installingUpdate.value))
const open = computed(() => Boolean(reason.value || menu.value || drop.value || status.value || updateBubble.value))
const isDevice = computed(() => destination.value === 'direct' || destination.value === 'relay')
const badgeState = computed(() => hasUpdate.value ? 'update' : (signal.value?.state ?? 'idle'))
const petStyle = computed(() => ({
  '--pet-size': `${size.value}px`,
  '--pet-opacity': open.value ? '1' : String(opacity.value),
}))
const progressPercent = computed(() => {
  const progress = updateProgress.value
  if (!progress) return undefined
  if (progress.stage === 'installing' || progress.stage === 'restarting') return 100
  if (progress.total && progress.total > 0) {
    return Math.min(100, Math.max(0, Math.round((progress.downloaded / progress.total) * 100)))
  }
  return undefined
})
const progressLabel = computed(() => {
  const stage = updateProgress.value?.stage
  if (stage === 'restarting') return l.value.restartingUpdate
  if (stage === 'installing') return l.value.installingUpdate
  const percent = progressPercent.value
  return percent !== undefined ? `${l.value.downloadingUpdate} ${percent}%` : l.value.downloadingUpdate
})

function applyPrefs(raw: unknown) {
  if (!raw || typeof raw !== 'object') return
  const prefs = raw as Partial<PetPrefs>
  if (typeof prefs.size === 'number') size.value = clampPetSize(prefs.size, size.value)
  if (typeof prefs.opacity === 'number') opacity.value = clampPetOpacity(prefs.opacity, opacity.value)
  if (typeof prefs.orb === 'boolean') orb.value = prefs.orb
  if (typeof prefs.docked === 'boolean') docked.value = prefs.docked
  if (typeof prefs.passthrough === 'boolean') passthrough.value = prefs.passthrough
}

async function savePrefs(patch: Partial<Pick<PetPrefs, 'size' | 'opacity' | 'orb' | 'docked' | 'passthrough'>>) {
  try {
    const next = await invoke<PetPrefs>('set_pet_prefs', { prefs: patch })
    applyPrefs(next)
  } catch { /* Local companion state remains active. */ }
}

function clearHoverTimer() {
  if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = undefined }
}

function onStageEnter() {
  clearHoverTimer()
  if (!open.value && !dragging && !passthrough.value) hoverBar.value = true
}

function onStageLeave() {
  clearHoverTimer()
  leaveTimer = setTimeout(() => {
    leaveTimer = undefined
    hoverBar.value = false
  }, 180)
}

watch([open, hoverBar], async ([isOpen, isHover]) => {
  const nextExpanded = isOpen
  const nextHoverBar = isOpen ? false : isHover
  if (isOpen && hoverBar.value) hoverBar.value = false
  if (nextExpanded === lastSurface.expanded && nextHoverBar === lastSurface.hoverBar) return
  const wasExpanded = lastSurface.expanded
  lastSurface = { expanded: nextExpanded, hoverBar: nextHoverBar }
  try {
    if (nextExpanded) {
      await invoke('pet_surface', { expanded: true })
    } else {
      await invoke('pet_surface', { expanded: false, hoverBar: nextHoverBar })
      if (wasExpanded && docked.value) await invoke('pet_dock', { docked: true })
    }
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

function onAvatarPointerDown(event: PointerEvent) {
  if (event.button !== 0 || open.value) return
  if (dragResetTimer) { clearTimeout(dragResetTimer); dragResetTimer = undefined }
  pointerStart = { x: event.clientX, y: event.clientY }
  dragged = false
  dragging = false
}

async function onAvatarPointerMove(event: PointerEvent) {
  if (!pointerStart || dragging || open.value) return
  if (Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) < 5) return
  dragged = true
  dragging = true
  pointerStart = null
  clearHoverTimer()
  hoverBar.value = false
  try { await invoke('pet_start_drag') } catch { /* ignore */ }
  try { await invoke('pet_save_position') } catch { /* ignore */ }
  dragging = false
  if (dragResetTimer) clearTimeout(dragResetTimer)
  dragResetTimer = setTimeout(() => { dragged = false; dragResetTimer = undefined }, 250)
}

function onAvatarPointerUp() {
  if (dragging) {
    dragging = false
    void invoke('pet_save_position').catch(() => {})
  }
  pointerStart = null
}

function onWindowBlur() {
  if (dragging) {
    dragging = false
    void invoke('pet_save_position').catch(() => {})
  }
  pointerStart = null
}

function onAvatarClick() {
  if (dragged) {
    dragged = false
    return
  }
  menu.value = !menu.value
}

function onAvatarDblClick() {
  dragged = false
  menu.value = false
  void targetWindow('commander')
}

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
    void invoke('pet_save_skin', { frames: images }).catch(() => {})
    void savePrefs({ orb: false })
  } catch { if (version === skinVersion) status.value = l.value.skinFailed }
}

function resetSkin() {
  skinVersion += 1
  skin.value = []
  menu.value = false
  void invoke('pet_clear_skin').catch(() => {})
}

function toggleOrb() {
  orb.value = !orb.value
  menu.value = false
  void savePrefs({ orb: orb.value })
}

function onSizeInput(event: Event) {
  const value = Number((event.currentTarget as HTMLInputElement).value)
  size.value = clampPetSize(value, size.value)
}

function onSizeCommit(event: Event) {
  const value = clampPetSize(Number((event.currentTarget as HTMLInputElement).value), size.value)
  size.value = value
  void savePrefs({ size: value })
}

function onOpacityInput(event: Event) {
  const percent = Number((event.currentTarget as HTMLInputElement).value)
  opacity.value = clampPetOpacity(percent / 100, opacity.value)
}

function onOpacityCommit(event: Event) {
  const value = clampPetOpacity(Number((event.currentTarget as HTMLInputElement).value) / 100, opacity.value)
  opacity.value = value
  void savePrefs({ opacity: value })
}

async function togglePassthrough() {
  const next = !passthrough.value
  try {
    const applied = await invoke<boolean>('pet_set_passthrough', { enabled: next })
    passthrough.value = typeof applied === 'boolean' ? applied : next
    menu.value = false
    clearHoverTimer()
    hoverBar.value = false
  } catch { status.value = l.value.failed }
}

async function checkUpdate() {
  if (checkingUpdate.value) return
  checkingUpdate.value = true
  status.value = ''
  try {
    const info = await invoke<UpdateInfo>('check_update')
    if (closed) return
    if (info && typeof info === 'object' && info.available) {
      updateInfo.value = info
      mutedUpdateVersion.value = ''
      menu.value = false
    } else {
      updateInfo.value = info && typeof info === 'object' ? info : null
      menu.value = false
      status.value = l.value.upToDate
    }
  } catch {
    menu.value = false
    status.value = l.value.updateFailed
  } finally {
    checkingUpdate.value = false
  }
}

async function installUpdate() {
  if (installingUpdate.value) return
  installingUpdate.value = true
  status.value = ''
  try {
    await invoke('install_update')
  } catch {
    installingUpdate.value = false
    updateProgress.value = null
    status.value = l.value.updateFailed
  }
}

function muteUpdate() {
  if (installingUpdate.value) return
  mutedUpdateVersion.value = updateInfo.value?.version ?? 'latest'
  status.value = ''
}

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
  if (!installingUpdate.value && hasUpdate.value) mutedUpdateVersion.value = updateInfo.value?.version ?? 'latest'
  menu.value = false
  status.value = ''
  clearDrop()
}

async function dock() {
  try {
    const next = !docked.value
    dismiss()
    clearHoverTimer()
    hoverBar.value = false
    await invoke('pet_dock', { docked: next })
    docked.value = next
    void savePrefs({ docked: next })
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
  window.addEventListener('blur', onWindowBlur)
  await Promise.allSettled([
    subscribe<DesktopState>('desktop-state', value => {
      if (closed || (value.phase !== 'enrolling' && value.phase !== 'unenrolled')) return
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
    subscribe<PetPrefs>('pet-prefs', value => { applyPrefs(value) }),
    subscribe<UpdateInfo>('update-available', value => {
      if (!value || typeof value !== 'object') return
      if (value.available && value.version && value.version !== mutedUpdateVersion.value) {
        mutedUpdateVersion.value = ''
      }
      updateInfo.value = value
    }),
    subscribe<UpdateProgress>('update-progress', value => {
      if (!value || typeof value !== 'object') return
      updateProgress.value = value
      installingUpdate.value = true
    }),
  ])
  const version = activityVersion
  const initialSkinVersion = skinVersion
  await Promise.allSettled([
    invoke<PetStatus>('pet_status').then(value => {
      if (!closed && version === activityVersion && value && typeof value === 'object') state.value = value
    }),
    invoke<PetPrefs>('pet_prefs').then(value => {
      if (!closed) applyPrefs(value)
    }),
    invoke<string[]>('pet_load_skin').then(frames => {
      if (!closed && skinVersion === initialSkinVersion && Array.isArray(frames) && frames.length &&
        frames.every(item => typeof item === 'string' && item.startsWith('data:image/'))) {
        skin.value = frames
      }
    }),
  ])
})

onUnmounted(() => {
  closed = true
  window.removeEventListener('blur', onWindowBlur)
  subscriptions.forEach(stop => stop())
  if (timer) clearInterval(timer)
  clearHoverTimer()
  if (dragResetTimer) clearTimeout(dragResetTimer)
})
</script>

<template>
  <section
    class="pet-window"
    :class="{ expanded: open, 'has-hover-bar': !open && hoverBar, passthrough }"
    :style="petStyle"
    @keydown.esc="dismiss"
  >
    <div
      class="pet-stage"
      :class="{ expanded: open }"
      @mouseenter="onStageEnter"
      @mouseleave="onStageLeave"
    >
      <div v-if="!open && hoverBar" class="pet-hover-bar" role="toolbar" :aria-label="l.commander">
        <button type="button" class="pet-pill-btn" data-testid="pill-commander" :title="l.open" :aria-label="l.open" @click.stop="targetWindow('commander')">✦</button>
        <button type="button" class="pet-pill-btn" data-testid="pill-settings" :title="l.settings" :aria-label="l.settings" @click.stop="targetWindow('settings')">⚙</button>
        <button type="button" class="pet-pill-btn" data-testid="pill-dock" :title="docked ? l.undock : l.dock" :aria-label="docked ? l.undock : l.dock" @click.stop="dock">◧</button>
        <button type="button" class="pet-pill-btn" data-testid="pill-passthrough" :title="passthrough ? l.passthroughOff : l.passthrough" :aria-label="passthrough ? l.passthroughOff : l.passthrough" @click.stop="togglePassthrough">◎</button>
      </div>
      <div class="pet-head">
        <div class="pet-avatar-wrap">
          <button
            type="button"
            class="pet-avatar"
            :class="[{ orb }, signal?.state ?? 'idle']"
            :aria-label="l.companion + ' · ' + l[signal?.state ?? 'idle']"
            :title="l[signal?.state ?? 'idle'] + ' · ' + l.dragHint"
            @pointerdown="onAvatarPointerDown"
            @pointermove="onAvatarPointerMove"
            @pointerup="onAvatarPointerUp"
            @pointercancel="onAvatarPointerUp"
            @click="onAvatarClick"
            @dblclick.prevent="onAvatarDblClick"
            @contextmenu.prevent="menu = !menu"
          >
            <img v-if="!orb && skin.length" :src="skin[frame]" alt="">
            <span v-else-if="orb" aria-hidden="true">✦</span>
            <span v-else class="companion-face" aria-hidden="true"><i></i><i></i><b></b></span>
          </button>
          <span class="pet-badge" :class="badgeState" aria-hidden="true"></span>
        </div>
        <div v-if="open" class="pet-handle" data-tauri-drag-region :title="l.companion"></div>
        <button v-if="open" class="companion-icon" type="button" :aria-label="l.close" @click="dismiss">×</button>
      </div>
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
        <button type="button" data-testid="pet-toggle-orb" @click="toggleOrb">{{ orb ? l.pet : l.orb }}</button>
        <button type="button" data-testid="pet-toggle-dock" @click="dock">{{ docked ? l.undock : l.dock }}</button>
        <button type="button" data-testid="pet-toggle-passthrough" @click="togglePassthrough">{{ passthrough ? l.passthroughOff : l.passthrough }}</button>
        <p class="pet-hint">{{ l.passthroughHint }}</p>
        <label class="pet-slider">
          <span class="pet-slider-head"><span>{{ l.petSize }}</span><em>{{ size }}px</em></span>
          <input type="range" min="48" max="144" step="4" :value="size" data-testid="pet-size-slider" @input="onSizeInput" @change="onSizeCommit">
        </label>
        <label class="pet-slider">
          <span class="pet-slider-head"><span>{{ l.petOpacity }}</span><em>{{ Math.round(opacity * 100) }}%</em></span>
          <input type="range" min="35" max="100" step="5" :value="Math.round(opacity * 100)" data-testid="pet-opacity-slider" @input="onOpacityInput" @change="onOpacityCommit">
        </label>
        <label class="companion-file">{{ l.skin }}<input type="file" accept=".png,.gif,image/png,image/gif" multiple @change="importSkin"></label>
        <button v-if="skin.length" type="button" data-testid="pet-reset-skin" @click="resetSkin">{{ l.resetSkin }}</button>
        <button type="button" data-testid="pet-check-update" :disabled="checkingUpdate" @click="checkUpdate">{{ checkingUpdate ? l.checkingUpdate : l.checkUpdate }}</button>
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
      <template v-else-if="updateBubble">
        <strong data-testid="pet-update-title">{{ l.updateAvailable }}<template v-if="updateInfo?.version"> v{{ updateInfo.version }}</template></strong>
        <p v-if="updateInfo?.notes" class="companion-wrap pet-update-notes">{{ updateInfo.notes }}</p>
        <div v-if="installingUpdate || updateProgress" class="pet-progress-box">
          <p class="pet-hint">{{ progressLabel }}</p>
          <div class="pet-progress-track" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
            <span class="pet-progress-fill" :class="{ indeterminate: progressPercent === undefined }" :style="{ width: (progressPercent ?? 40) + '%' }"></span>
          </div>
        </div>
        <div class="companion-actions">
          <button type="button" class="companion-primary" data-testid="pet-install-update" :disabled="installingUpdate" @click="installUpdate">{{ l.installUpdate }}</button>
          <button type="button" data-testid="pet-later-update" :disabled="installingUpdate" @click="muteUpdate">{{ l.later }}</button>
        </div>
      </template>
      <p v-if="status" class="companion-wrap" role="status">{{ status }}</p>
    </div>
  </section>
</template>
