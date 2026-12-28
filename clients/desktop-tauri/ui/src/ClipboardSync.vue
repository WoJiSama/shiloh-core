<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { invoke } from './bridge'

interface Entry {
  entryId: string
  deviceId: string
  sourceApp: string
  text: string
  createdAt: number
}

interface Page {
  cursor: number
  more: boolean
  auto: boolean
  entries: Entry[]
  tombstones: string[]
}

type Command =
  | { action: 'pull'; cursor: number }
  | { action: 'setAuto'; enabled: boolean }
  | { action: 'publish'; mode: 'manual' | 'auto' }
  | { action: 'delete'; entryId: string }

const props = defineProps<{ deviceId: string; active: boolean }>()
const emit = defineEmits<{ monitoring: [enabled: boolean]; copy: [entry: Entry] }>()
const entries = ref<Entry[]>([])
const auto = ref(false)
const hubAuto = ref(false)
const busy = ref(false)
const message = ref('')
const consent = ref(false)
const queueKey = 'shiloh.desktop.clipboard-deletes.' + props.deviceId
const retentionMs = 7 * 24 * 60 * 60 * 1000
const windowMs = 6 * 24 * 60 * 60 * 1000
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const queued = ref(loadDeletes())
const tombstones = new Set<string>()
const now = ref(Date.now())
const shown = computed(() => entries.value.filter(entry =>
  entry.createdAt + retentionMs > now.value && !queued.value.has(entry.entryId)))
let cursor = 0
let disposed = false
let pendingAuto = false
let interval: ReturnType<typeof setInterval>

function loadDeletes(): Map<string, number> {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    if (!Array.isArray(data)) return new Map()
    return new Map(data.filter(item => Array.isArray(item) && typeof item[0] === 'string'
      && uuid.test(item[0]) && typeof item[1] === 'number' && item[1] <= Date.now()).slice(0, 256))
  } catch { return new Map() }
}

function saveDeletes(queue: Map<string, number>) {
  localStorage.setItem(queueKey, JSON.stringify([...queue]))
  queued.value = queue
}

function call<T>(command: Command): Promise<T> {
  return invoke<T>('sync_clipboard', { deviceId: props.deviceId, command })
}

function apply(page: Page) {
  now.value = Date.now()
  const merged = new Map(entries.value
    .filter(entry => entry.createdAt + retentionMs > now.value)
    .map(entry => [entry.entryId, entry]))
  for (const id of page.tombstones) {
    tombstones.add(id)
    merged.delete(id)
  }
  for (const entry of page.entries) {
    if (entry.createdAt + retentionMs > now.value && !tombstones.has(entry.entryId) && !merged.has(entry.entryId)) {
      merged.set(entry.entryId, entry)
    }
  }
  entries.value = [...merged.values()].sort((a, b) => b.createdAt - a.createdAt)
  cursor = page.cursor
  hubAuto.value = page.auto
  if (!page.auto && auto.value) setMonitoring(false)
}

async function pull() {
  // Bound a single refresh so a busy account cannot keep controls locked indefinitely.
  for (let count = 0; count < 32 && !disposed; count += 1) {
    let page: Page
    try { page = await call<Page>({ action: 'pull', cursor }) }
    catch (error) {
      if (cursor === 0 || error !== 'clipboard-http-409') throw error
      cursor = 0
      entries.value = []
      tombstones.clear()
      continue
    }
    if (disposed) return
    if (!Number.isSafeInteger(page.cursor) || page.cursor < cursor || (page.more && page.cursor === cursor)) {
      throw new Error('Invalid clipboard cursor')
    }
    apply(page)
    if (!page.more) return
  }
  if (!disposed) message.value = '还有同步记录，点击刷新继续。'
}

async function flushDeletes() {
  for (const [entryId, started] of [...queued.value].slice(0, 16)) {
    if (disposed) return
    if (started + windowMs >= Date.now()) await call({ action: 'delete', entryId })
    else message.value = '部分离线删除已过期，请刷新后检查。'
    tombstones.add(entryId)
    entries.value = entries.value.filter(entry => entry.entryId !== entryId)
    const remaining = new Map(queued.value)
    remaining.delete(entryId)
    saveDeletes(remaining)
  }
}

function setMonitoring(enabled: boolean) {
  auto.value = enabled
  if (!enabled) pendingAuto = false
  emit('monitoring', enabled)
}

async function run(action: () => Promise<void>) {
  if (busy.value || disposed) return
  busy.value = true
  message.value = ''
  try { await action() }
  catch (error) {
    const filtered = error === 'clipboard-filtered' || error === 'clipboard-http-403'
    if (!(filtered && auto.value)) {
      message.value = filtered
        ? '此剪贴板内容不符合安全规则，未发送。'
        : error === 'clipboard-use-file-transfer' || error === 'clipboard-http-413'
          ? '文本超过 256 KiB 的同步上限。请保存为文件，再使用「传文件」。'
          : '同步暂不可用。已保存的离线删除将在恢复连接后重试。'
    }
  } finally { busy.value = false }
}

function refresh() {
  return run(async () => {
    await flushDeletes()
    await pull()
  })
}

function publish(mode: 'manual' | 'auto') {
  if (mode === 'auto') pendingAuto = false
  return run(async () => {
    await call({ action: 'publish', mode })
    await flushDeletes()
    await pull()
  })
}

function changeAuto(enabled: boolean) {
  return run(async () => {
    if (!enabled) setMonitoring(false)
    await call({ action: 'setAuto', enabled })
    if (disposed) {
      if (enabled) await call({ action: 'setAuto', enabled: false })
      return
    }
    hubAuto.value = enabled
    setMonitoring(enabled)
    consent.value = false
    if (enabled) await pull()
  })
}

function remove(entryId: string) {
  return run(async () => {
    const next = new Map(queued.value)
    if (next.size >= 256) throw new Error('Deletion queue is full')
    next.set(entryId, Date.now())
    saveDeletes(next)
    await flushDeletes()
    await pull()
  })
}

function clipboardChanged() {
  if (!auto.value || disposed) return
  if (busy.value) pendingAuto = true
  else void publish('auto')
}

function shortcut(event: KeyboardEvent) {
  if (props.active && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey &&
      event.code === 'KeyC' && !event.repeat && !event.isComposing) {
    event.preventDefault()
    void publish('manual')
  }
}

onMounted(() => {
  window.addEventListener('keydown', shortcut)
  interval = setInterval(() => {
    now.value = Date.now()
    if (busy.value) return
    if (auto.value && pendingAuto) void publish('auto')
    else if (auto.value || queued.value.size) void refresh()
  }, 5000)
})
onUnmounted(() => {
  disposed = true
  window.removeEventListener('keydown', shortcut)
  clearInterval(interval)
  if (auto.value) {
    setMonitoring(false)
    void call({ action: 'setAuto', enabled: false }).catch(() => {})
  }
})

defineExpose({ clipboardChanged })
</script>

<template>
  <section class="clipboard-sync card" aria-labelledby="clipboard-sync-title">
    <h2 id="clipboard-sync-title">设备剪贴板同步</h2>
    <p>每条文本上限 256 KiB。其他设备可以离线，恢复连接后可从 Hub 同步最近 7 天的记录。</p>
    <div class="clipboard-sync-actions">
      <button type="button" :disabled="busy" title="Alt+Shift+C" @click="publish('manual')">发送当前文本</button>
      <button type="button" :disabled="busy" @click="refresh">刷新同步列表</button>
      <button v-if="auto || hubAuto" type="button" :disabled="busy" @click="changeAuto(false)">关闭自动发送</button>
      <button v-if="!auto" type="button" :disabled="busy" @click="consent = !consent">设置自动发送</button>
    </div>
    <p v-if="auto">此设备已开启自动发送。</p>
    <div v-if="consent && !auto">
      <p>开启后，此设备新复制且通过安全检查的文本会发送到已配对的 Hub。接收的文本需要手动复制。</p>
      <button type="button" :disabled="busy" @click="changeAuto(true)">同意并开启自动发送</button>
    </div>
    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="queued.size">等待同步的删除记录 {{ queued.size }} 条</p>
    <ul v-if="shown.length" class="shelf">
      <li v-for="item in shown" :key="item.entryId" class="card">
        <p class="entry">{{ item.text }}</p>
        <div class="entry-meta">
          <span>{{ item.sourceApp }} · {{ item.deviceId === deviceId ? '本机' : item.deviceId }} · {{ new Date(item.createdAt).toLocaleString() }}</span>
          <button v-if="item.deviceId !== deviceId" type="button" @click="emit('copy', item)">复制同步文本</button>
          <button type="button" :disabled="busy" @click="remove(item.entryId)">删除同步记录</button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.clipboard-sync { margin-block: 1rem; padding: 1rem; }
.clipboard-sync-actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-block: .75rem; }
.clipboard-sync .entry-meta { overflow-wrap: anywhere; flex-wrap: wrap; }
</style>
