<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NEmpty, NSelect, NTable, NTag } from 'naive-ui'
import PageState from './PageState.vue'
import { fetchJarvisTurnTraces, type KernelTurnTrace } from '../lib/turnTracesApi'
import { useOpsResource } from '../lib/operations'
import { useShilohText } from '../lib/shilohI18n'

const { s, fmt, formatDateTimeMedium, formatPercent, formatCount, formatPlatform } = useShilohText()

const sinceHours = ref<24 | 72 | 168>(24)
const statusFilter = ref<'all' | KernelTurnTrace['status']>('all')
const platformFilter = ref('all')

const { data, loading, error, refresh, reset } = useOpsResource((signal) =>
  fetchJarvisTurnTraces({ limit: 30, sinceHours: sinceHours.value, signal })
)

watch(sinceHours, () => {
  expanded.value.clear()
  reset()
})

const expanded = ref(new Set<string>())
function toggle(id: string) {
  if (!expanded.value.delete(id)) expanded.value.add(id)
}
function score(value: number) {
  return Number.isFinite(value) ? value.toFixed(4) : '—'
}
// Opaque identifiers only. Screened placeholders and old malformed rows never enter a URL.
function canLocate(id: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(id) && !/^(?:redacted|withheld|blocked)$/iu.test(id)
}

const rangeOptions = computed(() => [
  { value: 24, label: s.value.traces.ranges.h24 },
  { value: 72, label: s.value.traces.ranges.h72 },
  { value: 168, label: s.value.traces.ranges.d7 }
])
const rangeLabel = computed(
  () => rangeOptions.value.find((item) => item.value === sinceHours.value)?.label ?? `${sinceHours.value}h`
)
const statusTypes = {
  completed: 'success',
  skipped: 'default',
  awaiting_approval: 'warning',
  aborted: 'warning',
  failed: 'error'
} as const
const statusOptions = computed(() => [
  { value: 'all', label: s.value.traces.allStatuses },
  ...(['completed', 'skipped', 'awaiting_approval', 'aborted', 'failed'] as const).map((value) => ({
    value,
    label: s.value.traces.statuses[value]
  }))
])
const platformOptions = computed(() => {
  const seen = new Set<string>()
  for (const trace of data.value?.traces ?? []) seen.add(trace.platform)
  return [
    { value: 'all', label: s.value.traces.allPlatforms },
    ...Array.from(seen, (value) => ({ value, label: formatPlatform(value) }))
  ]
})

const visibleTraces = computed(() =>
  (data.value?.traces ?? []).filter((trace) => {
    if (statusFilter.value !== 'all' && trace.status !== statusFilter.value) return false
    if (platformFilter.value !== 'all' && trace.platform !== platformFilter.value) return false
    return true
  })
)

const stats = computed(() => data.value?.stats)
const metrics = computed(() => {
  const summary = stats.value
  if (!summary) return []
  return [
    { label: s.value.traces.totalTurns, value: formatCount(summary.totalTurns) },
    { label: s.value.traces.avgDuration, value: duration(summary.avgDurationMs) },
    { label: s.value.traces.p50Duration, value: duration(summary.p50DurationMs) },
    { label: s.value.traces.p95Duration, value: duration(summary.p95DurationMs) },
    {
      label: s.value.traces.cacheHitRate,
      value: summary.totalInputTokens ? formatPercent(summary.cacheHitRatio) : '—'
    }
  ]
})

function duration(ms: number) {
  return `${formatCount(Math.round(ms))} ms`
}

function injectionLabel(hit: NonNullable<KernelTurnTrace['recalledMemories']>[number]) {
  if (hit.injected === undefined) return s.value.traces.injectionUnknown
  if (!hit.injected) return s.value.traces.notInjected
  if (hit.viaSpeakerCard) return s.value.traces.injectedSpeaker
  if (hit.truncated) return s.value.traces.injectedTruncated
  return s.value.traces.injectedFull
}

function injectionReason(hit: NonNullable<KernelTurnTrace['recalledMemories']>[number]) {
  if (hit.injected === undefined) return s.value.traces.reasonUnknown
  if (!hit.injected) return s.value.traces.reasonSkipped
  if (hit.viaSpeakerCard) return s.value.traces.reasonSpeaker
  if (hit.truncated) return s.value.traces.reasonTruncated
  return s.value.traces.reasonFull
}
</script>

<template>
  <section class="trace-panel" :aria-label="s.traces.sectionAria">
    <header class="panel-heading trace-header">
      <div class="trace-heading-meta">
        <span class="muted">{{ fmt(s.traces.summaryWindow, { hours: rangeLabel, limit: 30 }) }}</span>
        <div class="trace-shortcuts">
          <RouterLink class="text-link" to="/personas?tab=vibe">{{ s.traces.jumpVibe }} →</RouterLink>
          <RouterLink class="text-link" to="/channels?tab=governance">{{ s.traces.jumpGovernance }} →</RouterLink>
        </div>
      </div>
      <div class="trace-toolbar">
        <NSelect
          v-model:value="sinceHours"
          size="small"
          class="trace-select"
          :options="rangeOptions"
          :aria-label="s.traces.rangeAria"
        />
        <NSelect
          v-model:value="statusFilter"
          size="small"
          class="trace-select"
          :options="statusOptions"
          :aria-label="s.traces.statusFilterAria"
        />
        <NSelect
          v-model:value="platformFilter"
          size="small"
          class="trace-select"
          :options="platformOptions"
          :aria-label="s.traces.platformFilterAria"
        />
        <NButton size="small" secondary :loading="loading" @click="refresh">
          {{ s.traces.refreshBtn }}
        </NButton>
      </div>
    </header>
    <PageState :loading="loading && !data" :error="error" @retry="refresh">
      <NEmpty v-if="data && !data.available" :description="s.traces.unavailable" />
      <template v-else-if="data?.available">
        <div v-if="stats" class="trace-summary-bar">
          <div class="failed-tools">
            <strong>{{ s.traces.topFailedTools }}</strong>
            <NTag v-for="tool in stats.topFailedTools" :key="tool.name" size="small" type="warning">
              {{ tool.name }} · {{ fmt(s.traces.toolCount, { count: formatCount(tool.count) }) }}
            </NTag>
            <span v-if="!stats.topFailedTools.length" class="muted">{{ s.traces.noFailedTools }}</span>
          </div>
          <details class="trace-tech-metrics">
            <summary>{{ s.traces.techMetricsTitle }}</summary>
            <dl class="trace-metrics">
              <div v-for="metric in metrics" :key="metric.label">
                <dt>{{ metric.label }}</dt>
                <dd class="tabular">{{ metric.value }}</dd>
              </div>
            </dl>
          </details>
        </div>

        <NEmpty v-if="!data.traces.length" :description="s.traces.empty" />
        <NEmpty v-else-if="!visibleTraces.length" :description="s.traces.emptyFiltered" />
        <template v-else>
          <p class="scroll-hint">{{ s.common.scrollHint }}</p>
          <div class="trace-table" role="region" :aria-label="s.traces.sectionAria" tabindex="0">
            <NTable size="small" :single-line="false" :bordered="false">
              <thead>
                <tr>
                  <th>{{ s.traces.colTime }}</th>
                  <th>{{ s.traces.colStatus }}</th>
                  <th>{{ s.traces.colPlatform }}</th>
                  <th>{{ s.traces.colMode }}</th>
                  <th>{{ s.traces.colRounds }}</th>
                  <th>{{ s.traces.colTools }}</th>
                  <th>{{ s.traces.colDuration }}</th>
                  <th>{{ s.traces.colContext }}</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="trace in visibleTraces" :key="trace.turnId">
                  <tr>
                    <td>{{ formatDateTimeMedium(trace.startedAt) }}</td>
                    <td>
                      <NTag size="small" :bordered="false" :type="statusTypes[trace.status]">
                        {{ s.traces.statuses[trace.status] }}
                      </NTag>
                    </td>
                    <td>{{ formatPlatform(trace.platform) }}</td>
                    <td>{{ s.traces.modes[trace.mode] }}</td>
                    <td>{{ formatCount(trace.rounds) }}</td>
                    <td>
                      {{ fmt(s.traces.toolCount, { count: formatCount(trace.toolCallsExecuted) }) }}
                      <small v-if="trace.toolCalls.length">
                        {{ trace.toolCalls.map((tool) => tool.name).join('、') }}
                      </small>
                    </td>
                    <td class="tabular">{{ duration(trace.durationMs) }}</td>
                    <td>
                      <NButton
                        size="tiny"
                        secondary
                        :aria-expanded="expanded.has(trace.turnId)"
                        @click="toggle(trace.turnId)"
                      >
                        {{ expanded.has(trace.turnId) ? s.traces.collapseBtn : s.traces.detailBtn }}
                        · {{ trace.recalledMemories?.length ?? 0 }}
                      </NButton>
                    </td>
                  </tr>
                  <tr v-if="expanded.has(trace.turnId)">
                    <td colspan="8">
                      <div class="trace-detail">
                        <strong>{{ s.traces.memoryHitsTitle }}</strong>
                        <span v-if="!trace.recalledMemories?.length" class="muted">
                          {{ s.traces.noMemoryHits }}
                        </span>
                        <div v-for="(hit, i) in trace.recalledMemories" :key="i" class="trace-hit">
                          <div class="trace-hit-main">
                            <RouterLink v-if="canLocate(hit.id)" :to="{ path: '/memory', query: { id: hit.id } }">
                              {{ hit.id }}
                            </RouterLink>
                            <span v-else>{{ hit.id }}</span>
                            <NTag size="small" :type="hit.injected ? 'success' : 'default'">
                              {{ injectionLabel(hit) }}
                            </NTag>
                            <small class="muted">{{ injectionReason(hit) }}</small>
                          </div>
                          <details class="trace-score-details tabular">
                            <summary>{{ s.traces.techScoresTitle }}</summary>
                            <span>RRF {{ score(hit.rrfScore) }}</span>
                            <span>Vector {{ score(hit.vectorScore) }}</span>
                            <span>BM25 {{ score(hit.bm25Score) }}</span>
                          </details>
                        </div>
                        <div
                          v-for="(items, label) in {
                            [s.traces.activePersonaExt]: trace.activePersonaExtensions,
                            [s.traces.suppressedPersonaExt]: trace.suppressedPersonaExtensions
                          }"
                          :key="label"
                          class="trace-ext-row"
                        >
                          <strong>{{ label }}</strong>
                          <NTag v-for="(item, i) in items" :key="i" size="small">{{ item }}</NTag>
                          <span v-if="!items?.length" class="muted">{{ s.common.none }}</span>
                        </div>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </NTable>
          </div>
        </template>
      </template>
    </PageState>
  </section>
</template>

<style scoped>
.trace-panel,
.trace-summary-bar {
  display: grid;
  gap: var(--sp-3);
}
.trace-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
}
.trace-heading-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-3);
}
.trace-shortcuts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-3);
  font-size: 13px;
}
.trace-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.trace-select {
  min-width: 112px;
}
.trace-tech-metrics summary,
.trace-score-details summary {
  cursor: pointer;
  color: var(--c-muted);
  font-size: 12px;
}
.trace-tech-metrics[open] summary {
  margin-bottom: var(--sp-2);
}
.trace-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: var(--sp-3);
  margin: 0;
}
.trace-metrics > div {
  padding: var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-surface);
}
.trace-metrics dt,
.trace-table small {
  color: var(--c-muted);
  font-size: 12px;
}
.trace-metrics dd {
  margin: var(--sp-1) 0 0;
  font-size: 18px;
  font-weight: 650;
}
.failed-tools,
.trace-ext-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.trace-detail {
  display: grid;
  gap: var(--sp-2);
  padding: var(--sp-3);
  background: var(--c-surface);
}
.trace-hit {
  display: grid;
  gap: var(--sp-1);
  padding-block: var(--sp-1);
  border-bottom: 1px solid var(--c-border);
  overflow-wrap: anywhere;
}
.trace-hit-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.trace-score-details {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  font-size: 12px;
  color: var(--c-muted);
}
.trace-score-details[open] {
  align-items: center;
}
.scroll-hint {
  display: none;
  margin: 0;
  font-size: 12px;
  color: var(--c-muted);
}
.trace-table {
  overflow-x: auto;
}
.trace-table table {
  min-width: 640px;
}
.trace-table small {
  display: block;
  max-width: 24ch;
  overflow-wrap: anywhere;
}
@media (max-width: 720px) {
  .scroll-hint {
    display: block;
  }
}
</style>
