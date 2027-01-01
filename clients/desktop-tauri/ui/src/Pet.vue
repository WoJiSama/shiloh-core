<script lang="ts">
let nextStarId = 0
</script>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useUiPreferences } from '../../../../packages/console/src/shared-ui/index'
import {
  invoke, listen,
  type DesktopState, type DirectState, type PetPrefs, type UpdateInfo, type UpdateProgress,
} from './bridge'
import {
  bubbleReason, clampPetOpacity, clampPetSize, petAction, petErrorText, petReplyText, readSelectedSkinAccent, useCompanionText, usePetRequest,
  type PetCommand, type PetStatus,
} from './companion'
import { loadVisualSkin } from './companionSkin'

const { theme, setTheme, setLocale } = useUiPreferences()
const { labels: l, locale } = useCompanionText()
const skinAccent = ref(readSelectedSkinAccent())
const starId = `pet-star-${++nextStarId}`
interface Drop { id: string; name: string; bytes: number }

const state = ref<PetStatus>({ enabled: false })
const drop = ref<Drop>()
const choices = ref<DirectState['peers']>([])
const destination = ref<'direct' | 'relay' | 'chat' | 'draft' | ''>('')
const peer = ref('')
const confirmed = ref(false)
const busy = ref(false)
const dropRequest = usePetRequest()
const { pending: waitingForDrop, elapsed: dropElapsed } = dropRequest
const menu = ref(false)
const docked = ref(false)
const dockSide = ref<'left' | 'right' | undefined>(undefined)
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
let lastExpanded = false
const subscriptions: Array<() => void> = []

const signal = computed(() => state.value.signal)
const pendingAlertReason = computed(() => state.value.enabled ? bubbleReason(signal.value) : undefined)
const showPendingAlertEntry = computed(() => Boolean(pendingAlertReason.value))
const pendingAlertLabel = computed(() => {
  const base = pendingAlertReason.value === 'approval' ? l.value.viewPendingApproval : l.value.viewPendingAlert
  const title = signal.value?.title?.trim()
  if (!title) return base
  return locale.value === 'zh-CN' ? `${base}（${title}）` : `${base} (${title})`
})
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
  if (prefs.dockSide === 'left' || prefs.dockSide === 'right') dockSide.value = prefs.dockSide
  else if (prefs.docked === false) dockSide.value = undefined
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

function onStageFocusOut(event: FocusEvent) {
  const currentTarget = event.currentTarget as HTMLElement | null
  const nextTarget = event.relatedTarget as Node | null
  if (currentTarget && nextTarget && currentTarget.contains(nextTarget)) return
  onStageLeave()
}

watch(open, async (isOpen) => {
  if (isOpen && hoverBar.value) hoverBar.value = false
  if (isOpen === lastExpanded) return
  const wasExpanded = lastExpanded
  lastExpanded = isOpen
  try {
    await invoke('pet_surface', { expanded: isOpen })
    if (!isOpen && wasExpanded && docked.value) await invoke('pet_dock', { docked: true })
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

function onStorage(event: StorageEvent) {
  if (event.key === 'shiloh-ui-theme' && (event.newValue === 'light' || event.newValue === 'dark')) {
    setTheme(event.newValue)
  } else if (event.key === 'shiloh-ui-locale' && (event.newValue === 'zh-CN' || event.newValue === 'en-US')) {
    setLocale(event.newValue)
  } else if (event.key === 'shiloh.desktop.skin' || event.key === 'shiloh.desktop.custom') {
    skinAccent.value = readSelectedSkinAccent()
  }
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

async function resetPosition() {
  try {
    const next = await invoke<PetPrefs>('pet_reset_position')
    docked.value = false
    dockSide.value = undefined
    passthrough.value = false
    applyPrefs(next)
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
  dropRequest.reset()
  if (drop.value) void invoke('companion_discard_drop', { id: drop.value.id }).catch(() => {})
  drop.value = undefined
  destination.value = ''
  peer.value = ''
  confirmed.value = false
}

function reopenAlert() {
  muteRevision.value = undefined
  menu.value = false
  status.value = ''
  clearDrop()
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
    const prefs = await invoke<PetPrefs | void>('pet_dock', { docked: next })
    docked.value = next
    if (!next) dockSide.value = undefined
    if (prefs && typeof prefs === 'object') applyPrefs(prefs)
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
    status.value = petReplyText(reply, l.value)
  } catch (error) { if (!closed && version === pairingVersion) status.value = petErrorText(error, l.value) }
  finally { busy.value = false }
}

async function sendDrop() {
  if (!drop.value || !destination.value || !confirmed.value || busy.value || (isDevice.value && !peer.value)) return
  const id = drop.value.id
  const version = pairingVersion
  const destinationAtSend = destination.value
  busy.value = true
  status.value = ''
  let clearAfter = isDevice.value
  try {
    if (destinationAtSend === 'direct' || destinationAtSend === 'relay') {
      await invoke('companion_send_drop', { id, target: peer.value, relay: destinationAtSend === 'relay' })
      if (!closed && version === pairingVersion) status.value = l.value.sendSuccess
    } else {
      const reply = await dropRequest.run({ action: destinationAtSend, dropId: id })
      clearAfter = reply.ok
      if (!closed && version === pairingVersion && drop.value?.id === id) status.value = petReplyText(reply, l.value) || l.value.sendSuccess
    }
  } catch (error) {
    if (!closed && version === pairingVersion && drop.value?.id === id) status.value = petErrorText(error, l.value)
  } finally {
    if (clearAfter && drop.value?.id === id) clearDrop()
    busy.value = false
  }
}

async function subscribe<T>(name: string, fn: (payload: T) => void) {
  const stop = await listen(name, fn)
  if (closed) stop()
  else subscriptions.push(stop)
}

onMounted(async () => {
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('storage', onStorage)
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
  dropRequest.reset()
  closed = true
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('storage', onStorage)
  subscriptions.forEach(stop => stop())
  if (timer) clearInterval(timer)
  clearHoverTimer()
  if (dragResetTimer) clearTimeout(dragResetTimer)
})
</script>

<template>
  <section
    class="pet-window"
    :data-theme="theme"
    :data-accent="skinAccent"
    :class="{
      expanded: open,
      'has-hover-bar': !open && hoverBar,
      passthrough,
      docked: !open && docked,
      'dock-left': !open && docked && dockSide === 'left',
      'dock-right': !open && docked && dockSide === 'right',
    }"
    :style="petStyle"
    @keydown.esc="dismiss"
  >
    <div
      class="pet-stage"
      :class="{ expanded: open }"
      @mouseenter="onStageEnter"
      @mouseleave="onStageLeave"
      @focusin="onStageEnter"
      @focusout="onStageFocusOut"
    >
      <div
        v-if="!open"
        class="pet-hover-bar"
        :class="{ visible: hoverBar }"
        role="toolbar"
        :aria-label="l.commander"
        :aria-hidden="!hoverBar"
      >
        <button
          type="button"
          class="pet-pill-btn"
          data-testid="pill-commander"
          :tabindex="hoverBar ? 0 : -1"
          :title="l.open"
          :aria-label="l.open"
          @click.stop="targetWindow('commander')"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 4.5A2.5 2.5 0 0 1 5.5 2h5A2.5 2.5 0 0 1 13 4.5v4A2.5 2.5 0 0 1 10.5 11H7l-3 2.5V11A2.5 2.5 0 0 1 3 8.5v-4Z" />
            <path d="M6 6.5h4" />
          </svg>
        </button>
        <button
          type="button"
          class="pet-pill-btn"
          data-testid="pill-settings"
          :tabindex="hoverBar ? 0 : -1"
          :title="l.settings"
          :aria-label="l.settings"
          @click.stop="targetWindow('settings')"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 4.5h6.5m3.5 0h1M2.5 11.5h2m3.5 0h5.5" />
            <circle cx="10.75" cy="4.5" r="1.5" />
            <circle cx="6.25" cy="11.5" r="1.5" />
          </svg>
        </button>
        <button
          type="button"
          class="pet-pill-btn"
          :class="{ active: docked }"
          data-testid="pill-dock"
          :tabindex="hoverBar ? 0 : -1"
          :title="docked ? l.undock : l.dock"
          :aria-label="docked ? l.undock : l.dock"
          @click.stop="dock"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="2" />
            <path d="M10 2.5v11" />
          </svg>
        </button>
        <button
          type="button"
          class="pet-pill-btn"
          :class="{ active: passthrough }"
          data-testid="pill-passthrough"
          :tabindex="hoverBar ? 0 : -1"
          :title="passthrough ? l.passthroughOff : l.passthrough"
          :aria-label="passthrough ? l.passthroughOff : l.passthrough"
          @click.stop="togglePassthrough"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="5.5" stroke-dasharray="2.4 2.4" />
            <circle cx="8" cy="8" r="1.8" />
          </svg>
        </button>
      </div>
      <div class="pet-head">
        <div class="pet-avatar-wrap">
          <button
            type="button"
            class="pet-avatar"
            :class="[{ orb, 'has-skin': !orb && skin.length > 0 }, badgeState]"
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
            <svg
              v-else-if="orb"
              class="pet-orb-svg"
              viewBox="0 0 96 96"
              fill="none"
              aria-hidden="true"
            >
              <defs>
                <radialGradient :id="`${starId}-orb-aura`" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" style="stop-color: var(--pet-aura-core)" />
                  <stop offset="60%" style="stop-color: var(--pet-aura-mid)" />
                  <stop offset="100%" style="stop-color: transparent" />
                </radialGradient>
                <radialGradient :id="`${starId}-orb-glass`" cx="35%" cy="26%" r="74%">
                  <stop offset="0%" style="stop-color: var(--pet-orb-hi)" />
                  <stop offset="56%" style="stop-color: var(--pet-orb-mid)" />
                  <stop offset="100%" style="stop-color: var(--pet-orb-lo)" />
                </radialGradient>
                <linearGradient :id="`${starId}-orb-rim`" x1="18" y1="14" x2="78" y2="82" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style="stop-color: var(--pet-orb-rim-hi)" />
                  <stop offset="55%" style="stop-color: var(--pet-orb-rim-mid)" />
                  <stop offset="100%" style="stop-color: var(--pet-orb-rim-lo)" />
                </linearGradient>
                <linearGradient :id="`${starId}-orb-jewel`" x1="36" y1="28" x2="60" y2="68" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style="stop-color: var(--pet-star-top)" />
                  <stop offset="50%" style="stop-color: var(--pet-star-mid)" />
                  <stop offset="100%" style="stop-color: var(--pet-star-bot)" />
                </linearGradient>
                <linearGradient :id="`${starId}-orb-ring`" x1="22" y1="48" x2="74" y2="48" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style="stop-color: var(--pet-orbit-a)" />
                  <stop offset="55%" style="stop-color: var(--pet-orbit-b)" />
                  <stop offset="100%" style="stop-color: var(--pet-orbit-c)" />
                </linearGradient>
                <clipPath :id="`${starId}-orb-back`"><rect x="0" y="0" width="96" height="48" /></clipPath>
                <clipPath :id="`${starId}-orb-front`"><rect x="0" y="48" width="96" height="48" /></clipPath>
              </defs>
              <circle class="pet-star-aura" cx="48" cy="48" r="44" :fill="`url(#${starId}-orb-aura)`" />
              <circle class="pet-star-orb" cx="48" cy="48" r="32" :fill="`url(#${starId}-orb-glass)`" :stroke="`url(#${starId}-orb-rim)`" stroke-width="1.35" />
              <path d="M 27 39 A 23 23 0 0 1 56 20" stroke="white" stroke-opacity="0.34" stroke-width="1.8" stroke-linecap="round" />
              <g class="pet-star-orbit pet-star-orbit-back">
                <ellipse cx="48" cy="48" rx="24.5" ry="8.8" :stroke="`url(#${starId}-orb-ring)`" stroke-width="1.8" :clip-path="`url(#${starId}-orb-back)`" />
              </g>
              <path
                class="pet-star-core"
                d="M 48 28 C 48 40, 51.5 48, 63 48 C 51.5 48, 48 56, 48 68 C 48 56, 44.5 48, 33 48 C 44.5 48, 48 40, 48 28 Z"
                :fill="`url(#${starId}-orb-jewel)`"
              />
              <g class="pet-star-orbit pet-star-orbit-front">
                <ellipse cx="48" cy="48" rx="24.5" ry="8.8" :stroke="`url(#${starId}-orb-ring)`" stroke-width="1.8" :clip-path="`url(#${starId}-orb-front)`" />
                <circle cx="69.6" cy="52.1" r="3.1" :fill="'var(--pet-node-gold)'" />
                <circle cx="26.0" cy="51.8" r="2.2" :fill="'var(--pet-node-star)'" />
              </g>
            </svg>
            <svg
              v-else
              class="pet-star-svg"
              viewBox="0 0 96 96"
              fill="none"
              aria-hidden="true"
            >
              <defs>
                <radialGradient :id="`${starId}-aura`" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" style="stop-color: var(--pet-aura-core)" />
                  <stop offset="58%" style="stop-color: var(--pet-aura-mid)" />
                  <stop offset="100%" style="stop-color: transparent" />
                </radialGradient>
                <radialGradient :id="`${starId}-glass`" cx="34%" cy="24%" r="82%">
                  <stop offset="0%" style="stop-color: var(--pet-orb-hi)" />
                  <stop offset="54%" style="stop-color: var(--pet-orb-mid)" />
                  <stop offset="100%" style="stop-color: var(--pet-orb-lo)" />
                </radialGradient>
                <linearGradient :id="`${starId}-rim`" x1="18" y1="14" x2="78" y2="82" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style="stop-color: var(--pet-orb-rim-hi)" />
                  <stop offset="55%" style="stop-color: var(--pet-orb-rim-mid)" />
                  <stop offset="100%" style="stop-color: var(--pet-orb-rim-lo)" />
                </linearGradient>
                <linearGradient :id="`${starId}-sheen`" x1="42" y1="15" x2="42" y2="39" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stop-color="#ffffff" stop-opacity="0.22" />
                  <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
                </linearGradient>
                <linearGradient :id="`${starId}-star`" x1="34" y1="18" x2="62" y2="78" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style="stop-color: var(--pet-star-top)" />
                  <stop offset="48%" style="stop-color: var(--pet-star-mid)" />
                  <stop offset="100%" style="stop-color: var(--pet-star-bot)" />
                </linearGradient>
                <linearGradient :id="`${starId}-orbit`" x1="48" y1="36" x2="48" y2="60" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style="stop-color: var(--pet-orbit-a)" />
                  <stop offset="58%" style="stop-color: var(--pet-orbit-b)" />
                  <stop offset="100%" style="stop-color: var(--pet-orbit-c)" />
                </linearGradient>
                <clipPath :id="`${starId}-back`"><rect x="0" y="0" width="96" height="48" /></clipPath>
                <clipPath :id="`${starId}-front`"><rect x="0" y="48" width="96" height="48" /></clipPath>
              </defs>
              <circle class="pet-star-aura" cx="48" cy="48" r="45" :fill="`url(#${starId}-aura)`" />
              <circle class="pet-star-orb" cx="48" cy="48" r="35" :fill="`url(#${starId}-glass)`" :stroke="`url(#${starId}-rim)`" stroke-width="1.35" />
              <ellipse cx="43" cy="27" rx="19" ry="10.5" :fill="`url(#${starId}-sheen)`" />
              <path d="M 24 38 A 26 26 0 0 1 56 17" stroke="white" stroke-opacity="0.34" stroke-width="1.8" stroke-linecap="round" />
              <g class="pet-star-orbit pet-star-orbit-back">
                <ellipse
                  cx="48"
                  cy="48"
                  rx="33.5"
                  ry="11.5"
                  :stroke="`url(#${starId}-orbit)`"
                  stroke-width="2.1"
                  :clip-path="`url(#${starId}-back)`"
                />
                <circle cx="21.6" cy="40.9" r="2.2" :fill="'var(--pet-node-star)'" opacity="0.88" />
              </g>
              <path
                class="pet-star-core"
                d="M 48 18 C 48 36, 53 48, 71 48 C 53 48, 48 60, 48 78 C 48 60, 43 48, 25 48 C 43 48, 48 36, 48 18 Z"
                :fill="`url(#${starId}-star)`"
              />
              <path
                class="pet-star-inner"
                d="M 48 32 C 48 41.5, 50.8 48, 60 48 C 50.8 48, 48 54.5, 48 64 C 48 54.5, 45.2 48, 36 48 C 45.2 48, 48 41.5, 48 32 Z"
                fill="white"
                fill-opacity="0.62"
              />
              <g class="pet-star-orbit pet-star-orbit-front">
                <ellipse
                  cx="48"
                  cy="48"
                  rx="33.5"
                  ry="11.5"
                  :stroke="`url(#${starId}-orbit)`"
                  stroke-width="2.1"
                  :clip-path="`url(#${starId}-front)`"
                />
                <circle cx="77.6" cy="53.4" r="3.9" :fill="'var(--pet-node-gold)'" />
                <circle cx="17.9" cy="53.0" r="2.8" :fill="'var(--pet-node-star)'" />
              </g>
              <circle class="pet-star-sparkle pet-star-sparkle-a" cx="68.5" cy="24.5" r="1.4" />
              <circle class="pet-star-sparkle pet-star-sparkle-b" cx="27.5" cy="68.5" r="1.2" />
            </svg>
          </button>
          <span class="pet-badge" :class="badgeState" aria-hidden="true"></span>
        </div>
        <div v-if="open" class="pet-handle" data-tauri-drag-region :title="l.companion"></div>
        <button v-if="open" class="companion-icon" type="button" :aria-label="l.close" @click="dismiss">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
    </div>
    <div v-if="open" class="pet-content">
      <template v-if="drop">
        <strong>{{ l.drop }}</strong>
        <p class="companion-wrap">{{ drop.name }} · {{ Math.ceil(drop.bytes / 1024) }} KB</p>
        <label>{{ l.selectDestination }}
          <select v-model="destination" :disabled="busy">
            <option value="" disabled>{{ l.selectDestination }}</option>
            <option value="direct">{{ l.direct }}</option><option value="relay">{{ l.relay }}</option>
            <option value="chat" :disabled="!state.enabled">{{ l.role }}</option>
            <option value="draft" :disabled="!state.enabled">{{ l.taskBook }}</option>
          </select>
        </label>
        <label v-if="isDevice">{{ l.device }}<select v-model="peer" :disabled="busy">
          <option value="" disabled>{{ l.device }}</option>
          <option v-for="device in choices" :key="device.deviceId" :value="device.deviceId">{{ device.name }}</option>
        </select></label>
        <p v-if="destination === 'direct'">{{ l.routeHint }}</p>
        <p v-if="destination === 'draft'">{{ l.draftHint }}</p>
        <label v-if="destination" class="companion-check"><input v-model="confirmed" type="checkbox" :disabled="busy"> {{ l.confirmShare }}</label>
        <button type="button" class="companion-primary" :disabled="!confirmed || busy || (isDevice && !peer)" @click="sendDrop">{{ l.confirmSend }}</button>
        <div v-if="waitingForDrop" class="companion-actions" data-testid="pet-request-progress">
          <span role="status">{{ l.thinking }}</span>
          <span aria-live="off">{{ dropElapsed }} {{ l.elapsedUnit }}</span>
          <button type="button" data-testid="pet-cancel-wait" @click="dropRequest.stop">{{ l.stopWaiting }}</button>
        </div>
      </template>
      <template v-else-if="menu">
        <button
          v-if="showPendingAlertEntry"
          type="button"
          class="pet-menu-alert"
          data-testid="pet-reopen-alert"
          @click="reopenAlert"
        >
          {{ pendingAlertLabel }}
        </button>
        <div class="pet-menu-group">
          <button type="button" class="pet-menu-primary" @click="targetWindow('commander')">{{ l.open }}</button>
          <button type="button" @click="targetWindow('settings')">{{ l.settings }}</button>
          <button type="button" data-testid="pet-check-update" :disabled="checkingUpdate" @click="checkUpdate">{{ checkingUpdate ? l.checkingUpdate : l.checkUpdate }}</button>
        </div>
        <div class="pet-toggle-grid">
          <button type="button" class="pet-toggle-tile" :aria-pressed="orb" data-testid="pet-toggle-orb" @click="toggleOrb">{{ orb ? l.pet : l.orb }}</button>
          <button type="button" class="pet-toggle-tile" :aria-pressed="docked" data-testid="pet-toggle-dock" @click="dock">{{ docked ? l.undock : l.dock }}</button>
          <button type="button" class="pet-toggle-tile" :aria-pressed="passthrough" data-testid="pet-toggle-passthrough" @click="togglePassthrough">{{ passthrough ? l.passthroughOff : l.passthrough }}</button>
          <button type="button" class="pet-toggle-tile" data-testid="pet-reset-position" @click="resetPosition">{{ l.resetPosition }}</button>
        </div>
        <p class="pet-hint">{{ l.passthroughHint }}</p>
        <div class="pet-menu-section">
          <span class="pet-section-label">{{ l.appearance }}</span>
          <label class="pet-slider">
            <span class="pet-slider-head"><span>{{ l.petSize }}</span><em>{{ size }}px</em></span>
            <input type="range" min="48" max="144" step="4" :value="size" data-testid="pet-size-slider" @input="onSizeInput" @change="onSizeCommit">
          </label>
          <label class="pet-slider">
            <span class="pet-slider-head"><span>{{ l.petOpacity }}</span><em>{{ Math.round(opacity * 100) }}%</em></span>
            <input type="range" min="35" max="100" step="5" :value="Math.round(opacity * 100)" data-testid="pet-opacity-slider" @input="onOpacityInput" @change="onOpacityCommit">
          </label>
          <div class="pet-skin-row">
            <label class="companion-file">{{ l.skin }}<input type="file" accept=".png,.gif,image/png,image/gif" multiple @change="importSkin"></label>
            <button v-if="skin.length" type="button" data-testid="pet-reset-skin" @click="resetSkin">{{ l.resetSkin }}</button>
          </div>
        </div>
        <button type="button" class="pet-hide-btn" @click="hide">{{ l.hide }}</button>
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
