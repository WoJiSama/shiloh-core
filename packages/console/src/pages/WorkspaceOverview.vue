<script setup lang="ts">
import { computed, watch } from 'vue'
import {
  ArrowRight,
  ArrowUpRight,
  Cable,
  Database,
  MonitorSmartphone,
  ShieldAlert,
  ShieldCheck
} from 'lucide-vue-next'
import { NAlert, NButton, NTag } from 'naive-ui'
import { api } from '../lib/api'
import { fetchJarvisApprovals, type JarvisDeviceSummary } from '../lib/jarvisApi'
import { fetchJarvisPersonas, fetchJarvisSettings } from '../lib/jarvisPhase5Api'
import { fetchJarvisMemories } from '../lib/jarvisPhase8Api'
import { fetchJarvisGoals, fetchJarvisReflections } from '../lib/jarvisPhase9Api'
import { count, useOpsResource } from '../lib/operations'
import { workspace, configurationLabel, canInspectQqLogin } from '../lib/workspace'
import { connectionStateLabel } from '../lib/workspaceModel'
import { accountReference, namedId } from '../lib/workspaceNames'
import ShilohInnerLifeCard from '../components/ShilohInnerLifeCard.vue'
import PageHeader from '../components/PageHeader.vue'
import HostReadiness from '../components/HostReadiness.vue'
import WorkspaceQqLogin from '../components/WorkspaceQqLogin.vue'

const data = workspace.data
const connections = computed(() => data.value?.connections ?? [])
const disconnectedQq = computed(() =>
  connections.value.filter(
    ({ account, state }) => account.platform === 'qq' && state === 'disconnected'
  )
)
const connectedCount = computed(
  () => connections.value.filter(({ state }) => state === 'connected').length
)
const previewLimit = 4
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const timestamp = computed(() => {
  if (!data.value) return null
  const date = new Date(data.value.observedAt)
  return Number.isNaN(date.getTime()) ? null : date
})

async function readSummary<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch {
    return null
  }
}

const summary = useOpsResource(async (signal) => {
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) }
  const [nodes, approvals, memories, settings, personas, goals, reflections] = await Promise.all([
    readSummary(() =>
      api<{ available?: boolean; devices: JarvisDeviceSummary[] }>('/api/jarvis/devices', options)
    ),
    readSummary(() => fetchJarvisApprovals(false, options)),
    readSummary(() => fetchJarvisMemories({ limit: 200 }, options)),
    readSummary(() => fetchJarvisSettings(options)),
    readSummary(() => fetchJarvisPersonas(options)),
    readSummary(() => fetchJarvisGoals(options)),
    readSummary(() => fetchJarvisReflections(1, options))
  ])
  const latestReport = Array.isArray(reflections?.reports) ? reflections.reports[0] : undefined
  return {
    devices:
      nodes?.available !== false && Array.isArray(nodes?.devices)
        ? nodes.devices.filter((device) => typeof device?.deviceId === 'string')
        : null,
    approvals:
      approvals?.filter(
        (item) => item?.status === 'awaiting_approval' && item.riskTier === 'L2_CONFIRM_REQUIRED'
      ) ?? null,
    unknownApprovals: approvals?.filter((item) => item?.status === 'unknown') ?? null,
    memories: Array.isArray(memories?.memories) ? memories : null,
    settings,
    personas: personas?.available ? personas.personas : [],
    goals: Array.isArray(goals?.goals)
      ? {
          active: goals.goals.filter((goal) => goal?.status === 'active').length,
          runsToday: goals.runsToday,
          maxRunsPerDay: goals.maxRunsPerDay
        }
      : null,
    pendingSuggestions: Array.isArray(latestReport?.suggestions)
      ? latestReport.suggestions.filter((item) => item?.status === 'pending').length
      : null
  }
})
watch(
  () => data.value?.observedAt,
  () => void summary.refresh()
)

const devices = computed(() => summary.data.value?.devices ?? null)
const approvals = computed(() => summary.data.value?.approvals ?? null)
const unknownApprovals = computed(() => summary.data.value?.unknownApprovals ?? null)
const goalSummary = computed(() => summary.data.value?.goals ?? null)
const pendingSuggestions = computed(() => summary.data.value?.pendingSuggestions ?? null)
const bindings = computed(() => summary.data.value?.settings?.personaBindings)
const personaNames = computed(
  () => new Map(summary.data.value?.personas.map(({ id, name }) => [id, name]))
)
const deviceNames = computed(
  () => new Map(devices.value?.map(({ deviceId, name }) => [deviceId, name]))
)
const bindingPreview = computed(() =>
  [
    { label: '设备绑定', map: bindings.value?.devicePersonas },
    { label: '群聊绑定', map: bindings.value?.groupPersonas }
  ].map(({ label, map }) => ({
    label,
    entries: Object.entries(map ?? {}).slice(0, previewLimit)
  }))
)
const metrics = computed(() => {
  const memory = summary.data.value?.memories
  return [
    {
      to: '/devices',
      label: '在线设备',
      icon: MonitorSmartphone,
      value: devices.value
        ? count(devices.value.filter(({ online }) => online !== false).length)
        : '—',
      detail: devices.value ? `${count(devices.value.length)} 台已配对` : '设备节点状态'
    },
    {
      to: '/channels',
      label: '渠道连接',
      icon: Cable,
      value: data.value ? count(connections.value.length) : '—',
      detail: data.value ? `${count(connectedCount.value)} 条已连接` : '平台连接状态'
    },
    {
      to: '/shiloh',
      label: '待审批 L2',
      icon: ShieldCheck,
      value: approvals.value ? count(approvals.value.length) : '—',
      detail: '等待人工确认'
    },
    {
      to: '/shiloh?panel=verification',
      label: '待核实',
      icon: ShieldAlert,
      value: unknownApprovals.value ? count(unknownApprovals.value.length) : '—',
      detail: '查看结果未知的操作'
    },
    {
      to: '/memory',
      label: '长期记忆 / 向量索引',
      icon: Database,
      value: memory ? (memory.memories.length >= 200 ? '200+' : String(memory.memories.length)) : '—',
      detail: memory
        ? memory.embeddingConfigured
          ? '向量索引已启用'
          : '关键词检索'
        : '索引状态未知'
    }
  ]
})
const readingSummary = computed(() => summary.loading.value && !summary.data.value)
</script>

<template>
  <div class="page-stack workspace-overview">
    <PageHeader title="全局态势总览">
      <template #actions>
        <time v-if="timestamp" class="muted tabular" :datetime="timestamp.toISOString()">
          更新于 {{ timeFormat.format(timestamp) }}
        </time>
        <RouterLink to="/shiloh" custom v-slot="{ href, navigate }">
          <NButton tag="a" :href="href" type="primary" icon-placement="right" @click="navigate">
            进入对话工作台
            <template #icon><ArrowRight :size="16" aria-hidden="true" /></template>
          </NButton>
        </RouterLink>
      </template>
    </PageHeader>

    <NAlert v-if="disconnectedQq.length" type="warning" title="QQ 连接已断开">
      <div v-for="connection in disconnectedQq" :key="connection.id" class="offline-qq">
        <span
          >{{ namedId(connection.id, connection.name) }} ·
          {{ accountReference(connection.account) }}</span
        >
        <WorkspaceQqLogin v-if="canInspectQqLogin(connection)" :connection="connection" primary />
        <RouterLink v-else :to="`/connections/${encodeURIComponent(connection.id)}`"
          >查看 QQ 连接</RouterLink
        >
      </div>
    </NAlert>

    <div class="workspace-metrics">
      <RouterLink
        v-for="metric in metrics"
        :key="metric.label"
        :to="metric.to"
        class="panel workspace-metric"
      >
        <span class="metric-heading">
          <component :is="metric.icon" :size="16" aria-hidden="true" />
          <span>{{ metric.label }}</span>
          <ArrowUpRight :size="14" aria-hidden="true" />
        </span>
        <strong>{{ metric.value }}</strong>
        <small>{{ metric.detail }}</small>
      </RouterLink>
    </div>

    <div class="workspace-columns overview-grid">
      <div class="page-stack">
        <section class="panel">
          <div class="panel-heading">
            <h2>人设分发矩阵预览</h2>
            <RouterLink to="/personas" class="panel-link">
              管理绑定 <ArrowUpRight :size="14" aria-hidden="true" />
            </RouterLink>
          </div>
          <dl v-if="bindings" class="matrix-preview">
            <div>
              <dt>全局默认</dt>
              <dd>
                {{
                  personaNames.get(bindings.defaultPersonaId) ??
                  bindings.defaultPersonaId ??
                  '未设置'
                }}
              </dd>
            </div>
            <div v-for="section in bindingPreview" :key="section.label">
              <dt>{{ section.label }}</dt>
              <dd v-if="section.entries.length">
                <ul class="matrix-bindings">
                  <li v-for="[target, persona] in section.entries" :key="target">
                    <span>{{
                      section.label === '设备绑定' ? (deviceNames.get(target) ?? target) : target
                    }}</span>
                    <ArrowRight :size="12" aria-hidden="true" />
                    <strong>{{ personaNames.get(persona) ?? persona }}</strong>
                  </li>
                </ul>
              </dd>
              <dd v-else class="muted">暂无绑定</dd>
            </div>
          </dl>
          <p v-else class="empty-note">
            {{
              readingSummary
                ? '正在读取人设绑定'
                : summary.data.value?.settings
                  ? '暂无人设绑定'
                  : '暂时无法读取人设绑定'
            }}
          </p>
        </section>

        <section class="panel">
          <div class="panel-heading">
            <h2>渠道连接状态</h2>
            <RouterLink to="/channels" class="panel-link">
              查看渠道 <ArrowUpRight :size="14" aria-hidden="true" />
            </RouterLink>
          </div>
          <HostReadiness />
          <RouterLink
            v-for="connection in connections.slice(0, previewLimit)"
            :key="connection.id"
            :to="`/connections/${encodeURIComponent(connection.id)}`"
            class="workspace-list-row"
          >
            <span class="row-main">
              <strong>{{ namedId(connection.id, connection.name) }}</strong>
              <small>{{ accountReference(connection.account) }}</small>
            </span>
            <span class="status-label">
              <span class="status-dot" :data-state="connection.state" aria-hidden="true" />
              {{ connectionStateLabel(connection.state) }}
            </span>
          </RouterLink>
          <p v-if="!connections.length" class="empty-note">
            {{ data ? '尚无平台连接' : '暂时无法读取渠道连接' }}
          </p>
        </section>
      </div>

      <div class="page-stack">
        <ShilohInnerLifeCard />
        <section class="panel" aria-labelledby="overview-autonomy-title">
          <h2 id="overview-autonomy-title">主动智能与自省</h2>
          <RouterLink to="/memory?tab=goals" class="workspace-list-row">
            <span class="row-main">
              <strong>追踪中目标</strong>
              <small class="tabular">
                今日巡检
                {{
                  goalSummary
                    ? `${count(goalSummary.runsToday)} / ${count(goalSummary.maxRunsPerDay)}`
                    : '—'
                }}
              </small>
            </span>
            <strong class="tabular">{{ goalSummary ? count(goalSummary.active) : '—' }}</strong>
            <ArrowUpRight :size="14" aria-hidden="true" />
          </RouterLink>
          <RouterLink to="/memory?tab=reflections" class="workspace-list-row">
            <span class="row-main">
              <strong>最新自省报告</strong>
              <small>待审阅建议</small>
            </span>
            <strong class="tabular">{{
              pendingSuggestions === null ? '—' : count(pendingSuggestions)
            }}</strong>
            <ArrowUpRight :size="14" aria-hidden="true" />
          </RouterLink>
        </section>

        <section class="panel">
          <div class="panel-heading">
            <h2>设备节点态势</h2>
            <RouterLink to="/devices" class="panel-link">
              查看设备 <ArrowUpRight :size="14" aria-hidden="true" />
            </RouterLink>
          </div>
          <div
            v-for="device in devices?.slice(0, previewLimit)"
            :key="device.deviceId"
            class="workspace-list-row"
          >
            <span class="row-main">
              <strong>{{ device.name || device.deviceId }}</strong>
              <small class="tabular">
                {{ device.platform || '平台未知' }} · {{ device.version || '版本未知' }} ·
                {{ Array.isArray(device.capabilities) ? device.capabilities.length : '—' }} 项能力
              </small>
            </span>
            <span class="status-label">
              <span
                class="status-dot"
                :data-state="device.online === false ? 'offline' : 'online'"
                aria-hidden="true"
              />
              {{ device.online === false ? '离线' : '在线' }}
            </span>
          </div>
          <p v-if="!devices?.length" class="empty-note">
            {{
              readingSummary
                ? '正在读取设备节点'
                : devices
                  ? '尚无配对设备'
                  : '暂时无法读取设备状态'
            }}
          </p>
        </section>

        <section class="panel">
          <div class="panel-heading">
            <h2>待审批与系统状态</h2>
            <RouterLink to="/system" class="panel-link">
              系统设置 <ArrowUpRight :size="14" aria-hidden="true" />
            </RouterLink>
          </div>
          <div
            v-for="approval in approvals?.slice(0, previewLimit)"
            :key="approval.id"
            class="workspace-list-row"
          >
            <span class="row-main"
              ><strong>{{ approval.title || approval.id }}</strong></span
            >
            <NTag size="small" type="warning">L2 待审批</NTag>
          </div>
          <p v-if="!approvals?.length" class="empty-note">
            {{
              readingSummary
                ? '正在读取审批队列'
                : approvals
                  ? '暂无待审批的 L2 请求'
                  : '暂时无法读取审批状态'
            }}
          </p>
          <div class="overview-config workspace-list-row">
            <span class="row-main">
              <strong>服务配置</strong>
              <small v-if="summary.data.value?.settings?.version" class="tabular">
                控制中枢设置版本 {{ summary.data.value.settings.version }}
              </small>
            </span>
            <NTag
              size="small"
              :type="!data ? 'default' : configurationLabel() === '已加载' ? 'success' : 'warning'"
            >
              {{ data ? configurationLabel() : '状态未知' }}
            </NTag>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
@media (min-width: 1024px) {
  .workspace-metrics {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
}
</style>
