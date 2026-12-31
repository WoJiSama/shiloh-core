<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { createWorkflowWatchOutput } from './panelWatchOutput'

const props = defineProps<{ runId: string; nodeId: string; en: boolean; dark: boolean }>()
const emit = defineEmits<{ close: [] }>()
const t = (english: string, chinese: string) => props.en ? english : chinese
const terminal = ref<HTMLElement>()
const dialog = ref<HTMLDialogElement>()
const status = ref<'connecting' | 'live' | 'reconnecting' | 'closed'>('connecting')
const output = createWorkflowWatchOutput()
const { lines } = output
let source: EventSource | undefined

function disconnect() {
  source?.close()
  source = undefined
  output.reset()
}
function close() {
  disconnect()
  emit('close')
}

watch(() => [props.runId, props.nodeId] as const, async ([runId, nodeId], _, cleanup) => {
  let current = true
  cleanup(() => { current = false; disconnect() })
  disconnect()
  status.value = 'connecting'
  await nextTick()
  if (!current) return
  if (!dialog.value?.open) dialog.value?.showModal?.()
  if (!runId || !nodeId || typeof EventSource === 'undefined') { status.value = 'closed'; return }
  const query = new URLSearchParams({ runId, nodeId })
  const connection = new EventSource('/api/workflows/watch?' + query.toString())
  source = connection
  let opened = false
  connection.onopen = () => {
    if (source !== connection) return
    if (opened) output.reconnect()
    opened = true
    status.value = 'live'
  }
  connection.onerror = () => {
    if (source !== connection) return
    status.value = connection.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting'
  }
  connection.onmessage = event => {
    if (source !== connection) return
    const element = terminal.value
    const atEnd = !element || element.scrollHeight - element.scrollTop - element.clientHeight < 30
    output.receive(event.data)
    if (atEnd) void nextTick(() => { if (terminal.value && source === connection) terminal.value.scrollTop = terminal.value.scrollHeight })
  }
}, { immediate: true })

onBeforeUnmount(disconnect)
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="watch" :class="{ dark }" data-testid="workflow-watch" aria-labelledby="workflow-watch-title"
      @cancel.prevent="close" @click.self="close">
      <div class="watch-window">
        <header>
          <div>
            <h2 id="workflow-watch-title">{{ t('Live CLI watch', '实时 CLI 观战') }}</h2>
            <p>{{ t('Output is held in memory and cleared when you close this window.', '观战输出仅保留在内存中，关闭窗口即清空。') }}</p>
          </div>
          <button class="close" type="button" data-testid="workflow-watch-close" :aria-label="t('Close', '关闭')" @click="close">×</button>
        </header>
        <div class="terminal-bar">
          <span :class="'indicator ' + status" aria-hidden="true" />
          <span role="status">{{ status === 'live' ? t('Connected', '已连接')
            : status === 'reconnecting' ? t('Reconnecting…', '正在重连…')
            : status === 'closed' ? t('Stream closed', '观战已断开') : t('Connecting…', '正在连接…') }}</span>
        </div>
        <div ref="terminal" class="terminal" data-testid="workflow-watch-output" role="log" tabindex="0" :aria-label="t('CLI output', 'CLI 输出')">
          <p v-if="lines.length === 0" class="gap">{{ t('Waiting for output…', '等待输出…') }}</p>
          <p v-for="line in lines" :key="line.key" :class="{ gap: line.gap }">
            {{ line.gap ? t(line.gap + ' messages missed', '漏收 ' + line.gap + ' 条消息') : line.text }}
          </p>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.watch { --background: var(--sh-card); --ink: var(--sh-text); --muted: var(--sh-text-3); --border: var(--sh-border); width: min(790px, calc(100vw - 32px)); max-width: none; background: transparent; padding: 0; border: 0; border-radius: 17px; color: var(--ink); }
.watch.dark { --background: var(--sh-card); --ink: var(--sh-text); --muted: var(--sh-text-3); --border: var(--sh-border); }
.watch::backdrop { background: var(--sh-backdrop); }
.watch-window { background: var(--background); border: 1px solid var(--border); padding: 18px; border-radius: 17px; }
header { display: flex; gap: 16px; align-items: flex-start; justify-content: space-between; margin-bottom: 13px; }
h2 { font-size: 17px; line-height: 1.4; margin: 0 0 4px; }
header p { margin: 0; color: var(--muted); font-size: 12px; }
.close { font: inherit; font-size: 21px; line-height: 1; color: var(--ink); background: var(--background); border: 1px solid var(--border); border-radius: 8px; width: 32px; height: 32px; cursor: pointer; }
.close:hover, .close:focus-visible { outline: 2px solid var(--sh-brand); }
.terminal-bar, .terminal { background: var(--sh-sidebar); color: var(--sh-text); }
.terminal-bar { display: flex; gap: 8px; align-items: center; font-size: 11px; color: var(--sh-text-2); padding: 10px 13px; border: 1px solid var(--sh-border); border-bottom: 0; border-radius: 10px 10px 0 0; }
.indicator { width: 7px; height: 7px; border-radius: 50%; background: var(--sh-warn); }
.indicator.live { background: var(--sh-ok); }
.indicator.closed { background: var(--sh-err); }
.terminal { min-height: 130px; height: min(45vh, 380px); overflow-y: auto; padding: 13px; border: 1px solid var(--sh-border); border-radius: 0 0 10px 10px; font: 12px/1.65 ui-monospace, 'Cascadia Mono', monospace; outline-offset: -2px; }
.terminal p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.terminal .gap { color: var(--sh-text-3); font-style: italic; }
</style>
