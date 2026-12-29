<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { invoke } from './bridge'
import { relativeRegion, useCompanionText } from './companion'

const { labels: l } = useCompanionText()
const start = ref<{ x: number; y: number }>()
const end = ref<{ x: number; y: number }>()
const dragging = ref(false)
const busy = ref(false)
const failed = ref(false)
const width = ref(1)
const height = ref(1)
const region = computed(() => start.value && end.value && relativeRegion(start.value, end.value, width.value, height.value))
const box = computed(() => {
  const r = region.value
  return r ? { left: (100 * r.x) + '%', top: (100 * r.y) + '%', width: (100 * r.width) + '%', height: (100 * r.height) + '%' } : undefined
})
function begin(event: PointerEvent) {
  if (busy.value || event.button !== 0) return
  width.value = window.innerWidth
  height.value = window.innerHeight
  start.value = { x: event.clientX, y: event.clientY }
  end.value = start.value
  dragging.value = true
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
function move(event: PointerEvent) {
  if (dragging.value) end.value = { x: event.clientX, y: event.clientY }
}
function finish(event: PointerEvent) { move(event); dragging.value = false }
async function capture() {
  if (!region.value || dragging.value || busy.value) return
  busy.value = true
  try { await invoke('finish_region', { region: region.value }) }
  catch { busy.value = false; failed.value = true }
}
function cancel() { void invoke('cancel_region').catch(() => {}) }
onMounted(() => document.querySelector<HTMLElement>('.region-overlay')?.focus())
</script>

<template>
  <main class="region-overlay" tabindex="-1" @keydown.esc="cancel"
    @pointerdown="begin" @pointermove="move" @pointerup="finish" @pointercancel="dragging = false">
    <div v-if="box" class="region-selection" :style="box"></div>
    <div class="region-controls" @pointerdown.stop>
      <p>{{ failed ? l.captureFailed : l.captureExplain }}</p>
      <button type="button" :disabled="!region || dragging || busy" @click="capture">{{ l.confirmCapture }}</button>
      <button type="button" @click="cancel">{{ l.cancel }}</button>
    </div>
  </main>
</template>
