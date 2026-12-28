<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import ClipboardSync from './ClipboardSync.vue'
import DeviceTransfer from './DeviceTransfer.vue'
import { hasNative, invoke, listen, type ClipboardValue, type DesktopState } from './bridge'
import {
  addToShelf, builtInSkins, isShelfEntry, maxShelfItems, maxSkinBytes, maxToolChars,
  parseSkin, runTool, screenshotUrl, toolOptions, type ShelfEntry, type Skin, type Tool,
} from './local'

const tabLabels = { shelf: '剪贴板', tools: '小工具', transfer: '传文件', settings: '设置' }
type Tab = keyof typeof tabLabels
type Theme = 'system' | 'light' | 'dark'
const phases: Record<string, string> = {
  unenrolled: '待配对', enrolling: '正在配对', pending: '等待确认', approved: '已配对',
  denied: '配对被拒绝', expired: '邀请已过期', revoked: '配对已撤销', error: '配对失败',
}
const tab = ref<Tab>('shelf')
const state = ref<DesktopState>({ connected: false, phase: 'unenrolled' })
const message = ref('')
const enrollmentFailure = '设备配对失败，请重新生成邀请后重试。'
const notice = computed(() => state.value.lastError ? enrollmentFailure : message.value)
const maxInvitationBytes = 4096
const syncMonitor = ref(false)
const clipboardSync = ref<InstanceType<typeof ClipboardSync> | null>(null)
const collect = ref(readSetting('collect') === 'on')
const toolsEnabled = ref(readSetting('tools') === 'on')
const theme = ref<Theme>(loadTheme())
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
const stateLabel = computed(() => state.value.connected ? '已连接' : phases[state.value.phase] ?? '离线')

const tool = ref<Tool>('json-format')
const input = ref('')
const output = ref('')
const screenshot = ref('')
const capturing = ref(false)
const enrolling = ref(false)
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
    message.value = '本地存储不可用，当前更改只在此窗口有效。'
  }
}
function loadTheme(): Theme {
  const value = readSetting('theme')
  return value === 'light' || value === 'dark' ? value : 'system'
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
watch(theme, value => save('theme', value))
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
  catch { if (hasNative) message.value = '暂时无法读取连接状态。' }
}
function setClipboardMonitoring(enabled: boolean) {
  const version = collectionVersion
  clipboardMonitoring = clipboardMonitoring
    .then(() => {
      if (enabled && (disposed || version !== collectionVersion)) return
      return invoke<void>('set_clipboard_monitoring', { enabled })
    })
    .catch(() => {
      if (!disposed && version === collectionVersion) message.value = '无法更新剪贴板监听设置。'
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
      text: value.text, sourceApp: value.sourceApp.slice(0, 120) || '未知应用',
      originId: value.originId || crypto.randomUUID(), time: Date.now(),
    })
  } catch { message.value = '无法读取这次剪贴板更新。' }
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
    message.value = '已复制到系统剪贴板。'
  } catch { message.value = '无法写入系统剪贴板。' }
}
async function importSkin(event: Event) {
  const control = event.target as HTMLInputElement
  const file = control.files?.[0]
  control.value = ''
  if (!file) return
  try {
    if (file.size > maxSkinBytes) throw new Error('皮肤文件须在 1 KB 以内。')
    const data = parseSkin(await file.text())
    custom.value = data
    save('custom', JSON.stringify(data))
    skinIndex.value = 'custom'
    message.value = '已应用自定义皮肤。'
  } catch (error) { message.value = (error as Error).message }
}
async function enrollFromFile(event: Event) {
  const control = event.target as HTMLInputElement
  const file = control.files?.[0]
  control.value = ''
  if (!file || enrolling.value || !hasNative) return
  if (file.size > maxInvitationBytes) { message.value = '邀请文件须在 4 KB 以内。'; return }
  enrolling.value = true
  message.value = ''
  try {
    await invoke('enroll', { bundle: await file.text() })
    await refreshState()
  } catch { message.value = '无法使用此邀请。请检查文件或重新生成邀请。' }
  finally { enrolling.value = false }
}
async function capture() {
  if (capturing.value) return
  capturing.value = true
  try { screenshot.value = screenshotUrl(await invoke<string>('capture_screen')) }
  catch { message.value = '无法获取截图。请检查系统的屏幕录制权限。' }
  finally { capturing.value = false }
}
async function hide() {
  try { await invoke('hide_window') } catch { message.value = '无法隐藏窗口。' }
}
function convert() {
  try { output.value = runTool(tool.value, input.value); message.value = '' }
  catch { output.value = ''; message.value = '无法处理输入。请检查格式与字符数量。' }
}
function timeLabel(time: number) {
  return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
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
      state.value = { ...state.value, lastError: enrollmentFailure }
    }),
  ])
  for (const subscription of subscriptions) {
    if (subscription.status === 'rejected') message.value = '无法监听桌面状态更新。'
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
      <span class="brand" data-tauri-drag-region><span class="brand-mark" aria-hidden="true">✦</span> 拾光</span>
      <span class="status" :class="{ online: state.connected }"><i aria-hidden="true"></i>{{ stateLabel }}</span>
      <button class="hide-button" type="button" aria-label="隐藏窗口" title="隐藏窗口" :disabled="!hasNative" @click="hide">－</button>
    </header>

    <main>
      <section class="hero" aria-labelledby="hero-title">
        <div class="hero-copy">
          <h1 id="hero-title">{{ pairing ? '连接你的设备' : '桌面随手记' }}</h1>
          <p v-if="pairing">在控制台创建邀请，即可配对此设备。</p>
          <p v-else>剪贴板、离线小工具和设备传输</p>
        </div>
        <div class="mascot" :class="skin.figure" aria-hidden="true">
          <span v-if="skin.figure === 'spark'">✦</span>
          <span v-else class="pet-face"><i></i><i></i><b></b></span>
        </div>
      </section>

      <section v-if="pairing" class="pairing card" aria-label="连接设备">
        <template v-if="code">
          <h2>核对设备验证码</h2>
          <p>请在控制台比对这六位数字，然后确认连接。</p>
          <strong class="verification">{{ code }}</strong>
        </template>
        <template v-else>
          <p v-if="state.phase === 'pending'" role="status">等待控制台确认此设备。</p>
          <p v-else-if="state.phase === 'enrolling'" role="status">正在登记设备…</p>
          <template v-else>
            <p>打开控制台提供的 <code>shiloh://</code> 邀请链接，或导入邀请文件。</p>
            <label class="file-button" :class="{ disabled: enrolling || !hasNative }">
              导入邀请 JSON
              <input type="file" accept=".json,application/json" :disabled="enrolling || !hasNative" @change="enrollFromFile">
            </label>
          </template>
        </template>
      </section>

      <nav class="tabs" aria-label="桌面功能">
        <button v-for="(label, key) in tabLabels" :key="key" type="button" :aria-current="tab === key ? 'page' : undefined" @click="tab = key">{{ label }}</button>
      </nav>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>

      <section v-if="tab === 'shelf'" class="panel" aria-labelledby="shelf-title">
        <div class="section-head">
          <h2 id="shelf-title">本地剪贴板</h2>
          <label class="toggle"><input v-model="collect" type="checkbox"> 自动记录</label>
        </div>
        <p v-if="!collect" class="empty">开启后，本机会保存最近 24 条文本。关闭会清空记录。</p>
        <template v-else>
          <div class="filters">
            <input v-model="search" type="search" maxlength="100" aria-label="筛选剪贴板文本" placeholder="搜索文本">
            <select v-model="source" aria-label="按来源筛选">
              <option value="">所有来源</option>
              <option v-for="app in sources" :key="app" :value="app">{{ app }}</option>
            </select>
          </div>
          <p v-if="!filtered.length" class="empty">{{ shelf.length ? '找不到符合筛选条件的记录。' : '复制一些文本后，记录会显示在这里。' }}</p>
          <ul v-else class="shelf">
            <li v-for="item in filtered" :key="item.originId" class="card">
              <p class="entry">{{ item.text }}</p>
              <div class="entry-meta">
                <span>{{ item.sourceApp }} · {{ timeLabel(item.time) }}</span>
                <button type="button" :disabled="!hasNative" @click="copy(item)">复制</button>
                <button type="button" @click="removeEntry(item.originId)">移除</button>
              </div>
            </li>
          </ul>
          <div class="section-head shelf-footer"><span>仅保存在本机</span><button type="button" :disabled="!shelf.length" @click="clearShelf">清空记录</button></div>
        </template>
        <div class="section-head screenshot-head">
          <h2>本地截图</h2>
          <button type="button" :disabled="!hasNative || capturing" @click="capture">{{ capturing ? '正在截图…' : '截取屏幕' }}</button>
        </div>
        <figure v-if="screenshot" class="screenshot">
          <img :src="screenshot" alt="当前截取的屏幕预览">
          <figcaption><a :href="screenshot" download="shiloh-screenshot.png">保存 PNG</a><button type="button" @click="screenshot = ''">移除预览</button></figcaption>
        </figure>
      </section>

      <section v-else-if="tab === 'tools'" class="panel" aria-labelledby="tools-title">
        <div class="section-head">
          <h2 id="tools-title">离线转换</h2>
          <label class="toggle"><input v-model="toolsEnabled" type="checkbox"> 启用</label>
        </div>
        <p v-if="!toolsEnabled" class="empty">启用后可在此转换 JSON、Base64 和 URL 文本。输入仅在此窗口中处理。</p>
        <form v-else class="tool-form" @submit.prevent="convert">
          <label>选择工具<select v-model="tool"><option v-for="[value, label] in toolOptions" :key="value" :value="value">{{ label }}</option></select></label>
          <label>输入<textarea v-model="input" :maxlength="maxToolChars" rows="4" spellcheck="false"></textarea></label>
          <button class="primary" type="submit">运行</button>
          <label>结果<textarea :value="output" rows="4" readonly></textarea></label>
        </form>
      </section>

      <section v-else-if="tab === 'settings'" class="panel" aria-labelledby="settings-title">
        <h2 id="settings-title">外观</h2>
        <div class="settings-form">
          <label>主题<select v-model="theme"><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></label>
          <label>皮肤<select v-model="skinIndex"><option value="minimal">极简</option><option value="pet">豆包</option><option v-if="custom" value="custom">{{ custom.name }}</option></select></label>
          <label class="file-button">导入皮肤 JSON<input type="file" accept=".json,application/json" @change="importSkin"></label>
          <details>
            <summary>皮肤文件格式</summary>
            <pre>{"version":1,"name":"珊瑚","accent":"coral","figure":"pet"}</pre>
            <p>文件上限 1 KB。配色可选 pine、violet、coral、blue，图案可选 spark、pet。</p>
          </details>
          <p v-if="state.deviceId" class="device-id">设备 ID <code>{{ state.deviceId }}</code></p>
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
