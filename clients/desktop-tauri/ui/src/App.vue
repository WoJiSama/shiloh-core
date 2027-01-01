<script setup lang="ts">
import { RawContent, useUiPreferences } from '../../../../packages/console/src/shared-ui/index'

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { clampPetOpacity, clampPetSize, useCompanionText, type CaptureResult } from './companion'
import ClipboardSync from './ClipboardSync.vue'
import DeviceTransfer from './DeviceTransfer.vue'
import HesperaMark from './HesperaMark.vue'
import { invitationProtocol } from './invitation'
import {
  hasNative, invoke, listen,
  type ClipboardValue, type DesktopState, type PetPrefs, type UpdateCheckResult, type UpdateInfo, type UpdateProgress,
} from './bridge'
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
const enrollmentErrorKeys = {
  'enroll-invite-size': 'desktop.invitationSize',
  'enroll-invite-format': 'desktop.enrollFormatError',
  'enroll-https-required': 'desktop.enrollHttpsError',
  'enroll-invite-expired': 'desktop.enrollExpiredError',
  'enroll-already-paired': 'desktop.enrollAlreadyPaired',
  'enroll-vault-unavailable': 'desktop.enrollVaultError',
  'enroll-vault-legacy-locked': 'desktop.enrollVaultLegacyLocked',
  'enroll-identity-invalid': 'desktop.enrollIdentityInvalid',
  'enroll-hub-unreachable': 'desktop.enrollHubUnreachable',
  'enroll-hub-rejected': 'desktop.enrollHubRejected',
} as const
const vaultErrorCodes = new Set(['enroll-vault-unavailable', 'enroll-vault-legacy-locked', 'enroll-identity-invalid'])
type EnrollmentErrorCode = keyof typeof enrollmentErrorKeys
function mapEnrollmentError(raw: unknown, fallbackKey: 'desktop.invitationFail' | 'desktop.enrollFailure'): string {
  const code = typeof raw === 'string'
    ? raw.trim()
    : (raw instanceof Error ? raw.message.trim() : '')
  if (code in enrollmentErrorKeys) {
    return t(enrollmentErrorKeys[code as EnrollmentErrorCode])
  }
  return t(fallbackKey)
}
const notice = computed(() =>
  state.value.lastError && state.value.lastError !== 'enroll-reconnecting'
    ? mapEnrollmentError(state.value.lastError, 'desktop.enrollFailure')
    : message.value,
)
const maxInvitationBytes = 4096
const syncMonitor = ref(false)
const clipboardSync = ref<InstanceType<typeof ClipboardSync> | null>(null)
const enrollmentEpoch = computed(() => {
  const epoch = state.value.enrollmentEpoch
  return epoch && /^[a-f0-9]{64}$/.test(epoch) ? epoch : undefined
})
const collect = ref(false)
const toolsEnabled = ref(readSetting('tools') === 'on')
const custom = ref<Skin | null>(loadSkin())
const skinIndex = ref(readSetting('skin') === 'custom' && custom.value ? 'custom' : readSetting('skin') === 'pet' ? 'pet' : 'minimal')
const skin = computed(() => skinIndex.value === 'custom' && custom.value ? custom.value : builtInSkins[skinIndex.value === 'pet' ? 1 : 0]!)
const shelf = ref<ShelfEntry[]>([])
const search = ref('')
const source = ref('')
const sources = computed(() => [...new Set(shelf.value.map(item => item.sourceApp))])
const filtered = computed(() => shelf.value.filter(item => (!source.value || item.sourceApp === source.value) &&
  item.text.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase())))
const pairing = computed(() => state.value.phase !== 'approved')
const pairedOffline = computed(() => state.value.phase === 'error' && Boolean(state.value.deviceId))
const vaultBlocked = computed(() =>
  state.value.phase === 'error' && !state.value.deviceId && vaultErrorCodes.has(state.value.lastError ?? ''),
)
const legacyVaultLocked = computed(() => vaultBlocked.value && state.value.lastError === 'enroll-vault-legacy-locked')
const showPairingForm = computed(() => !pairedOffline.value && (!vaultBlocked.value || legacyVaultLocked.value))
const code = computed(() => state.value.phase === 'pending' && /^\d{6}$/.test(state.value.verificationCode ?? '') ? state.value.verificationCode : '')
const stateLabel = computed(() => {
  if (state.value.connected) return t('desktop.paired')
  if (pairedOffline.value) return t('desktop.enrollReconnecting')
  return phases.value[state.value.phase] ?? t('common.offline')
})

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
const lastEnrollErrorCode = ref('')
const maxPastedInvitationBytes = 6000
const allowInsecureHttp = ref(false)
const pendingEnrollmentLink = ref(false)
function isHttpEnrollmentError(raw: unknown): boolean {
  const code = typeof raw === 'string' ? raw.trim() : (raw instanceof Error ? raw.message.trim() : '')
  return code === 'enroll-https-required' || /https[-_ ]?required|insecure[-_ ]?http|not[-_ ]?https/i.test(code)
}
const isHttpInvite = computed(() => invitationProtocol(inviteText.value) === 'http:')
const showInlineHttpOption = computed(() =>
  pendingEnrollmentLink.value || isHttpInvite.value || isHttpEnrollmentError(lastEnrollErrorCode.value) || isHttpEnrollmentError(state.value.lastError),
)

const appVersion = ref('')
const updateInfo = ref<UpdateInfo | null>(null)
const updateProgress = ref<UpdateProgress | null>(null)
const checkingUpdate = ref(false)
const installingUpdate = ref(false)
const updateChecked = ref(false)
const updateError = ref('')
const updateCard = ref<HTMLElement>()
const autostart = ref(false)
const autostartBusy = ref(false)
const petSize = ref(72)
const petOpacity = ref(1)
const petPassthrough = ref(false)
const confirmingUnpair = ref(false)
const unpairing = ref(false)

const updateReady = computed(() => Boolean(updateInfo.value?.available && updateInfo.value.version))
const updatePercent = computed(() => {
  const progress = updateProgress.value
  if (!progress) return undefined
  if (progress.stage === 'installing' || progress.stage === 'restarting') return 100
  if (progress.total && progress.total > 0) {
    return Math.min(100, Math.max(0, Math.round((progress.downloaded / progress.total) * 100)))
  }
  return undefined
})
const updateProgressLabel = computed(() => {
  const stage = updateProgress.value?.stage
  if (stage === 'restarting') return t('desktop.restartingUpdate')
  if (stage === 'installing') return t('desktop.installingUpdate')
  const percent = updatePercent.value
  return percent !== undefined ? t('desktop.downloadingPercent', { percent }) : t('desktop.downloadingUpdate')
})

let disposed = false
let reading = false
let settingsLoaded = false
let collectionVersion = 0
let stateVersion = 0
let anotherClipboardEvent = false
let clipboardListening = false
let clipboardMonitoring = Promise.resolve()
let shelfScope: string | undefined
let restoringShelf = false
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
function shelfSetting(name: string) {
  return shelfScope && shelfScope !== 'local' ? name + '.' + shelfScope : name
}
function loadShelf(): ShelfEntry[] {
  if (!collect.value) return []
  const stored = readSetting(shelfSetting('shelf'))
  if (!stored || stored.length > 1_250_000) return []
  try {
    const entries: unknown = JSON.parse(stored)
    return Array.isArray(entries) ? entries.slice(0, maxShelfItems).filter(isShelfEntry) : []
  } catch { return [] }
}
function applyPetPrefs(raw: unknown) {
  if (!raw || typeof raw !== 'object') return
  const prefs = raw as Partial<PetPrefs>
  if (typeof prefs.size === 'number') petSize.value = clampPetSize(prefs.size, petSize.value)
  if (typeof prefs.opacity === 'number') petOpacity.value = clampPetOpacity(prefs.opacity, petOpacity.value)
  if (typeof prefs.passthrough === 'boolean') petPassthrough.value = prefs.passthrough
}
async function loadSettingsData() {
  if (!hasNative || disposed) return
  const [shortcutRes, versionRes, autostartRes, prefsRes] = await Promise.allSettled([
    shortcut.value ? Promise.resolve(shortcut.value) : invoke<string>('commander_shortcut'),
    invoke<string>('app_version'),
    invoke<boolean>('autostart_enabled'),
    invoke<PetPrefs>('pet_prefs'),
  ])
  if (disposed) return
  if (shortcutRes.status === 'fulfilled' && typeof shortcutRes.value === 'string') shortcut.value = shortcutRes.value
  if (versionRes.status === 'fulfilled' && typeof versionRes.value === 'string') appVersion.value = versionRes.value
  if (autostartRes.status === 'fulfilled' && typeof autostartRes.value === 'boolean') autostart.value = autostartRes.value
  if (prefsRes.status === 'fulfilled') applyPetPrefs(prefsRes.value)
  settingsLoaded = true
}
watch(tab, value => {
  if (value === 'settings' && hasNative) {
    if (!settingsLoaded) void loadSettingsData()
    else if (!shortcut.value) {
      void invoke<string>('commander_shortcut').then(v => {
        if (!disposed && typeof v === 'string') shortcut.value = v
      }).catch(() => {})
    }
  }
})
watch(() => state.value.phase, phase => {
  if (phase === 'unenrolled') confirmingUnpair.value = false
})
watch(skinIndex, value => save('skin', value))
watch(toolsEnabled, value => {
  save('tools', value ? 'on' : 'off')
  if (!value) { input.value = ''; output.value = '' }
})
watch(collect, value => {
  if (restoringShelf) return
  collectionVersion += 1
  save(shelfSetting('collect'), value ? 'on' : 'off')
  if (!value) clearShelf()
  if (clipboardListening) setClipboardMonitoring(value || syncMonitor.value)
}, { flush: 'sync' })
watch(shelf, value => {
  if (!restoringShelf) save(shelfSetting('shelf'), JSON.stringify(value))
}, { flush: 'sync' })
watch(sources, values => {
  if (source.value && !values.includes(source.value)) source.value = ''
})
watch([tool, input], () => { output.value = '' })

function clearShelf() { shelf.value = []; source.value = ''; search.value = '' }
function removeEntry(originId: string) { shelf.value = shelf.value.filter(item => item.originId !== originId) }

function restoreShelf() {
  const next = enrollmentEpoch.value ?? 'local'
  if (shelfScope === next) return
  restoringShelf = true
  collectionVersion += 1
  anotherClipboardEvent = false
  ownOrigins.clear()
  syncMonitor.value = false
  if (next !== 'local') {
    try {
      localStorage.removeItem('shiloh.desktop.shelf')
      localStorage.removeItem('shiloh.desktop.collect')
    } catch { /* Storage may be disabled. */ }
  }
  if (shelfScope) {
    input.value = ''
    output.value = ''
    screenshot.value = ''
  }
  shelfScope = next
  clearShelf()
  collect.value = readSetting(shelfSetting('collect')) === 'on'
  shelf.value = loadShelf()
  restoringShelf = false
  if (clipboardListening) setClipboardMonitoring(collect.value)
}

function applyState(value: DesktopState) {
  state.value = value
  restoreShelf()
}

async function refreshState() {
  const version = stateVersion
  try {
    const current = await invoke<DesktopState>('desktop_state')
    if (!disposed && stateVersion === version) applyState(current)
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
  } catch { if (version === collectionVersion && !disposed) message.value = t('desktop.clipboardReadFail') }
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
async function submitInvitation(raw: string, limit: number, retryLink = false): Promise<boolean> {
  const payload = raw.trim()
  if ((!payload && !retryLink) || enrolling.value || !hasNative) return false
  if (payload.length > limit) { message.value = t('desktop.invitationSize'); return false }
  enrolling.value = true
  message.value = ''
  if (state.value.lastError) state.value = { ...state.value, lastError: undefined }
  try {
    await (retryLink
      ? invoke('retry_enrollment_link', { allowInsecureHttp: allowInsecureHttp.value })
      : invoke('enroll', { bundle: payload, ...(allowInsecureHttp.value ? { allowInsecureHttp: true } : {}) }))
    lastEnrollErrorCode.value = ''
    pendingEnrollmentLink.value = false
    allowInsecureHttp.value = false
    await refreshState()
    return true
  } catch (error) {
    lastEnrollErrorCode.value = typeof error === 'string'
      ? error.trim()
      : (error instanceof Error ? error.message.trim() : '')
    message.value = mapEnrollmentError(error, 'desktop.invitationFail')
    if (retryLink) await refreshPendingEnrollmentLink()
    return false
  }
  finally { enrolling.value = false }
}
async function enrollFromText() {
  const ok = await submitInvitation(inviteText.value, maxPastedInvitationBytes)
  if (ok) inviteText.value = ''
}
async function refreshPendingEnrollmentLink() {
  const pending = await invoke<boolean>('pending_enrollment_link').catch(() => false)
  if (!disposed) pendingEnrollmentLink.value = pending === true
}
async function retryHttpEnrollment() {
  if (inviteText.value.trim()) await enrollFromText()
  else if (pendingEnrollmentLink.value) await submitInvitation('', maxPastedInvitationBytes, true)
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
  const ok = await submitInvitation(text, maxPastedInvitationBytes)
  if (ok) inviteText.value = ''
  else inviteText.value = text.trim()
}
async function enrollFromFile(event: Event) {
  const control = event.target as HTMLInputElement
  const file = control.files?.[0]
  control.value = ''
  if (!file || enrolling.value || !hasNative) return
  if (file.size > maxInvitationBytes) { message.value = t('desktop.invitationSize'); return }
  const text = await file.text()
  if (!await submitInvitation(text, maxInvitationBytes) && invitationProtocol(text) === 'http:') {
    inviteText.value = text.trim()
  }
}
async function capture() {
  if (capturing.value) return
  const scope = shelfScope
  capturing.value = true
  try {
    const result = await invoke<CaptureResult>('capture_screen')
    if (scope === shelfScope) screenshot.value = screenshotUrl(result.png)
  } catch (error) { if (scope === shelfScope && error !== 'capture-cancelled') message.value = t('desktop.captureFail') }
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
async function openCommander() {
  try { await invoke('open_companion_window', { target: 'commander' }) }
  catch { message.value = companionLabels.value.failed }
}
async function resetPetPosition() {
  try {
    const next = await invoke<PetPrefs>('pet_reset_position')
    applyPetPrefs(next)
    message.value = t('desktop.resetPetPositionDone')
  } catch { message.value = companionLabels.value.failed }
}
async function checkUpdate() {
  if (checkingUpdate.value || !hasNative) return
  checkingUpdate.value = true
  updateError.value = ''
  try {
    const info = await invoke<UpdateInfo>('check_update')
    if (disposed) return
    if (info && typeof info === 'object') {
      applyUpdateInfo(info)
    } else {
      updateError.value = t('desktop.updateFail')
    }
  } catch (error) {
    showUpdateError(error)
  } finally {
    checkingUpdate.value = false
  }
}
function applyUpdateInfo(info: UpdateInfo) {
  updateInfo.value = info
  if (info.currentVersion) appVersion.value = info.currentVersion
  updateChecked.value = true
  updateError.value = ''
}
function showUpdateError(code: unknown) {
  updateInfo.value = null
  updateChecked.value = false
  updateError.value = t(code === 'update-check-timeout' ? 'desktop.updateCheckTimeout'
    : code === 'update-endpoint-invalid' || code === 'update-unavailable' ? 'desktop.updateSourceUnavailable'
      : 'desktop.updateFail')
}
async function showTrayUpdateResult(result: UpdateCheckResult) {
  if (disposed || !result) return
  if (result.status === 'error') showUpdateError(result.code)
  else if (result.status === 'available' || result.status === 'current') applyUpdateInfo(result.info)
  else return
  tab.value = 'settings'
  await nextTick()
  updateCard.value?.scrollIntoView?.({ block: 'nearest' })
}
async function installUpdate() {
  if (installingUpdate.value || !hasNative) return
  installingUpdate.value = true
  updateError.value = ''
  try {
    await invoke('install_update')
  } catch {
    installingUpdate.value = false
    updateProgress.value = null
    updateError.value = t('desktop.updateFail')
  }
}
async function onAutostartChange(event: Event) {
  const inputEl = event.currentTarget as HTMLInputElement
  const desired = inputEl.checked
  if (autostartBusy.value || !hasNative) return
  autostartBusy.value = true
  try {
    const next = await invoke<boolean>('set_autostart', { enabled: desired })
    autostart.value = typeof next === 'boolean' ? next : desired
  } catch {
    inputEl.checked = autostart.value
    message.value = t('desktop.autostartFail')
  } finally {
    autostartBusy.value = false
  }
}
function onPetSizeInput(event: Event) {
  petSize.value = clampPetSize(Number((event.currentTarget as HTMLInputElement).value), petSize.value)
}
async function onPetSizeCommit(event: Event) {
  const next = clampPetSize(Number((event.currentTarget as HTMLInputElement).value), petSize.value)
  petSize.value = next
  try { applyPetPrefs(await invoke<PetPrefs>('set_pet_prefs', { prefs: { size: next } })) }
  catch { /* ignore */ }
}
function onPetOpacityInput(event: Event) {
  petOpacity.value = clampPetOpacity(Number((event.currentTarget as HTMLInputElement).value) / 100, petOpacity.value)
}
async function onPetOpacityCommit(event: Event) {
  const next = clampPetOpacity(Number((event.currentTarget as HTMLInputElement).value) / 100, petOpacity.value)
  petOpacity.value = next
  try { applyPetPrefs(await invoke<PetPrefs>('set_pet_prefs', { prefs: { opacity: next } })) }
  catch { /* ignore */ }
}
async function onPetPassthroughChange(event: Event) {
  const inputEl = event.currentTarget as HTMLInputElement
  const desired = inputEl.checked
  try {
    const applied = await invoke<boolean>('pet_set_passthrough', { enabled: desired })
    petPassthrough.value = typeof applied === 'boolean' ? applied : desired
  } catch {
    inputEl.checked = petPassthrough.value
    message.value = companionLabels.value.failed
  }
}
async function performUnpair() {
  if (unpairing.value || !hasNative) return
  unpairing.value = true
  try {
    await invoke('unpair_device')
    confirmingUnpair.value = false
    await refreshState()
    message.value = t('desktop.unpairDone')
  } catch {
    message.value = t('desktop.unpairFail')
  } finally {
    unpairing.value = false
  }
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

function onStorage(event: StorageEvent) {
  if (event.key === 'shiloh-ui-theme' && (event.newValue === 'light' || event.newValue === 'dark')) {
    setTheme(event.newValue)
  } else if (event.key === 'shiloh-ui-locale' && (event.newValue === 'zh-CN' || event.newValue === 'en-US')) {
    setLocale(event.newValue)
  }
}

onMounted(async () => {
  window.addEventListener('storage', onStorage)
  if (!hasNative) { restoreShelf(); return }
  const subscriptions = await Promise.allSettled([
    listen<DesktopState>('desktop-state', value => {
      if (disposed) return
      stateVersion += 1
      applyState(value)
    }),
    listen<null>('clipboard-changed', () => {
      clipboardSync.value?.clipboardChanged()
      void onClipboardChanged()
    }),
    listen<string>('desktop-enrollment-error', raw => {
      if (disposed) return
      stateVersion += 1
      const code = typeof raw === 'string' && raw.trim() ? raw.trim() : 'unknown'
      lastEnrollErrorCode.value = code
      state.value = { ...state.value, lastError: code }
      if (isHttpEnrollmentError(code)) void refreshPendingEnrollmentLink()
    }),
    listen<UpdateInfo>('update-available', value => {
      if (disposed || !value || typeof value !== 'object') return
      applyUpdateInfo(value)
    }),
    listen<UpdateCheckResult>('update-check-result', value => {
      void showTrayUpdateResult(value)
      void invoke('take_update_check_result').catch(() => {})
    }),
    listen<UpdateProgress>('update-progress', value => {
      if (disposed || !value || typeof value !== 'object') return
      updateProgress.value = value
      installingUpdate.value = true
    }),
    listen<PetPrefs>('pet-prefs', value => {
      if (disposed) return
      applyPetPrefs(value)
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
    await Promise.allSettled([
      refreshState(),
      refreshPendingEnrollmentLink(),
      invoke<UpdateCheckResult | null>('take_update_check_result').then(result => result && showTrayUpdateResult(result)),
    ])
  }
})
onUnmounted(() => {
  disposed = true
  window.removeEventListener('storage', onStorage)
  if (clipboardListening) setClipboardMonitoring(false)
  unlisteners.forEach(stop => stop())
})
</script>

<template>
  <div class="shell" :data-theme="theme" :data-accent="skin.accent">
    <header class="titlebar" data-tauri-drag-region>
      <span class="brand" data-tauri-drag-region><span class="brand-mark" aria-hidden="true"><HesperaMark variant="mono" /></span> Hespera</span>
      <button type="button" :aria-label="t('shell.language')" @click="setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')">{{ locale === 'zh-CN' ? 'EN' : '中文' }}</button>
      <span class="status" :class="{ online: state.connected }"><i aria-hidden="true"></i>{{ stateLabel }}</span>
      <button class="hide-button" type="button" :aria-label="t('desktop.hide')" :title="t('desktop.hide')" :disabled="!hasNative" @click="hide">－</button>
    </header>

    <main>
      <section class="hero" aria-labelledby="hero-title">
        <div class="hero-copy">
          <h1 id="hero-title">{{ pairedOffline ? t('desktop.pairedOfflineTitle') : vaultBlocked ? t('desktop.vaultBlockedTitle') : pairing ? t('desktop.title') : t('desktop.notes') }}</h1>
          <p v-if="pairedOffline">{{ t('desktop.pairedOfflineHint') }}</p>
          <p v-else-if="vaultBlocked">{{ t('desktop.vaultPreservedHint') }}</p>
          <p v-else-if="pairing">{{ t('desktop.setup') }}</p>
          <p v-else>{{ t('desktop.subtitle') }}</p>
          <div v-if="!pairing && hasNative" class="hero-actions">
            <button type="button" class="hero-pill" data-testid="hero-commander" @click="openCommander">{{ t('desktop.heroCommander') }}</button>
            <button type="button" class="hero-pill" data-testid="hero-toggle-pet" @click="togglePet">{{ t('desktop.heroTogglePet') }}</button>
            <button type="button" class="hero-pill" data-testid="hero-reset-pet" @click="resetPetPosition">{{ t('desktop.heroResetPet') }}</button>
          </div>
        </div>
        <div class="mascot" :class="skin.figure" aria-hidden="true">
          <HesperaMark v-if="skin.figure === 'spark'" />
          <span v-else class="pet-face"><i></i><i></i><b></b></span>
        </div>
      </section>

      <section v-if="pairing" class="pairing card" :aria-label="t('desktop.connect')">
        <template v-if="code">
          <h2>{{ t('desktop.checkCode') }}</h2>
          <p>{{ t('desktop.codeHint') }}</p>
          <strong class="verification">{{ code }}</strong>
        </template>
        <template v-else-if="pairedOffline">
          <p role="status">{{ t('desktop.pairedOfflineHint') }}</p>
          <p v-if="state.deviceId" class="device-id">{{ t('desktop.deviceId') }} <code>{{ state.deviceId }}</code></p>
        </template>
        <template v-else-if="!showPairingForm">
          <p role="status">{{ t('desktop.vaultPreservedHint') }}</p>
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
              <div v-if="showInlineHttpOption" class="inline-http-option" data-testid="inline-http-option">
                <label class="toggle">
                  <input v-model="allowInsecureHttp" type="checkbox" data-testid="inline-http-toggle" :disabled="enrolling">
                  {{ t('desktop.allowInsecureHttp') }}
                </label>
                <p class="muted">{{ t('desktop.localHttpHint') }}</p>
                <button
                  type="button"
                  class="inline-http-retry"
                  data-testid="inline-http-retry"
                  :disabled="enrolling || !hasNative || !allowInsecureHttp || (!inviteText.trim() && !pendingEnrollmentLink)"
                  @click="retryHttpEnrollment"
                >
                  {{ t('desktop.retryConnection') }}
                </button>
              </div>
            </div>
          </template>
        </template>
      </section>

      <nav class="tabs" :aria-label="t('desktop.features')">
        <button v-for="(label, key) in tabLabels" :key="key" type="button" :aria-current="tab === key ? 'page' : undefined" @click="tab = key">
          {{ label }}<span v-if="key === 'settings' && updateReady" class="tab-dot" aria-hidden="true"></span>
        </button>
      </nav>
      <div v-if="updateReady && tab !== 'settings'" class="update-banner" data-testid="update-banner" role="status">
        <span>{{ t('desktop.updateBanner', { version: updateInfo!.version! }) }}</span>
        <button type="button" @click="tab = 'settings'">{{ t('desktop.viewUpdate') }}</button>
      </div>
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
          <figcaption><a :href="screenshot" download="hespera-screenshot.png">{{ t('desktop.savePng') }}</a><button type="button" @click="screenshot = ''">{{ t('desktop.clearPreview') }}</button></figcaption>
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
        <div class="settings-stack">
          <div class="card settings-card">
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
            </div>
          </div>

          <div v-if="hasNative" ref="updateCard" class="card settings-card" data-testid="update-card">
            <div class="section-head">
              <h2>{{ t('desktop.updates') }}</h2>
              <span v-if="appVersion || updateInfo?.currentVersion" class="version-pill" data-testid="app-version">
                {{ t('desktop.currentVersion', { version: appVersion || updateInfo?.currentVersion || '' }) }}
              </span>
            </div>
            <div class="settings-form">
              <div class="invite-actions">
                <button type="button" data-testid="check-update-btn" :disabled="checkingUpdate || installingUpdate" @click="checkUpdate">
                  {{ checkingUpdate ? t('desktop.checkingUpdate') : t('desktop.checkUpdate') }}
                </button>
              </div>
              <template v-if="updateReady">
                <p class="update-title" data-testid="update-available-title">{{ t('desktop.updateAvailable', { version: updateInfo!.version! }) }}</p>
                <p v-if="updateInfo?.notes" class="muted update-notes">{{ updateInfo.notes }}</p>
                <div v-if="installingUpdate || updateProgress" class="progress-block" data-testid="update-progress">
                  <p class="muted">{{ updateProgressLabel }}</p>
                  <div class="progress-track" role="progressbar" :aria-valuenow="updatePercent" aria-valuemin="0" aria-valuemax="100">
                    <span class="progress-fill" :class="{ indeterminate: updatePercent === undefined }" :style="{ width: (updatePercent ?? 40) + '%' }"></span>
                  </div>
                </div>
                <button type="button" class="primary" data-testid="install-update-btn" :disabled="installingUpdate" @click="installUpdate">
                  {{ t('desktop.installUpdate') }}
                </button>
              </template>
              <p v-else-if="updateChecked && !updateError" class="muted" role="status">{{ t('desktop.upToDate') }}</p>
              <p v-if="updateError" class="muted" role="status">{{ updateError }}</p>
            </div>
          </div>

          <div v-if="hasNative" class="card settings-card">
            <h2>{{ t('desktop.companionSettings') }}</h2>
            <div class="settings-form">
              <div class="invite-actions">
                <button type="button" @click="togglePet">{{ t('desktop.togglePet') }}</button>
                <button type="button" data-testid="settings-pet-reset-pos" @click="resetPetPosition">{{ t('desktop.resetPetPosition') }}</button>
              </div>
              <label class="slider-field">
                <span class="section-head"><span>{{ t('desktop.petSize') }}</span><code>{{ petSize }}px</code></span>
                <input type="range" min="48" max="144" step="4" :value="petSize" data-testid="settings-pet-size" @input="onPetSizeInput" @change="onPetSizeCommit">
              </label>
              <label class="slider-field">
                <span class="section-head"><span>{{ t('desktop.petOpacity') }}</span><code>{{ Math.round(petOpacity * 100) }}%</code></span>
                <input type="range" min="35" max="100" step="5" :value="Math.round(petOpacity * 100)" data-testid="settings-pet-opacity" @input="onPetOpacityInput" @change="onPetOpacityCommit">
              </label>
              <label class="toggle">
                <input type="checkbox" :checked="petPassthrough" data-testid="settings-pet-passthrough" @change="onPetPassthroughChange">
                {{ t('desktop.petPassthrough') }}
              </label>
              <p class="muted">{{ t('desktop.petPassthroughHint') }}</p>
              <label>{{ companionLabels.shortcut }}<input v-model="shortcut" maxlength="64" :placeholder="companionLabels.shortcutHint"></label>
              <button type="button" :disabled="!shortcut.trim()" @click="saveShortcut">{{ companionLabels.shortcutSave }}</button>
              <p v-if="shortcutNotice" role="status">{{ shortcutNotice }}</p>
            </div>
          </div>

          <div v-if="hasNative" class="card settings-card">
            <h2>{{ t('desktop.startup') }}</h2>
            <div class="settings-form">
              <label class="toggle">
                <input type="checkbox" :checked="autostart" :disabled="autostartBusy" data-testid="autostart-toggle" @change="onAutostartChange">
                {{ t('desktop.autostart') }}
              </label>
            </div>
          </div>

          <div v-if="hasNative && state.phase !== 'unenrolled'" class="card settings-card" data-testid="pairing-card">
            <h2>{{ t('desktop.pairingSection') }}</h2>
            <div class="settings-form">
              <p v-if="state.deviceId" class="device-id">{{ t('desktop.deviceId') }} <code>{{ state.deviceId }}</code></p>
              <p v-if="state.credentialStorage" class="muted" data-testid="credential-storage">{{ t(state.credentialStorage === 'privateFile' ? 'desktop.privateFileStorage' : 'desktop.systemKeyringStorage') }}</p>
              <p v-if="state.hubProtocol === 'http'" class="muted">{{ t('desktop.plaintextPairing') }}</p>
              <template v-if="!confirmingUnpair">
                <button type="button" class="danger" data-testid="unpair-button" :disabled="unpairing" @click="confirmingUnpair = true">
                  {{ t('desktop.unpair') }}
                </button>
              </template>
              <div v-else class="unpair-confirm" data-testid="unpair-confirm-box">
                <p>{{ t('desktop.unpairConfirmText') }}</p>
                <div class="invite-actions">
                  <button type="button" class="danger" data-testid="unpair-confirm-button" :disabled="unpairing" @click="performUnpair">
                    {{ unpairing ? t('desktop.unpairing') : t('desktop.unpairConfirm') }}
                  </button>
                  <button type="button" data-testid="unpair-cancel-button" :disabled="unpairing" @click="confirmingUnpair = false">
                    {{ t('desktop.unpairCancel') }}
                  </button>
                </div>
              </div>
            </div>
          </div>
          <p v-else-if="state.deviceId" class="device-id">{{ t('desktop.deviceId') }} <code>{{ state.deviceId }}</code></p>
        </div>
      </section>
      <DeviceTransfer v-show="tab === 'transfer'" :active="tab === 'transfer'" :paired="!pairing"
        :key="enrollmentEpoch ?? state.deviceId" :enrollment-epoch="enrollmentEpoch" />
      <ClipboardSync
        v-if="hasNative && state.phase === 'approved' && state.deviceId && enrollmentEpoch"
        v-show="tab === 'shelf'"
        :key="enrollmentEpoch"
        ref="clipboardSync"
        :active="tab === 'shelf'"
        :device-id="state.deviceId"
        :enrollment-epoch="enrollmentEpoch"
        @monitoring="syncMonitoring"
        @copy="copySynced"
      />
    </main>
  </div>
</template>
