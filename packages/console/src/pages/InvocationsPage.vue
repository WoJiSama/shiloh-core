<script setup lang="ts">
import { computed, h, ref, watch } from 'vue'
import {
  NAlert,
  NButton,
  NDataTable,
  NInput,
  NSelect,
  NTabPane,
  NTabs,
  NTag,
  type DataTableColumns
} from 'naive-ui'
import PageHeader from '../components/PageHeader.vue'
import PageState from '../components/PageState.vue'
import { api } from '../lib/api'
import { count, useOpsResource } from '../lib/operations'
import { workspace } from '../lib/workspace'
import { robotLabel } from '../lib/workspaceModel'
import { conversationLabel } from '../lib/workspaceNames'
import {
  buildInvocationsQueryPath,
  filterInvocationItems,
  formatInvocationTime,
  invocationStatusMeta,
  parseInvocationReport,
  type InvocationItem,
  type InvocationKind,
  type InvocationStatusFilter
} from '../lib/standaloneInvocations'

const days = ref(7)
const scopeSelection = ref('global')
const kindTab = ref<'all' | InvocationKind>('all')
const statusFilter = ref<InvocationStatusFilter>('all')
const query = ref('')

const dayOptions = [
  { label: '今天', value: 1 },
  { label: '最近 7 天', value: 7 },
  { label: '最近 30 天', value: 30 }
]

const statusOptions = [
  { label: '全部项目', value: 'all' },
  { label: '仅看异常与静默失效', value: 'issues' },
  { label: '已启用但当前 0 次', value: 'zero' },
  { label: '仅看已启用', value: 'enabled' }
]

const scopeOptions = computed(() => {
  const options: Array<{ label: string; value: string }> = [
    { label: '全实例汇总', value: 'global' }
  ]
  const agents = workspace.data.value?.agents ?? []
  for (const agent of agents) {
    const owner = robotLabel(agent, agents)
    options.push({ label: `机器人 · ${owner}`, value: `agent:${agent.id}` })
    for (const row of agent.conversations) {
      options.push({
        label: `会话 · ${owner} / ${conversationLabel(row)}`,
        value: `scope:${row.scopeKey}`
      })
    }
  }
  return options
})

const resource = useOpsResource(
  async (signal) =>
    parseInvocationReport(
      await api(
        buildInvocationsQueryPath({ days: days.value, scopeSelection: scopeSelection.value }),
        { signal }
      )
    ),
  60000
)

watch([days, scopeSelection], () => resource.reset())

const report = computed(() => resource.data.value)
const startedLabel = computed(() =>
  report.value ? formatInvocationTime(report.value.startedAt) : ''
)

const filteredItems = computed(() =>
  filterInvocationItems(report.value?.items ?? [], {
    kind: kindTab.value,
    statusFilter: statusFilter.value,
    query: query.value
  })
)

const totalDropped = computed(
  () => (report.value?.summary.droppedTools ?? 0) + (report.value?.summary.droppedJobs ?? 0)
)
const totalFailing = computed(
  () => (report.value?.summary.failingTools ?? 0) + (report.value?.summary.failingJobs ?? 0)
)

const columns = computed<DataTableColumns<InvocationItem>>(() => [
  {
    title: '名称',
    key: 'name',
    minWidth: 230,
    render: (row) =>
      h('div', { class: 'invocation-name-cell' }, [
        h('div', { class: 'invocation-label' }, row.label),
        h('code', { class: 'invocation-code' }, row.name)
      ])
  },
  {
    title: '类型 / 分类',
    key: 'category',
    width: 145,
    render: (row) =>
      h('div', { class: 'invocation-cat-cell' }, [
        h(
          NTag,
          { size: 'small', bordered: false, type: row.kind === 'tool' ? 'info' : 'default' },
          { default: () => (row.kind === 'tool' ? '工具' : '后台工作') }
        ),
        h('span', { class: 'muted' }, row.category)
      ])
  },
  {
    title: '健康状态',
    key: 'status',
    width: 130,
    render: (row) => {
      const meta = invocationStatusMeta(row.status)
      return h(
        NTag,
        { size: 'small', type: meta.type, bordered: false },
        { default: () => meta.label }
      )
    }
  },
  {
    title: days.value === 1 ? '今日调用' : `近 ${days.value} 天调用`,
    key: 'window',
    width: 185,
    sorter: (a, b) => a.window.total - b.window.total,
    render: (row) =>
      h('div', { class: 'invocation-count-cell' }, [
        h('strong', null, count(row.window.total)),
        h(
          'div',
          { class: 'invocation-breakdown' },
          `成功 ${count(row.window.succeeded)} · 失败 ${count(row.window.failed)}` +
            (row.window.unknown ? ` · 未知 ${count(row.window.unknown)}` : '') +
            (row.window.cancelled ? ` · 取消 ${count(row.window.cancelled)}` : '')
        )
      ])
  },
  {
    title: '近 7 / 30 天',
    key: 'baseline',
    width: 120,
    sorter: (a, b) => a.baseline30d.total - b.baseline30d.total,
    render: (row) => `${count(row.recent7d.total)} / ${count(row.baseline30d.total)}`
  },
  {
    title: '最近成功',
    key: 'lastSucceededAt',
    width: 165,
    render: (row) => formatInvocationTime(row.lastSucceededAt)
  },
  {
    title: '最近失败 / 错误码',
    key: 'lastFailedAt',
    minWidth: 185,
    render: (row) => {
      if (!row.lastFailedAt && !row.lastFailureCode) return '—'
      return h('div', { class: 'invocation-failure-cell' }, [
        row.lastFailedAt ? h('div', null, formatInvocationTime(row.lastFailedAt)) : null,
        row.lastFailureCode ? h('code', { class: 'invocation-code' }, row.lastFailureCode) : null
      ])
    }
  }
])
</script>

<template>
  <div class="page-stack invocations-page">
    <PageHeader
      title="工具与后台工作调用统计"
      eyebrow="运行中心"
      description="按北京时间持久化统计已注册工具与后台工作的真实终态调用，0 次调用同样常驻显示，便于发现改动后的静默失效。"
    >
      <template #actions>
        <NButton @click="resource.refresh">刷新统计</NButton>
      </template>
    </PageHeader>

    <section class="panel filter-panel">
      <div class="toolbar wrap-toolbar">
        <NSelect
          v-model:value="days"
          :options="dayOptions"
          aria-label="统计时间范围"
          style="width: 135px"
        />
        <NSelect
          v-model:value="scopeSelection"
          :options="scopeOptions"
          filterable
          aria-label="统计范围"
          style="min-width: 240px; max-width: 360px"
        />
        <NSelect
          v-model:value="statusFilter"
          :options="statusOptions"
          aria-label="健康状态筛选"
          style="width: 195px"
        />
        <NInput
          v-model:value="query"
          clearable
          placeholder="搜索工具名、后台工作或错误码"
          style="min-width: 210px; flex: 1"
        />
      </div>
      <p v-if="startedLabel" class="field-help">
        统计自 {{ startedLabel }} 起保留 90 天；仅计终态（不计空轮询）。若某启用项近 30 天有调用但近 7 天归零，会标记为「疑似静默失效」。
      </p>
    </section>

    <NAlert v-if="resource.error.value && report" type="warning" :bordered="false">
      刷新失败，当前展示上次同步的统计：{{ resource.error.value }}
    </NAlert>

    <PageState
      :loading="resource.loading.value && !report"
      :error="!report ? resource.error.value : null"
      @retry="resource.refresh"
    >
      <template v-if="report">
        <NAlert v-if="totalDropped > 0" type="error" :bordered="false">
          发现 {{ totalDropped }} 项已启用功能在近 30 天曾调用，但近 7 天调用次数为 0，已置顶标出，请核对近期改动。
        </NAlert>

        <section class="metric-grid">
          <article class="panel metric-card">
            <span class="metric-label">疑似静默失效</span>
            <strong :class="['metric-value', totalDropped > 0 ? 'metric-danger' : '']">
              {{ count(totalDropped) }}
            </strong>
            <small class="muted">
              工具 {{ count(report.summary.droppedTools) }} · 工作 {{ count(report.summary.droppedJobs) }}
            </small>
          </article>
          <article class="panel metric-card">
            <span class="metric-label">失败异常</span>
            <strong :class="['metric-value', totalFailing > 0 ? 'metric-warn' : '']">
              {{ count(totalFailing) }}
            </strong>
            <small class="muted">
              工具 {{ count(report.summary.failingTools) }} · 工作 {{ count(report.summary.failingJobs) }}
            </small>
          </article>
          <article class="panel metric-card">
            <span class="metric-label">活跃工具 / 已启用</span>
            <strong class="metric-value">
              {{ count(report.summary.activeTools) }} / {{ count(report.summary.enabledTools) }}
            </strong>
            <small class="muted">共收录 {{ count(report.summary.totalTools) }} 项</small>
          </article>
          <article class="panel metric-card">
            <span class="metric-label">活跃后台工作 / 已启用</span>
            <strong class="metric-value">
              {{ count(report.summary.activeJobs) }} / {{ count(report.summary.enabledJobs) }}
            </strong>
            <small class="muted">共收录 {{ count(report.summary.totalJobs) }} 项</small>
          </article>
        </section>

        <section class="panel">
          <NTabs v-model:value="kindTab" type="line">
            <NTabPane name="all" :tab="`全部 (${report.items.length})`" />
            <NTabPane name="tool" :tab="`工具调用 (${report.summary.totalTools})`" />
            <NTabPane name="job" :tab="`后台工作 (${report.summary.totalJobs})`" />
          </NTabs>

          <NDataTable
            :columns="columns"
            :data="filteredItems"
            :row-key="(row: InvocationItem) => `${row.kind}:${row.name}`"
            :pagination="{ pageSize: 50 }"
            :bordered="false"
            size="small"
            scroll-x="1050"
          />
        </section>
      </template>
    </PageState>
  </div>
</template>

<style scoped>
.wrap-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.metric-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
}
.metric-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.metric-label {
  font-size: 13px;
  opacity: 0.78;
}
.metric-value {
  font-size: 26px;
  line-height: 1.2;
}
.metric-danger {
  color: #d03050;
}
.metric-warn {
  color: #f0a020;
}
.invocation-name-cell,
.invocation-count-cell,
.invocation-failure-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.invocation-label {
  font-weight: 500;
}
.invocation-code {
  font-size: 12px;
  opacity: 0.78;
}
.invocation-cat-cell {
  display: flex;
  align-items: center;
  gap: 6px;
}
.invocation-breakdown {
  font-size: 12px;
  opacity: 0.75;
}
</style>
