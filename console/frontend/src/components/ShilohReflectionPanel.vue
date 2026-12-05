<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { NAlert, NButton, NSelect, NTag } from 'naive-ui'
import {
  fetchJarvisReflections,
  resolveJarvisReflectionSuggestion,
  runJarvisReflection,
  type ButlerReflectionReport,
  type ReflectionSuggestionKind,
  type ReflectionSuggestionStatus
} from '../lib/jarvisPhase9Api'
import { count, errorText, useOpsResource } from '../lib/operations'
import JarvisSettingsPanel from './JarvisSettingsPanel.vue'

const reportLimit = 12
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const reportKinds = { weekly: '周度自省', manual: '手动自省' }
const suggestionKinds: Record<ReflectionSuggestionKind, string> = {
  merge_duplicate: '合并重复',
  archive_stale: '归档陈旧',
  embed_missing: '补齐向量',
  workflow_tip: '工作流建议'
}
const suggestionStatuses = {
  pending: { label: '待审阅', type: 'warning' },
  applied: { label: '已采纳', type: 'success' },
  dismissed: { label: '已忽略', type: 'default' }
} as const satisfies Record<ReflectionSuggestionStatus, { label: string; type: string }>

type SuggestionAction = 'apply' | 'dismiss'
type ReflectionAction = { kind: 'run' } | { kind: SuggestionAction; suggestionId: string }
type ReflectionResult = Awaited<ReturnType<typeof resolveJarvisReflectionSuggestion>>

const pending = ref<ReflectionAction>()
const actionError = ref('')
const selectedReportId = ref<string>()
let writing: Promise<ReflectionResult> | undefined
let leaving = false
onBeforeUnmount(() => {
  leaving = true
})

const { data, loading, error, refresh } = useOpsResource(async (signal) => {
  await writing?.catch(() => undefined)
  signal.throwIfAborted()
  return fetchJarvisReflections(reportLimit, { signal })
})
const busy = computed(() => loading.value || Boolean(pending.value))
const reports = computed(() => data.value?.reports ?? [])
const activeReport = computed(
  () => reports.value.find(({ id }) => id === selectedReportId.value) ?? reports.value[0]
)
const reportOptions = computed(() =>
  reports.value.map(({ id, kind, generatedAt }) => ({
    value: id,
    label: `${timeFormat.format(generatedAt)} · ${reportKinds[kind]}`
  }))
)

async function updateReport(action: ReflectionAction, request: () => Promise<ReflectionResult>) {
  if (busy.value) return
  pending.value = action
  actionError.value = ''
  try {
    writing = request()
    const { ok, report, detail } = await writing
    if (leaving) return
    if (!ok) throw new Error(detail || '无法处理自省建议')
    if (!report) {
      await refresh()
    } else if (action.kind === 'run') {
      data.value = {
        reports: [report, ...reports.value.filter(({ id }) => id !== report.id)].slice(
          0,
          reportLimit
        )
      }
      selectedReportId.value = report.id
    } else {
      data.value = { reports: reports.value.map((item) => (item.id === report.id ? report : item)) }
    }
  } catch (cause) {
    if (!leaving) actionError.value = errorText(cause)
  } finally {
    writing = undefined
    pending.value = undefined
  }
}

function generate() {
  return updateReport({ kind: 'run' }, () =>
    runJarvisReflection({ kind: 'manual', deliver: false, force: true })
  )
}

function resolve(suggestionId: string, action: SuggestionAction) {
  const reportId = activeReport.value?.id
  if (!reportId) return
  return updateReport({ kind: action, suggestionId }, () =>
    resolveJarvisReflectionSuggestion(reportId, suggestionId, action)
  )
}
</script>

<template>
  <div class="page-stack">
    <section class="panel reflection-report" aria-labelledby="reflection-report-title">
      <div class="panel-heading">
        <h2 id="reflection-report-title">自省报告</h2>
        <div class="toolbar">
          <NSelect
            v-if="reportOptions.length > 1"
            class="reflection-picker"
            size="small"
            :value="activeReport?.id"
            :options="reportOptions"
            :virtual-scroll="false"
            :disabled="busy"
            aria-label="选择自省报告"
            @update:value="selectedReportId = $event"
          />
          <NButton
            type="primary"
            size="small"
            :loading="pending?.kind === 'run'"
            :disabled="busy"
            @click="generate"
          >
            立即生成自省报告
          </NButton>
        </div>
      </div>
      <NAlert v-if="error" type="error" title="无法读取自省报告">
        <p>{{ error }}</p>
        <NButton size="small" :disabled="busy" @click="refresh">重试</NButton>
      </NAlert>
      <NAlert v-if="actionError && !activeReport" type="error">{{ actionError }}</NAlert>
      <p v-if="loading && !data" class="empty-note" role="status">正在读取自省报告</p>
      <p v-else-if="data && !activeReport" class="empty-note">暂无自省报告</p>

      <template v-if="activeReport">
        <div class="reflection-report-meta muted">
          <span>{{ reportKinds[activeReport.kind] }}</span>
          <time class="tabular" :datetime="new Date(activeReport.generatedAt).toISOString()">
            {{ timeFormat.format(activeReport.generatedAt) }}
          </time>
        </div>
        <dl class="reflection-metrics tabular">
          <div>
            <dt>活跃记忆</dt>
            <dd>
              <strong>{{ count(activeReport.memoryHealth.totalActive) }}</strong>
            </dd>
            <dd class="muted">
              私域 {{ count(activeReport.memoryHealth.ownerActive) }} · 公开
              {{ count(activeReport.memoryHealth.publicActive) }}
            </dd>
          </div>
          <div>
            <dt>缺失向量</dt>
            <dd>
              <strong>{{ count(activeReport.memoryHealth.missingEmbeddingCount) }}</strong>
            </dd>
          </div>
          <div>
            <dt>重复 / 陈旧候选</dt>
            <dd>
              <strong>{{ count(activeReport.memoryHealth.duplicateCandidatePairs) }}</strong> 对 /
              <strong>{{ count(activeReport.memoryHealth.staleLowConfidenceCount) }}</strong> 条
            </dd>
          </div>
          <div>
            <dt>近 {{ activeReport.executionHealth.windowDays }} 日执行完成 / 失败</dt>
            <dd>
              <strong>{{ count(activeReport.executionHealth.completedCommitments) }}</strong> /
              <strong>{{ count(activeReport.executionHealth.failedCommitments) }}</strong>
              <span class="muted"> 承诺</span>
            </dd>
            <dd class="muted">
              跨设备任务 {{ count(activeReport.executionHealth.recentTasksCompleted) }} /
              {{ count(activeReport.executionHealth.recentTasksFailed) }}
            </dd>
          </div>
        </dl>
        <h3>自省摘要</h3>
        <pre class="reflection-summary">{{ activeReport.summary }}</pre>
      </template>
    </section>

    <section
      v-if="activeReport"
      class="panel reflection-suggestions"
      aria-labelledby="reflection-suggestions-title"
    >
      <h2 id="reflection-suggestions-title">自省建议</h2>
      <NAlert v-if="actionError" type="error">{{ actionError }}</NAlert>
      <ul v-if="activeReport.suggestions.length" class="reflection-suggestion-list">
        <li v-for="item in activeReport.suggestions" :key="item.id" class="reflection-suggestion">
          <div class="toolbar">
            <NTag size="small" :bordered="false">{{ suggestionKinds[item.kind] }}</NTag>
            <NTag size="small" :type="suggestionStatuses[item.status].type">
              {{ suggestionStatuses[item.status].label }}
            </NTag>
          </div>
          <h3>{{ item.title }}</h3>
          <p class="reflection-suggestion-detail">{{ item.detail }}</p>
          <div v-if="item.status === 'pending'" class="toolbar">
            <NButton
              type="primary"
              size="small"
              :loading="pending?.kind === 'apply' && pending.suggestionId === item.id"
              :disabled="busy"
              @click="resolve(item.id, 'apply')"
            >
              采纳建议
            </NButton>
            <NButton
              secondary
              size="small"
              :loading="pending?.kind === 'dismiss' && pending.suggestionId === item.id"
              :disabled="busy"
              @click="resolve(item.id, 'dismiss')"
            >
              忽略
            </NButton>
          </div>
        </li>
      </ul>
      <p v-else class="empty-note">此报告暂无建议</p>
    </section>

    <section class="panel" aria-labelledby="reflection-settings-title">
      <h2 id="reflection-settings-title">周度自省设置</h2>
      <JarvisSettingsPanel section="reflection" />
    </section>
  </div>
</template>

<style scoped>
.reflection-report,
.reflection-suggestions,
.reflection-suggestion-list,
.reflection-suggestion {
  display: grid;
  gap: var(--sp-3);
}
.reflection-report .panel-heading {
  margin-bottom: 0;
}
.reflection-picker {
  width: 220px;
  max-width: 100%;
}
.reflection-report-meta {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  font-size: 12px;
}
.reflection-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--sp-3);
  margin: 0;
}
.reflection-metrics > div,
.reflection-suggestion {
  padding: var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-surface);
}
.reflection-metrics dt,
.reflection-metrics .muted {
  color: var(--c-muted);
  font-size: 12px;
}
.reflection-metrics dd {
  margin: 0;
}
.reflection-metrics dd strong {
  font-size: 20px;
  font-weight: 650;
}
.reflection-summary {
  margin: 0;
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-soft);
  font: inherit;
}
.reflection-suggestion-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.reflection-suggestion {
  gap: var(--sp-2);
  overflow-wrap: anywhere;
}
.reflection-suggestion h3 {
  font-weight: 650;
}
.reflection-suggestion-detail {
  white-space: pre-wrap;
}
@media (max-width: 1024px) {
  .reflection-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 768px) {
  .reflection-picker {
    width: 100%;
  }
  .reflection-summary {
    padding: var(--sp-3);
  }
}
</style>
