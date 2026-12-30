<script setup lang="ts">
import { RawContent, useUiPreferences } from '../../../../packages/console/src/shared-ui/index'

import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useCompanionText, type CaptureResult } from './companion'
import ClipboardSync from './ClipboardSync.vue'
import DeviceTransfer from './DeviceTransfer.vue'
import { hasNative, invoke, listen, type ClipboardValue, type DesktopState } from './bridge'
import {
  addToShelf, builtInSkins, isShelfEntry, maxShelfItems, maxSkinBytes, maxToolChars,
  parseSkin, runTool, screenshotUrl, toolOptions, type ShelfEntry, type Skin, type Tool,
} from './local'

const { t, locale, setLocale, theme, setTheme } = useUiPreferences()
const { labels: companionLabels } = useCompanionText()
const shortcut = ref('')
const shortcutNotice = ref('')
const tabLabels = computed(() => ({ shelf: t('desktop.clipboard'), tools: t('desktop.tools'), transfer: t('desktop.transfer'), settings: t('desktop.settings') }))
type Tab = keyof typeof tabLabels.value
const phases = computed<Record<string, string>>(() => ({
  unenrolled: t('desktop.unenrolled'), enrolling: t('desktop.enrolling'), pending: t('desktop.pending'), approved: t('desktop.approved'),
  denied: t('desktop.denied'), expired: t('desktop.expired'), revoked: t('desktop.revoked'), error: t('desktop.error'),
}))
const tab = ref<Tab>('shelf')
const state = ref<DesktopState>({ connected: false, phase: 'unenrolled' })
const message = ref('')
const enrollmentFailure = () => t('desktop.enrollFailure')
const notice = computed(() => state.value.lastError ? enrollmentFailure() : message.value)
const maxInvitationBytes = 4096
const syncMonitor = ref(false)
const clipboardSync = ref<InstanceType<typeof ClipboardSync> | null>(null)
const collect = ref(readSetting('collect') === 'on')
const toolsEnabled = ref(readSetting('tools') === 'on')
const custom = ref<Skin | null>(loadSkin())
const skinIndex = ref(readSetting('skin') === 'custom' && custom.value ? 'custom' : readSetting('skin') === 'pet' ? 'pet' : 'minimal')
const skin = computed(() => skinIndex.value === 'custom' && custom.value ? custom.value : builtInSkins[skinIndex.value === 'pet' ? 1 : 0]!)
const shelf = ref<ShelfEntry[]>(loadShelf())
const search = ref('')
const source = ref('')
const sources = computed(() => [...new Set(shelf.value.map(item => item.sourceApp))])
const filtered = computed(() => shelf.value.filter(item => (!source.value || item.sourceApp === source.value) &&
  item.text.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase())))
const pairing = computed(() => state.value.phase !== 'approved')
const code = computed(() => state.value.phase === 'pending' && /^\d{6}$/.test(state.value.verificationCode ?? '') ? state.value.verificationCode : '')
const stateLabel = computed(() => state.value.connected ? t('desktop.paired') : phases.value[state.value.phase] ?? t('common.offline'))

const tool = ref<Tool>('json-format')
const toolLabels = {
  'json-format': 'desktop.jsonFormat', 'json-validate': 'desktop.jsonValidate',
  'base64-encode': 'desktop.base64Encode', 'base64-decode': 'desktop.base64Decode',
  'url-encode': 'desktop.urlEncode', 'url-decode': 'desktop.urlDecode',
} as const
const input = ref('')
const output = ref('')
const screenshot = ref('')
const capturing = ref(false)
const enrolling = ref(false)
const inviteText = ref('')
const maxPastedInvitationBytes = 6000
const allowInsecureHttp = ref(false)
let disposed = false
let reading = false
let collectionVersion = 0
let stateVersion = 0
let anotherClipboardEvent = false
let clipboardListening = false
let clipboardMonitoring = Promise.resolve()
const ownOrigins = new Set<string>()
const unlisteners: Array<() => void> = []

function readSetting(name: string): string | null {
  try { return localStorage.getItem('shiloh.desktop.' + name) } catch { return null }
}
function save(name: string, value: string) {
  try { localStorage.setItem('shiloh.desktop.' + name, value) } catch {
    message.value = t('desktop.storageFail')
  }
}
function loadSkin(): Skin | null {
  try { return parseSkin(readSetting('custom') ?? '') } catch { return null }
}
function loadShelf(): ShelfEntry[] {
  if (!collect.value) return []
  const stored = readSetting('shelf')
  if (!stored || stored.length > 1_250_000) return []
  try {
    const entries: unknown = JSON.parse(stored)
    return Array.isArray(entries) ? entries.slice(0, maxShelfItems).filter(isShelfEntry) : []
  } catch { return [] }
}
watch(tab, value => {
  if (value === 'settings' && hasNative && !shortcut.value) {
    void invoke<string>('commander_shortcut').then(value => {
      if (!disposed && typeof value === 'string') shortcut.value = value
    }).catch(() => {})
  }
})
watch(skinIndex, value => save('skin', value))
watch(toolsEnabled, value => {
  save('tools', value ? 'on' : 'off')
  if (!value) { input.value = ''; output.value = '' }
})
watch(collect, value => {
  collectionVersion += 1
  save('collect', value ? 'on' : 'off')
  if (!value) clearShelf()
  if (clipboardListening) setClipboardMonitoring(value || syncMonitor.value)
}, { flush: 'sync' })
watch(shelf, value => save('shelf', JSON.stringify(value)))
watch(sources, values => {
  if (source.value && !values.includes(source.value)) source.value = ''
})
watch([tool, input], () => { output.value = '' })

function clearShelf() { shelf.value = []; source.value = ''; search.value = '' }
function removeEntry(originId: string) { shelf.value = shelf.value.filter(item => item.originId !== originId) }

async function refreshState() {
  const version = stateVersion
  try {
    const current = await invoke<DesktopState>('desktop_state')
    if (!disposed && stateVersion === version) state.value = current
  }
  catch { if (hasNative) message.value = t('desktop.connectionFail') }
}
function setClipboardMonitoring(enabled: boolean) {
  const version = collectionVersion
  clipboardMonitoring = clipboardMonitoring
    .then(() => {
      if (enabled && (disposed || version !== collectionVersion)) return
      return invoke<void>('set_clipboard_monitoring', { enabled })
    })
    .catch(() => {
      if (!disposed && version === collectionVersion) message.value = t('desktop.monitorFail')
    })
}
function syncMonitoring(enabled: boolean) {
  syncMonitor.value = enabled
  if (clipboardListening) setClipboardMonitoring(collect.value || enabled)
}
function copySynced(entry: { text: string; sourceApp: string; entryId: string; createdAt: number }) {
  return copy({ text: entry.text, sourceApp: entry.sourceApp, originId: entry.entryId, time: entry.createdAt })
}
async function onClipboardChanged() {
  if (!collect.value || disposed) return
  if (reading) { anotherClipboardEvent = true; return }
  reading = true
  const version = collectionVersion
  try {
    const value = await invoke<ClipboardValue>('read_clipboard')
    if (!collect.value || disposed || version !== collectionVersion || !value.text || (value.originId && ownOrigins.has(value.originId))) return
    shelf.value = addToShelf(shelf.value, {
      text: value.text, sourceApp: value.sourceApp.slice(0, 120) || t('desktop.unknownApp'),
      originId: value.originId || crypto.randomUUID(), time: Date.now(),
    })
  } catch { message.value = t('desktop.clipboardReadFail') }
  finally {
    reading = false
    if (anotherClipboardEvent) { anotherClipboardEvent = false; void onClipboardChanged() }
  }
}
async function copy(entry: ShelfEntry) {
  ownOrigins.add(entry.originId)
  if (ownOrigins.size > 64) ownOrigins.delete(ownOrigins.values().next().value!)
  try {
    await invoke('write_clipboard', { text: entry.text, originId: entry.originId })
    message.value = t('desktop.clipboardCopied')
  } catch { message.value = t('desktop.clipboardWriteFail') }
}
async function importSkin(event: Event) {
  const control = event.target as HTMLInputElement
  const file = control.files?.[0]
  control.value = ''
  if (!file) return
  try {
    if (file.size > maxSkinBytes) throw new Error(t('desktop.skinSize'))
    const data = parseSkin(await file.text())
    custom.value = data
    save('custom', JSON.stringify(data))
    skinIndex.value = 'custom'
    message.value = t('desktop.skinApplied')
  } catch (error) { message.value = (error as Error).message }
}
async function submitInvitation(raw: string, limit: number) {
  const payload = raw.trim()
  if (!payload || enrolling.value || !hasNative) return
  if (payload.length > limit) { message.value = t('desktop.invitationSize'); return }
  enrolling.value = true
  message.value = ''
  try {
    await invoke('enroll', { bundle: payload, ...(allowInsecureHttp.value ? { allowInsecureHttp: true } : {}) })
    await refreshState()
  } catch { message.value = t('desktop.invitationFail') }
  finally { enrolling.value = false }
}
async function enrollFromText() {
  const payload = inviteText.value
  inviteText.value = ''
  await submitInvitation(payload, maxPastedInvitationBytes)
}
async function pasteAndEnroll() {
  if (enrolling.value || !hasNative) return
  let text = ''
  try {
    const value = await invoke<ClipboardValue>('read_clipboard')
    if (typeof value?.text === 'string') text = value.text
  } catch {
    try { text = await navigator.clipboard.readText() } catch { text = '' }
  }
  if (!text.trim()) { message.value = t('desktop.pasteEmpty'); return }
  inviteText.value = ''
  await submitInvitation(text, maxPastedInvitationBytes)
}
async function enrollFromFile(event: Event) {
  const control = event.target as HTMLInputElement
  const file = control.files?.[0]
  control.value = ''
  if (!file || enrolling.value || !hasNative) return
  if (file.size > maxInvitationBytes) { message.value = t('desktop.invitationSize'); return }
  await submitInvitation(await file.text(), maxInvitationBytes)
}
async function capture() {
  if (capturing.value) return
  capturing.value = true
  try { screenshot.value = screenshotUrl((await invoke<CaptureResult>('capture_screen')).png) }
  catch (error) { if (error !== 'capture-cancelled') message.value = t('desktop.captureFail') }
  finally { capturing.value = false }
}
async function saveShortcut() {
  try {
    shortcut.value = await invoke<string>('set_commander_shortcut', { value: shortcut.value })
    shortcutNotice.value = companionLabels.value.shortcutSaved
  } catch { shortcutNotice.value = companionLabels.value.failed }
}
async function togglePet() {
  try { await invoke('open_companion_window', { target: 'pet' }) }
  catch { message.value = companionLabels.value.failed }
}
async function hide() {
  try { await invoke('hide_window') } catch { message.value = t('desktop.hideFail') }
}
function convert() {
  try {
    const result = runTool(tool.value, input.value)
    output.value = tool.value === 'json-validate' ? t('desktop.jsonValid') : result
    message.value = ''
  }
  catch { output.value = ''; message.value = t('desktop.toolFail') }
}
function timeLabel(time: number) {
  return new Date(time).toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' })
}

onMounted(async () => {
  if (!hasNative) return
  const subscriptions = await Promise.allSettled([
    listen<DesktopState>('desktop-state', value => { stateVersion += 1; state.value = value }),
    listen<null>('clipboard-changed', () => {
      clipboardSync.value?.clipboardChanged()
      void onClipboardChanged()
    }),
    listen<string>('desktop-enrollment-error', () => {
      if (disposed) return
      stateVersion += 1
      state.value = { ...state.value, lastError: enrollmentFailure() }
    }),
  ])
  for (const subscription of subscriptions) {
    if (subscription.status === 'rejected') message.value = t('desktop.listenFail')
    else if (disposed) subscription.value()
    else unlisteners.push(subscription.value)
  }
  if (!disposed) {

    clipboardListening = subscriptions[1]?.status === 'fulfilled'
    if (clipboardListening && collect.value) setClipboardMonitoring(true)
    await refreshState()
  }
})
onUnmounted(() => {
  disposed = true
  if (clipboardListening) setClipboardMonitoring(false)
  unlisteners.forEach(stop => stop())
})
</script>

<template>
  <div class="shell" :data-theme="theme" :data-accent="skin.accent">
    <header class="titlebar" data-tauri-drag-region>
      <span class="brand" data-tauri-drag-region><span class="brand-mark" aria-hidden="true">✦</span> Shiloh</span>
      <button type="button" :aria-label="t('shell.language')" @click="setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')">{{ locale === 'zh-CN' ? 'EN' : '中文' }}</button>
      <span class="status" :class="{ online: state.connected }"><i aria-hidden="true"></i>{{ stateLabel }}</span>
      <button class="hide-button" type="button" :aria-label="t('desktop.hide')" :title="t('desktop.hide')" :disabled="!hasNative" @click="hide">－</button>
    </header>

    <main>
      <section class="hero" aria-labelledby="hero-title">
        <div class="hero-copy">
          <h1 id="hero-title">{{ pairing ? t('desktop.title') : t('desktop.notes') }}</h1>
          <p v-if="pairing">{{ t('desktop.setup') }}</p>
          <p v-else>{{ t('desktop.subtitle') }}</p>
        </div>
        <div class="mascot" :class="skin.figure" aria-hidden="true">
          <span v-if="skin.figure === 'spark'">✦</span>
          <span v-else class="pet-face"><i></i><i></i><b></b></span>
        </div>
      </section>

      <section v-if="pairing" class="pairing card" :aria-label="t('desktop.connect')">
        <template v-if="code">
          <h2>{{ t('desktop.checkCode') }}</h2>
          <p>{{ t('desktop.codeHint') }}</p>
          <strong class="verification">{{ code }}</strong>
        </template>
        <template v-else>
          <p v-if="state.phase === 'pending'" role="status">{{ t('desktop.awaiting') }}</p>
          <p v-else-if="state.phase === 'enrolling'" role="status">{{ t('desktop.registering') }}</p>
          <template v-else>
            <p>{{ t('desktop.inviteHint', { scheme: 'shiloh://' }) }}</p>
            <div class="invite-paste">
              <input
                v-model="inviteText"
                class="invite-input"
                type="text"
                :aria-label="t('desktop.pastePlaceholder')"
                :placeholder="t('desktop.pastePlaceholder')"
                :disabled="enrolling || !hasNative"
                autocomplete="off"
                spellcheck="false"
                @keydown.enter.prevent="enrollFromText"
              >
              <div class="invite-actions">
                <button class="primary" type="button" data-testid="enroll-paste-submit" :disabled="enrolling || !hasNative || !inviteText.trim()" @click="enrollFromText">{{ t('desktop.connectNow') }}</button>
                <button type="button" data-testid="enroll-clipboard-submit" :disabled="enrolling || !hasNative" @click="pasteAndEnroll">{{ t('desktop.pasteAndConnect') }}</button>
                <label class="file-button" :class="{ disabled: enrolling || !hasNative }">
                  {{ t('desktop.importInvite') }}
                  <input type="file" accept=".json,application/json" :disabled="enrolling || !hasNative" @change="enrollFromFile">
                </label>
              </div>
            </div>
          </template>
        </template>
      </section>

      <nav class="tabs" :aria-label="t('desktop.features')">
        <button v-for="(label, key) in tabLabels" :key="key" type="button" :aria-current="tab === key ? 'page' : undefined" @click="tab = key">{{ label }}</button>
      </nav>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>

      <section v-if="tab === 'shelf'" class="panel" aria-labelledby="shelf-title">
        <div class="section-head">
          <h2 id="shelf-title">{{ t('desktop.localShelf') }}</h2>
          <label class="toggle"><input v-model="collect" type="checkbox"> {{ t('desktop.autoCollect') }}</label>
        </div>
        <p v-if="!collect" class="empty">{{ t('desktop.historyHint') }}</p>
        <template v-else>
          <div class="filters">
            <input v-model="search" type="search" maxlength="100" :aria-label="t('desktop.filterText')" :placeholder="t('desktop.searchText')">
            <select v-model="source" :aria-label="t('desktop.filterSource')">
              <option value="">{{ t('desktop.allSources') }}</option>
              <option v-for="app in sources" :key="app" :value="app">{{ app }}</option>
            </select>
          </div>
          <p v-if="!filtered.length" class="empty">{{ shelf.length ? t('desktop.noMatches') : t('desktop.noEntries') }}</p>
          <ul v-else class="shelf">
            <li v-for="item in filtered" :key="item.originId" class="card">
              <RawContent class="entry" :text="item.text" />
              <div class="entry-meta">
                <span>{{ item.sourceApp }} · {{ timeLabel(item.time) }}</span>
                <button type="button" :disabled="!hasNative" @click="copy(item)">{{ t('common.copy') }}</button>
                <button type="button" @click="removeEntry(item.originId)">{{ t('desktop.remove') }}</button>
              </div>
            </li>
          </ul>
          <div class="section-head shelf-footer"><span>{{ t('desktop.localOnly') }}</span><button type="button" :disabled="!shelf.length" @click="clearShelf">{{ t('desktop.clear') }}</button></div>
        </template>
        <div class="section-head screenshot-head">
          <h2>{{ t('desktop.screenshots') }}</h2>
          <button type="button" :disabled="!hasNative || capturing" @click="capture">{{ capturing ? t('desktop.capturing') : companionLabels.takeScreen }}</button>
        </div>
        <figure v-if="screenshot" class="screenshot">
          <img :src="screenshot" :alt="t('desktop.preview')">
          <figcaption><a :href="screenshot" download="shiloh-screenshot.png">{{ t('desktop.savePng') }}</a><button type="button" @click="screenshot = ''">{{ t('desktop.clearPreview') }}</button></figcaption>
        </figure>
      </section>

      <section v-else-if="tab === 'tools'" class="panel" aria-labelledby="tools-title">
        <div class="section-head">
          <h2 id="tools-title">{{ t('desktop.conversions') }}</h2>
          <label class="toggle"><input v-model="toolsEnabled" type="checkbox"> {{ t('common.on') }}</label>
        </div>
        <p v-if="!toolsEnabled" class="empty">{{ t('desktop.toolsHint') }}</p>
        <form v-else class="tool-form" @submit.prevent="convert">
          <label>{{ t('desktop.chooseTool') }}<select v-model="tool"><option v-for="[value] in toolOptions" :key="value" :value="value">{{ t(toolLabels[value]) }}</option></select></label>
          <label>{{ t('desktop.input') }}<textarea v-model="input" :maxlength="maxToolChars" rows="4" spellcheck="false"></textarea></label>
          <button class="primary" type="submit">{{ t('desktop.run') }}</button>
          <label>{{ t('desktop.output') }}<textarea :value="output" rows="4" readonly></textarea></label>
        </form>
      </section>

      <section v-else-if="tab === 'settings'" class="panel" aria-labelledby="settings-title">
        <h2 id="settings-title">{{ t('desktop.appearance') }}</h2>
        <div class="settings-form">
          <label>{{ t('shell.theme') }}<select :value="theme" @change="setTheme(($event.currentTarget as HTMLSelectElement).value === 'dark' ? 'dark' : 'light')"><option value="light">{{ t('shell.light') }}</option><option value="dark">{{ t('shell.dark') }}</option></select></label>
          <label>{{ t('desktop.skin') }}<select v-model="skinIndex"><option value="minimal">{{ t('desktop.minimal') }}</option><option value="pet">{{ t('desktop.pet') }}</option><option v-if="custom" value="custom">{{ custom.name }}</option></select></label>
          <label class="file-button">{{ t('desktop.importSkin') }}<input type="file" accept=".json,application/json" @change="importSkin"></label>
          <details>
            <summary>{{ t('desktop.skinFormat') }}</summary>
            <pre>{"version":1,"name":"Coral","accent":"coral","figure":"pet"}</pre>
            <p>{{ t('desktop.skinHint') }}</p>
          </details>
          <template v-if="hasNative">
            <button type="button" @click="togglePet">{{ companionLabels.companion }}</button>
            <label>{{ companionLabels.shortcut }}<input v-model="shortcut" maxlength="64" :placeholder="companionLabels.shortcutHint"></label>
            <button type="button" :disabled="!shortcut.trim()" @click="saveShortcut">{{ companionLabels.shortcutSave }}</button>
            <p v-if="shortcutNotice" role="status">{{ shortcutNotice }}</p>
          </template>
          <label v-if="hasNative" class="toggle">
            <input v-model="allowInsecureHttp" type="checkbox" :disabled="enrolling">
            {{ t('desktop.allowInsecureHttp') }}
          </label>
          <p v-if="state.deviceId" class="device-id">{{ t('desktop.deviceId') }} <code>{{ state.deviceId }}</code></p>
        </div>
      </section>
      <DeviceTransfer v-show="tab === 'transfer'" :active="tab === 'transfer'" :paired="!pairing" :key="state.deviceId" />
      <ClipboardSync
        v-if="hasNative && state.phase === 'approved' && state.deviceId"
        v-show="tab === 'shelf'"
        :key="state.deviceId"
        ref="clipboardSync"
        :active="tab === 'shelf'"
        :device-id="state.deviceId"
        @monitoring="syncMonitoring"
        @copy="copySynced"
      />
    </main>
  </div>
</template>
