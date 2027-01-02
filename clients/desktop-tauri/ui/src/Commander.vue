<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useUiPreferences } from '../../../../packages/console/src/shared-ui/index'
import { invoke, listen, type DesktopState, type DirectState } from './bridge'
import {
  commanderDraftLimit, commanderStorageAdapter, commanderTabs, createCommanderStorage,
  type CommanderHistoryEntry, type CommanderTab,
} from './commanderStorage'
import {
  parseProgressSummary, parseWorkflowList, petAction, petErrorText, petReplyText, readSelectedSkinAccent, useCompanionText, usePetRequest,
  type CaptureDisplay, type CaptureResult, type PetCommand, type PetReply, type PetStatus,
  type ProgressSummary, type WorkflowOption,
} from './companion'
import { screenshotUrl } from './local'
import HesperaMark from './HesperaMark.vue'

interface ChatEntry extends CommanderHistoryEntry {
  id: string
  hasScreenshot?: boolean
  transient?: boolean
}

const { theme, setTheme } = useUiPreferences()
const { labels: l, locale, setLocale } = useCompanionText()
const skinAccent = ref(readSelectedSkinAccent())
const storage = createCommanderStorage(inject(commanderStorageAdapter, undefined))
const tab = ref<CommanderTab>('chat')
const state = ref<PetStatus>({ enabled: false })
const paired = ref(false)
const peers = ref<DirectState['peers']>([])
const displays = ref<CaptureDisplay[]>([])
const display = ref<number>()
const target = ref('')
const workflow = ref('')
const workflows = ref<WorkflowOption[]>([])
const workflowsLoaded = ref(false)
const loadingWorkflows = ref(false)
const message = ref('')
const reply = ref('')
const progressSummary = ref<ProgressSummary | null>(null)
const busy = ref(false)
const chatRequest = shallowRef(usePetRequest())
const chatBusy = computed(() => chatRequest.value.pending.value)
const chatElapsed = computed(() => chatRequest.value.elapsed.value)
const chatReady = ref(false)
const photo = ref<{ id: string; url: string }>()
const confirmed = ref(false)
const history = ref<ChatEntry[]>([])
const feedEl = ref<HTMLElement | null>(null)
let nextChatId = 1
const subscriptions: Array<() => void> = []
let closed = false
let desktopVersion = 0
let activityVersion = 0
let pairingVersion = 0
let pairingEpoch: string | undefined
let desktopPhase: string | undefined
let connected = false
let restoringVersion: number | undefined
let tabSelected = false

const clearedPhases = new Set(['unenrolled', 'enrolling', 'pending', 'denied', 'expired', 'revoked'])

const selectedWorkflowId = computed(() => (workflows.value.some(item => item.id === workflow.value) ? workflow.value : ''))

watch(() => state.value.enabled, enabled => {
  if (enabled && (tab.value === 'workflow' || tab.value === 'devices') && !workflowsLoaded.value) {
    void loadWorkflows(false)
  }
})

function saveChat() {
  if (!chatReady.value) return
  void storage.save({
    history: history.value.filter(entry => !entry.transient),
    draft: message.value,
    tab: tab.value,
  })
}

watch([history, message, tab], saveChat, { deep: true, flush: 'sync' })

function onStorage(event: StorageEvent) {
  if (event.key === 'shiloh-ui-theme' && (event.newValue === 'light' || event.newValue === 'dark')) {
    setTheme(event.newValue)
  } else if (event.key === 'shiloh-ui-locale' && (event.newValue === 'zh-CN' || event.newValue === 'en-US')) {
    setLocale(event.newValue)
  } else if (event.key === 'shiloh.desktop.skin' || event.key === 'shiloh.desktop.custom') {
    skinAccent.value = readSelectedSkinAccent()
  }
}

async function callRaw(command: PetCommand): Promise<PetReply | undefined> {
  if (busy.value || !state.value.enabled) return undefined
  const version = pairingVersion
  busy.value = true
  reply.value = ''
  try {
    const result = await (command.action === 'chat' || command.action === 'draft' ? chatRequest.value.run(command) : petAction(command))
    if (closed || version !== pairingVersion) return undefined
    if (!result.ok) reply.value = petErrorText(result.errorCode, l.value)
    return result
  } catch (error) {
    if (!closed && version === pairingVersion) reply.value = petErrorText(error, l.value)
    return undefined
  } finally {
    if (!closed && version === pairingVersion) busy.value = false
  }
}

async function call(command: PetCommand): Promise<boolean> {
  const version = pairingVersion
  const result = await callRaw(command)
  if (closed || version !== pairingVersion || !result) return false
  if (result.ok) {
    if (command.action === 'status') {
      const summary = parseProgressSummary(result.message)
      if (summary) {
        progressSummary.value = summary
        reply.value = ''
        return true
      }
    }
    reply.value = petReplyText(result, l.value)
  }
  return result.ok
}

async function loadWorkflows(showNotice = false) {
  if (busy.value || loadingWorkflows.value || !state.value.enabled) return
  const version = pairingVersion
  loadingWorkflows.value = true
  try {
    const result = await petAction({ action: 'workflow' })
    if (closed || version !== pairingVersion) return
    if (result.ok) {
      workflows.value = parseWorkflowList(result.message)
      workflowsLoaded.value = true
      if (showNotice) reply.value = workflows.value.length ? '' : l.value.noWorkflows
    } else if (showNotice) {
      reply.value = petErrorText(result.errorCode, l.value)
    }
  } catch (error) {
    if (!closed && version === pairingVersion && showNotice) reply.value = petErrorText(error, l.value)
  } finally {
    if (!closed && version === pairingVersion) loadingWorkflows.value = false
  }
}

function onSelectWorkflow(event: Event) {
  workflow.value = (event.currentTarget as HTMLSelectElement).value
}

function clearPhoto() { photo.value = undefined; confirmed.value = false }
function clearHistory() { history.value = [] }

async function scrollFeed() {
  await nextTick()
  const el = feedEl.value
  if (el && typeof el.scrollTo === 'function') {
    el.scrollTo({ top: el.scrollHeight })
  } else if (el) {
    el.scrollTop = el.scrollHeight
  }
}

async function sendChat() {
  if (busy.value || !state.value.enabled || !chatReady.value || (photo.value && !confirmed.value)) return
  const text = message.value.trim()
  if (!text && !photo.value) return
  const version = pairingVersion
  const hadScreenshot = Boolean(photo.value)
  const screenshotId = photo.value?.id
  const command: PetCommand = {
    action: 'chat',
    ...(text ? { message: text } : {}),
    ...(screenshotId ? { screenshotId } : {}),
  }
  const result = await callRaw(command)
  if (closed || version !== pairingVersion) return
  if (result?.ok) {
    if (photo.value) clearPhoto()
    history.value.push({
      id: `msg-${nextChatId++}`,
      role: 'user',
      text: text || l.value.screenshotAttached,
      hasScreenshot: hadScreenshot,
      transient: hadScreenshot,
      time: Date.now(),
    })
    if (result.message) {
      history.value.push({
        id: `msg-${nextChatId++}`,
        role: 'assistant',
        text: petReplyText(result, l.value),
        transient: hadScreenshot,
        time: Date.now(),
      })
    }
    message.value = ''
    void scrollFeed()
  }
}

async function capture() {
  if (busy.value || !paired.value) return
  const version = pairingVersion
  busy.value = true
  clearPhoto()
  try {
    const result = await invoke<CaptureResult>('capture_screen', { display: display.value })
    if (closed || version !== pairingVersion || !paired.value) return
    photo.value = { id: result.id, url: screenshotUrl(result.png) }
    reply.value = ''
  } catch (error) {
    if (!closed && version === pairingVersion && error !== 'capture-cancelled') reply.value = l.value.captureFailed
  } finally {
    if (!closed && version === pairingVersion) busy.value = false
  }
}

async function refreshLocal() {
  const version = pairingVersion
  const calls = [invoke<CaptureDisplay[]>('capture_displays').then(value => { if (!closed) displays.value = value })]
  if (paired.value) {
    calls.push(invoke<DirectState>('direct_state').then(value => {
      if (!closed && version === pairingVersion && paired.value) peers.value = value.peers
    }))
  }
  await Promise.allSettled(calls)
}

function navigate(next: CommanderTab) {
  tabSelected = true
  tab.value = next
  reply.value = ''
  if (next === 'devices' || next === 'chat') void refreshLocal()
  if ((next === 'workflow' || next === 'devices') && state.value.enabled && !workflowsLoaded.value) {
    void loadWorkflows(false)
  }
}

function formatTime(time: number) {
  return new Date(time).toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' })
}

function stopChat() { chatRequest.value.stop() }
function close() { stopChat(); void invoke('hide_window').catch(() => {}) }
function settings() { void invoke('open_companion_window', { target: 'settings' }).catch(() => {}) }

function resetPairing() {
  pairingVersion += 1
  activityVersion += 1
  chatReady.value = false
  chatRequest.value.reset()
  chatRequest.value = usePetRequest()
  state.value = { enabled: false }
  busy.value = false
  loadingWorkflows.value = false
  peers.value = []
  target.value = ''
  workflow.value = ''
  workflows.value = []
  workflowsLoaded.value = false
  progressSummary.value = null
  history.value = []
  message.value = ''
  reply.value = ''
  tab.value = 'chat'
  tabSelected = false
  clearPhoto()
}

async function restoreChat() {
  const version = pairingVersion
  restoringVersion = version
  const snapshot = await storage.load()
  if (closed || version !== pairingVersion) return
  const keepTab = tabSelected
  if (snapshot) {
    history.value = snapshot.history.map(entry => ({ ...entry, id: `msg-${nextChatId++}` }))
    message.value = snapshot.draft
    if (!keepTab && tab.value !== snapshot.tab) navigate(snapshot.tab)
    void scrollFeed()
  }
  chatReady.value = true
  if (keepTab) saveChat()
}

async function refreshActivity() {
  try {
    const version = activityVersion
    const value = await invoke<PetStatus>('pet_status')
    if (!closed && connected && version === activityVersion) state.value = value
  } catch { /* Connection state remains unavailable. */ }
}

function applyDesktopState(value: DesktopState) {
  const { phase, enrollmentEpoch } = value
  const knownEpoch = (phase === 'approved' || phase === 'error') && enrollmentEpoch && /^[a-f0-9]{64}$/.test(enrollmentEpoch)
    ? enrollmentEpoch : undefined
  const changed = knownEpoch !== pairingEpoch
  if (changed || (clearedPhases.has(phase) && phase !== desktopPhase)) {
    resetPairing()
    pairingEpoch = knownEpoch
    void storage.setEpoch(knownEpoch)
  }
  desktopPhase = phase

  const wasPaired = paired.value
  paired.value = phase === 'approved' && Boolean(knownEpoch)
  const wasConnected = connected
  connected = paired.value && value.connected
  if (!connected) {
    activityVersion += 1
    state.value = { enabled: false }
  } else if (changed || !wasConnected) {
    void refreshActivity()
  }
  if (paired.value && (changed || !wasPaired)) void refreshLocal()
  if (paired.value && restoringVersion !== pairingVersion) void restoreChat()
}

function trackSubscription(stop: () => void) {
  if (closed) stop()
  else subscriptions.push(stop)
}

onMounted(async () => {
  window.addEventListener('storage', onStorage)
  const [desktopEvents] = await Promise.allSettled([
    listen<DesktopState>('desktop-state', value => {
      if (closed) return
      desktopVersion += 1
      applyDesktopState(value)
    }).then(trackSubscription),
    listen<PetStatus>('pet-status', value => {
      if (closed) return
      activityVersion += 1
      if (connected) state.value = value
    }).then(trackSubscription),
  ])
  if (closed) return
  if (desktopEvents.status === 'fulfilled') {
    try {
      const version = desktopVersion
      const value = await invoke<DesktopState>('desktop_state')
      if (!closed && version === desktopVersion) applyDesktopState(value)
    } catch { /* Pairing state remains unavailable. */ }
  }
  if (!closed && !paired.value) await refreshLocal()
})
onUnmounted(() => {
  closed = true
  chatRequest.value.reset()
  window.removeEventListener('storage', onStorage)
  subscriptions.forEach(stop => stop())
})
</script>

<template>
  <div class="commander-window" :data-theme="theme" :data-accent="skinAccent" @keydown.esc="close">
    <header class="commander-header" data-tauri-drag-region>
      <span class="commander-mark" data-tauri-drag-region aria-hidden="true"><HesperaMark variant="mono" /></span>
      <h1 data-tauri-drag-region>{{ l.commander }}</h1>
      <span class="commander-conn-pill" :class="{ online: state.enabled }" data-testid="commander-status">
        <i aria-hidden="true"></i>{{ state.enabled ? l.online : l.disconnected }}
      </span>
      <button type="button" class="companion-icon" :aria-label="l.settings" :title="l.settings" @click="settings">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.5 4.5h6.5m3.5 0h1M2.5 11.5h2m3.5 0h5.5" />
          <circle cx="10.75" cy="4.5" r="1.5" />
          <circle cx="6.25" cy="11.5" r="1.5" />
        </svg>
      </button>
      <button type="button" class="commander-locale-btn" @click="setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')">{{ locale === 'zh-CN' ? 'EN' : '中文' }}</button>
      <button type="button" class="companion-icon" :aria-label="l.close" :title="l.close" @click="close">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    </header>
    <nav class="commander-tabs" :aria-label="l.commander">
      <button v-for="item in commanderTabs" :key="item" type="button" :aria-current="tab === item ? 'page' : undefined" :disabled="busy" @click="navigate(item)">{{ l[item] }}</button>
    </nav>
    <main class="commander-content">
      <div v-if="!state.enabled" class="companion-note" role="status">
        <p>{{ l.offline }}</p>
        <p class="companion-note-hint">{{ l.offlineGuide }}</p>
      </div>
      <section v-if="tab === 'chat'" class="commander-chat">
        <div v-if="history.length" class="commander-feed-head">
          <span>{{ l.chatHistory }}</span>
          <button type="button" class="commander-clear" data-testid="clear-chat" :disabled="busy" @click="clearHistory">{{ l.clearChat }}</button>
        </div>
        <div v-if="history.length" ref="feedEl" class="commander-feed" data-testid="chat-history" aria-live="polite">
          <article v-for="entry in history" :key="entry.id" class="commander-msg" :class="entry.role">
            <header class="commander-msg-meta">
              <strong>{{ entry.role === 'user' ? l.you : l.assistant }}</strong>
              <span v-if="entry.hasScreenshot" class="commander-msg-tag">{{ l.screenshotAttached }}</span>
              <time>{{ formatTime(entry.time) }}</time>
            </header>
            <p class="companion-wrap">{{ entry.text }}</p>
          </article>
        </div>
        <div v-if="chatBusy" class="commander-thinking" data-testid="chat-thinking">
          <span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          <span role="status">{{ l.thinking }}</span>
          <span aria-live="off">{{ chatElapsed }} {{ l.elapsedUnit }}</span>
          <button type="button" data-testid="chat-cancel-wait" @click="stopChat">{{ l.stopWaiting }}</button>
        </div>
        <form class="companion-form" @submit.prevent="sendChat">
          <label>{{ l.message }}
            <textarea
              v-model="message"
              :maxlength="commanderDraftLimit"
              rows="3"
              :placeholder="l.chatShortcutHint"
              :disabled="busy || !state.enabled || !chatReady"
              @keydown.ctrl.enter.prevent="sendChat"
              @keydown.meta.enter.prevent="sendChat"
            ></textarea>
          </label>
          <div class="companion-actions">
            <label>{{ l.chooseScreen }}
              <select v-model="display" :disabled="busy">
                <option :value="undefined">{{ l.currentScreen }}</option>
                <option v-for="item in displays" :key="item.id" :value="item.id">{{ item.name || (item.id + 1) }} ({{ item.width }} × {{ item.height }})</option>
              </select>
            </label>
            <button type="button" :disabled="busy || !paired" @click="capture">{{ l.takeScreen }}</button>
          </div>
          <figure v-if="photo" class="companion-screenshot">
            <img :src="photo.url" :alt="l.preview">
            <figcaption>
              <button type="button" :disabled="busy" @click="clearPhoto">{{ l.clearPreview }}</button>
              <label class="companion-check"><input v-model="confirmed" type="checkbox" :disabled="busy || !state.enabled"> {{ l.confirmScreenshot }}</label>
            </figcaption>
          </figure>
          <button class="companion-primary" type="submit" :disabled="busy || !state.enabled || !chatReady || (!photo && !message.trim()) || Boolean(photo && !confirmed)">{{ l.send }}</button>
        </form>
      </section>
      <section v-else-if="tab === 'progress'" class="companion-form">
        <div class="commander-status-card">
          <p class="commander-state"><i :class="state.signal?.state || 'idle'"></i><span>{{ l[state.signal?.state || 'idle'] }}</span></p>
          <p v-if="state.signal?.title" class="companion-wrap commander-state-title">{{ state.signal.title }}</p>
        </div>
        <div v-if="progressSummary" class="progress-summary-grid" data-testid="progress-summary">
          <div class="progress-metric-card">
            <span class="progress-metric-value">{{ progressSummary.active }}</span>
            <span class="progress-metric-label">{{ l.activeTasks }}</span>
          </div>
          <div class="progress-metric-card" :class="{ attention: progressSummary.pending > 0 }">
            <span class="progress-metric-value">{{ progressSummary.pending }}</span>
            <span class="progress-metric-label">{{ l.pendingApprovals }}</span>
          </div>
          <div class="progress-metric-card" :class="{ positive: progressSummary.online > 0 }">
            <span class="progress-metric-value">{{ progressSummary.online }}</span>
            <span class="progress-metric-label">{{ l.onlineDevices }}</span>
          </div>
        </div>
        <div class="companion-actions">
          <button class="companion-primary" type="button" :disabled="busy || !state.enabled" @click="call({ action: 'status' })">{{ l.status }}</button>
          <button v-if="state.signal?.runId" type="button" :disabled="busy" @click="call({ action: 'status', revision: state.signal?.revision })">{{ l.details }}</button>
        </div>
      </section>
      <form v-else-if="tab === 'devices'" class="companion-form" @submit.prevent="call({ action: 'device', target, message: workflow.trim() })">
        <div v-if="!peers.length" class="companion-empty-card" data-testid="devices-empty" role="status">
          <p><strong>{{ l.noDevicesTitle }}</strong></p>
          <p class="companion-note-hint">{{ l.noDevicesHint }}</p>
          <button type="button" data-testid="refresh-devices" :disabled="busy" @click="refreshLocal">{{ l.refreshDevices }}</button>
        </div>
        <label>{{ l.device }}<select v-model="target" :disabled="busy">
          <option value="" disabled>{{ l.device }}</option>
          <option v-for="peer in peers" :key="peer.deviceId" :value="peer.deviceId">{{ peer.name }}</option>
        </select></label>
        <div class="companion-actions">
          <label class="workflow-picker">{{ l.selectWorkflow }}
            <select data-testid="workflow-select" :value="selectedWorkflowId" :disabled="busy || loadingWorkflows || !workflows.length" @change="onSelectWorkflow">
              <option value="" disabled>{{ loadingWorkflows ? l.loadingWorkflows : (workflows.length ? l.selectWorkflow : l.noWorkflows) }}</option>
              <option v-for="item in workflows" :key="item.id" :value="item.id">{{ item.title }} ({{ item.id }})</option>
            </select>
          </label>
          <button type="button" data-testid="refresh-workflows" :disabled="busy || loadingWorkflows || !state.enabled" @click="loadWorkflows(true)">{{ l.refreshWorkflows }}</button>
        </div>
        <label>{{ l.manualWorkflow }}<input v-model="workflow" maxlength="128" :placeholder="l.workflowId" :disabled="busy"></label>
        <button class="companion-primary" type="submit" :disabled="!target || !workflow.trim() || busy || !state.enabled">{{ l.runDevice }}</button>
      </form>
      <form v-else class="companion-form" @submit.prevent="call({ action: 'workflow', target: workflow.trim() })">
        <div class="companion-actions">
          <label class="workflow-picker">{{ l.selectWorkflow }}
            <select data-testid="workflow-select" :value="selectedWorkflowId" :disabled="busy || loadingWorkflows || !workflows.length" @change="onSelectWorkflow">
              <option value="" disabled>{{ loadingWorkflows ? l.loadingWorkflows : (workflows.length ? l.selectWorkflow : l.noWorkflows) }}</option>
              <option v-for="item in workflows" :key="item.id" :value="item.id">{{ item.title }} ({{ item.id }})</option>
            </select>
          </label>
          <button type="button" data-testid="refresh-workflows" :disabled="busy || loadingWorkflows || !state.enabled" @click="loadWorkflows(true)">{{ l.refreshWorkflows }}</button>
        </div>
        <label>{{ l.manualWorkflow }}<input v-model="workflow" maxlength="128" :placeholder="l.workflowId" :disabled="busy"></label>
        <button class="companion-primary" type="submit" :disabled="!workflow.trim() || busy || !state.enabled">{{ l.startWorkflow }}</button>
      </form>
      <p v-if="reply" class="commander-reply companion-wrap" role="status">{{ reply }}</p>
    </main>
  </div>
</template>
