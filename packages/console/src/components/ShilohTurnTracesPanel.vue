<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, NEmpty, NTable, NTag } from 'naive-ui'
import PageState from './PageState.vue'
import { fetchJarvisTurnTraces, type KernelTurnTrace } from '../lib/turnTracesApi'
import { count, useOpsResource } from '../lib/operations'

const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisTurnTraces({ limit: 30, sinceHours: 24, signal })
)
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
const statusLabels = {
  completed: { label: '已完成', type: 'success' },
  skipped: { label: '已跳过', type: 'default' },
  awaiting_approval: { label: '等待审批', type: 'warning' },
  aborted: { label: '已中止', type: 'warning' },
  failed: { label: '失败', type: 'error' }
} as const
const modeLabels: Record<KernelTurnTrace['mode'], string> = {
  owner_direct: '本人直聊',
  public_addressed: '群聊点名',
  public_ambient: '群聊主动参与'
}
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const stats = computed(() => data.value?.stats)
const metrics = computed(() => {
  const summary = stats.value
  if (!summary) return []
  return [
    { label: '总回合数', value: count(summary.totalTurns) },
    { label: '平均耗时', value: duration(summary.avgDurationMs) },
    { label: 'P50 耗时', value: duration(summary.p50DurationMs) },
    { label: 'P95 耗时', value: duration(summary.p95DurationMs) },
    {
      label: 'KV 缓存命中率',
      value: summary.totalInputTokens ? percent.format(summary.cacheHitRatio) : '—'
    }
  ]
})

function duration(ms: number) {
  return `${count(Math.round(ms))} ms`
}
</script>

<template>
  <section class="trace-panel" aria-label="回合追踪">
    <header class="panel-heading">
      <span class="muted">最近 24 小时 · 最多显示 30 条记录</span>
      <NButton size="small" secondary :loading="loading" @click="refresh">刷新回合</NButton>
    </header>
    <PageState :loading="loading && !data" :error="error" @retry="refresh">
      <NEmpty v-if="data && !data.available" description="当前实例未启用回合追踪" />
      <template v-else-if="data?.available">
        <dl v-if="stats" class="trace-metrics">
          <div v-for="metric in metrics" :key="metric.label">
            <dt>{{ metric.label }}</dt>
            <dd class="tabular">{{ metric.value }}</dd>
          </div>
        </dl>
        <div v-if="stats" class="failed-tools">
          <strong>失败最多的工具</strong>
          <NTag v-for="tool in stats.topFailedTools" :key="tool.name" size="small" type="warning">
            {{ tool.name }} · {{ count(tool.count) }} 次
          </NTag>
          <span v-if="!stats.topFailedTools.length" class="muted">暂无失败记录</span>
        </div>
        <NEmpty v-if="!data.traces.length" description="暂无近期回合记录" />
        <div v-else class="trace-table" role="region" aria-label="最近回合记录" tabindex="0">
          <NTable size="small" :single-line="false" :bordered="false">
            <thead>
              <tr>
                <th>时间</th>
                <th>状态</th>
                <th>平台</th>
                <th>模式</th>
                <th>轮次</th>
                <th>工具</th>
                <th>耗时</th>
                <th>参考资料</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="trace in data.traces" :key="trace.turnId">
              <tr>
                <td>{{ time.format(trace.startedAt) }}</td>
                <td>
                  <NTag size="small" :bordered="false" :type="statusLabels[trace.status].type">{{
                    statusLabels[trace.status].label
                  }}</NTag>
                </td>
                <td>{{ trace.platform }}</td>
                <td>{{ modeLabels[trace.mode] }}</td>
                <td>{{ count(trace.rounds) }}</td>
                <td>
                  {{ count(trace.toolCallsExecuted) }} 次
                  <small v-if="trace.toolCalls.length">{{
                    trace.toolCalls.map((tool) => tool.name).join('、')
                  }}</small>
                </td>
                <td class="tabular">{{ duration(trace.durationMs) }}</td>
                <td>
                  <NButton size="tiny" secondary :aria-expanded="expanded.has(trace.turnId)" @click="toggle(trace.turnId)">
                    {{ expanded.has(trace.turnId) ? '收起' : '详情' }} · {{ trace.recalledMemories?.length ?? 0 }} 条
                  </NButton>
                </td>
              </tr>
              <tr v-if="expanded.has(trace.turnId)">
                <td colspan="8">
                  <div class="trace-detail">
                    <strong>召回命中</strong>
                    <span v-if="!trace.recalledMemories?.length" class="muted">未命中记忆</span>
                    <div v-for="(hit, i) in trace.recalledMemories" :key="i" class="trace-hit tabular">
                      <RouterLink v-if="canLocate(hit.id)" :to="{ path: '/memory', query: { id: hit.id } }">{{ hit.id }}</RouterLink>
                      <span v-else>{{ hit.id }}</span>
                      <span>RRF {{ score(hit.rrfScore) }}</span>
                      <span>向量 {{ score(hit.vectorScore) }}</span>
                      <span>BM25 {{ score(hit.bm25Score) }}</span>
                      <NTag size="small" :type="hit.injected ? 'success' : 'default'">
                        {{ hit.injected === undefined ? '未记录注入状态' : !hit.injected ? '未注入' :
                          hit.viaSpeakerCard ? '经说话人印象注入' : hit.truncated ? '截断后注入' : '完整注入' }}
                      </NTag>
                    </div>
                    <div v-for="(items, label) in { 激活的人设扩展: trace.activePersonaExtensions, 抑制的人设扩展: trace.suppressedPersonaExtensions }"
                      :key="label" class="trace-hit">
                      <strong>{{ label }}</strong>
                      <NTag v-for="(item, i) in items" :key="i" size="small">{{ item }}</NTag>
                      <span v-if="!items?.length" class="muted">无</span>
                    </div>
                  </div>
                </td>
              </tr>
              </template>
            </tbody>
          </NTable>
        </div>
      </template>
    </PageState>
  </section>
</template>

<style scoped>
.trace-panel {
  display: grid;
  gap: var(--sp-4);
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
.failed-tools {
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
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-3);
  overflow-wrap: anywhere;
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
</style>
