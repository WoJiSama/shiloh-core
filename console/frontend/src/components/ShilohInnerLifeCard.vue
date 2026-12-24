<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { MoonStar, RefreshCw } from 'lucide-vue-next'
import { NAlert, NButton } from 'naive-ui'
import { consoleRestart } from '../lib/consoleRestart'
import { fetchInnerLife, tickInnerLife } from '../lib/jarvisInnerLifeApi'
import { errorText, useOpsResource } from '../lib/operations'

const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const axes = [
  { key: 'joy', label: '喜' },
  { key: 'anger', label: '怒' },
  { key: 'sorrow', label: '哀' },
  { key: 'fear', label: '惧' }
] as const
const waking = ref(false)
const wakeError = ref('')
let controller: AbortController | undefined
let wakingRequest: ReturnType<typeof tickInnerLife> | undefined
const { data, loading, error, refresh } = useOpsResource(async (signal) => {
  await wakingRequest?.catch(() => undefined)
  signal.throwIfAborted()
  return fetchInnerLife(signal)
}, 30_000)
const state = computed(() => data.value?.state ?? null)
const energy = computed(() => Math.round(Math.max(0, Math.min(100, state.value?.energy ?? 0))))
const slices = computed(() =>
  [...(state.value?.recentSlices ?? [])].sort((a, b) => b.at - a.at).slice(0, 3)
)

async function wake() {
  if (waking.value || loading.value || !data.value || consoleRestart.blocked.value) return
  const requestController = new AbortController()
  controller = requestController
  waking.value = true
  wakeError.value = ''
  try {
    wakingRequest = tickInnerLife(requestController.signal)
    const result = await wakingRequest
    if (!requestController.signal.aborted) {
      data.value = result
      error.value = ''
    }
  } catch (cause) {
    if (!requestController.signal.aborted) wakeError.value = errorText(cause)
  } finally {
    wakingRequest = undefined
    controller = undefined
    waking.value = false
  }
}

onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <section class="panel inner-life" aria-labelledby="inner-life-title">
    <header class="inner-life-header">
      <div class="inner-life-heading">
        <span class="inner-life-icon"><MoonStar :size="20" aria-hidden="true" /></span>
        <h2 id="inner-life-title">内在生活</h2>
      </div>
      <div class="toolbar">
        <NButton
          size="small"
          quaternary
          circle
          aria-label="刷新此刻状态"
          :loading="loading"
          :disabled="waking"
          @click="refresh"
        >
          <template #icon><RefreshCw :size="15" aria-hidden="true" /></template>
        </NButton>
        <NButton
          size="small"
          secondary
          type="primary"
          :loading="waking"
          :disabled="!data || loading || consoleRestart.blocked.value"
          @click="wake"
          >立即唤醒</NButton
        >
      </div>
    </header>

    <NAlert v-if="error" type="error" title="无法读取此刻状态">{{ error }}</NAlert>
    <NAlert v-if="wakeError" type="error" title="无法完成本次唤醒">{{ wakeError }}</NAlert>
    <div v-if="state" class="inner-life-content">
      <div class="inner-life-now">
        <h3>此刻状态</h3>
        <strong class="inner-life-activity">{{
          state.currentActivity || '暂未记录当前活动'
        }}</strong>
        <p v-if="state.currentThought">{{ state.currentThought }}</p>
      </div>
      <dl class="inner-life-vitals">
        <div>
          <dt>精力</dt>
          <dd class="inner-life-energy">
            <progress :value="energy" max="100" aria-label="精力" />
            <strong class="tabular">{{ energy }}%</strong>
          </dd>
        </div>
        <div>
          <dt>心情</dt>
          <dd v-if="state.mood" class="inner-life-mood tabular">
            <span v-for="{ key, label } in axes" :key="key"
              >{{ label }} <strong>{{ state.mood.axes[key] }}</strong></span
            >
          </dd>
          <dd v-else>暂未记录</dd>
        </div>
      </dl>
      <div class="inner-life-slices">
        <h3>近期切片</h3>
        <ol v-if="slices.length">
          <li v-for="(slice, index) in slices" :key="index">
            <time class="tabular" :datetime="new Date(slice.at).toISOString()">{{
              timeFormat.format(slice.at)
            }}</time>
            <p>{{ slice.text }}</p>
          </li>
        </ol>
        <p v-else class="muted">暂无切片</p>
      </div>
      <div class="inner-life-wake">
        <span>下一次苏醒</span>
        <time
          v-if="state.nextWakeAt !== null"
          class="tabular"
          :datetime="new Date(state.nextWakeAt).toISOString()"
        >
          {{ timeFormat.format(state.nextWakeAt) }}
        </time>
        <span v-else>暂未安排</span>
      </div>
    </div>
    <p v-else-if="!error" class="empty-note" role="status">
      {{ loading ? '正在读取此刻状态' : '暂无内在生活记录' }}
    </p>
  </section>
</template>

<style scoped>
.inner-life {
  display: grid;
  gap: var(--sp-4);
  min-width: 0;
}
.inner-life-header,
.inner-life-heading,
.inner-life-energy,
.inner-life-wake {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.inner-life-header,
.inner-life-wake {
  justify-content: space-between;
  flex-wrap: wrap;
}
.inner-life-heading h2,
.inner-life h3 {
  margin: 0;
}
.inner-life-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-md);
  color: var(--c-accent);
  background: var(--c-selected);
}
.inner-life-content {
  display: grid;
  gap: var(--sp-4);
  overflow-wrap: anywhere;
}
.inner-life-now {
  display: grid;
  gap: var(--sp-2);
  padding: var(--sp-4);
  border-radius: var(--radius-md);
  background: linear-gradient(125deg, var(--c-selected), var(--c-soft) 85%);
}
.inner-life h3 {
  color: var(--c-muted);
  font-size: 13px;
  font-weight: 650;
}
.inner-life-activity {
  font-size: 18px;
  font-weight: 650;
}
.inner-life p {
  margin: 0;
  white-space: pre-wrap;
}
.inner-life-vitals {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
  margin: 0;
}
.inner-life-vitals dt,
.inner-life-slices time,
.inner-life-wake {
  color: var(--c-muted);
  font-size: 12px;
}
.inner-life-vitals dd {
  min-height: 28px;
  margin: var(--sp-1) 0 0;
}
.inner-life-energy progress {
  width: 100%;
  min-width: 24px;
  height: 8px;
  accent-color: var(--c-accent);
}
.inner-life-mood {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-1);
}
.inner-life-mood span {
  padding: 2px var(--sp-2);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  white-space: nowrap;
}
.inner-life-slices ol {
  display: grid;
  gap: var(--sp-2);
  margin: var(--sp-2) 0 0;
  padding: 0;
  list-style: none;
}
.inner-life-slices li {
  padding-inline-start: var(--sp-3);
  border-inline-start: 2px solid var(--c-border);
}
.inner-life-wake {
  padding-top: var(--sp-3);
  border-top: 1px solid var(--c-border);
}
.inner-life-wake time {
  color: var(--c-text);
}
@media (max-width: 480px) {
  .inner-life-vitals {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
