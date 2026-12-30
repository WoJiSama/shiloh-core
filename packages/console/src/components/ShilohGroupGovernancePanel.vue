<script setup lang="ts">
import { computed, ref } from 'vue'
import { RefreshCw } from 'lucide-vue-next'
import { NAlert, NButton, NTag, NSelect, NPopconfirm } from 'naive-ui'
import {
  fetchJarvisGovernanceStatus,
  resolveJarvisGovernanceChallenge,
  type GroupGovernancePendingVerification,
  type GroupGovernanceChallengeResolution,
  type GroupGovernanceOutcome,
  type GroupGovernanceTrigger
} from '../lib/governanceApi'
import { count, errorText, useOpsResource } from '../lib/operations'
import JarvisSettingsPanel from './JarvisSettingsPanel.vue'

const triggers: Record<GroupGovernanceTrigger, string> = {
  join_challenge: '入群验证',
  join_verified: '验证通过',
  join_timeout: '验证超时',
  join_resolved: '主人处理验证',
  burst_flood: '刷屏防护',
  ad_guard: '广告拦截'
}
const outcomes = {
  verified: { label: '已验证', type: 'success' },
  prompted: { label: '已提示', type: 'info' },
  warned: { label: '已警告', type: 'warning' },
  muted: { label: '已禁言', type: 'warning' },
  recalled_and_muted: { label: '已撤回并禁言', type: 'warning' },
  allowed: { label: '已放行', type: 'success' },
  cancelled: { label: '已取消验证', type: 'default' },
  timeout_flagged: { label: '已记录超时', type: 'warning' },
  dry_run: { label: '仅记录', type: 'default' },
  error: { label: '处理失败', type: 'error' }
} as const satisfies Record<GroupGovernanceOutcome, { label: string; type: string }>
const modules = [
  { key: 'joinVerificationEnabled', label: '入群验证' },
  { key: 'burstEnabled', label: '刷屏防护' },
  { key: 'adGuardEnabled', label: '广告拦截' }
] as const
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

const selectedGroup = ref<string | null>(null)
const resolving = ref(false)
const actionError = ref('')
const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisGovernanceStatus({ signal, groupId: selectedGroup.value ?? undefined })
)
const groups = computed(() =>
  (data.value?.groups ?? [])
    .filter(({ enabled }) => enabled)
    .map((group) => ({
      ...group,
      modules: modules.filter(({ key }) => group[key]).map(({ label }) => label)
    }))
)
const selectedOnly = (item: { groupId: string }) => !selectedGroup.value || item.groupId === selectedGroup.value
const events = computed(() =>
  (data.value?.events ?? []).filter(selectedOnly).sort((a, b) => b.occurredAt - a.occurredAt).slice(0, 20)
)
const pending = computed(() => (data.value?.pendingVerifications ?? []).filter(selectedOnly))
const groupOptions = computed(() => (data.value?.groups ?? []).map(({ groupId }) =>
  ({ value: groupId, label: `群 ${groupId}` })
))

function selectGroup(groupId: string | null) {
  selectedGroup.value = groupId
  actionError.value = ''
  void refresh()
}

async function resolve(item: GroupGovernancePendingVerification, action: GroupGovernanceChallengeResolution['action']) {
  if (resolving.value || loading.value) return
  resolving.value = true
  actionError.value = ''
  try {
    const { groupId, userId, challengeId } = item
    await resolveJarvisGovernanceChallenge({ groupId, userId, challengeId, action })
  } catch (cause) {
    actionError.value = errorText(cause)
  } finally {
    await refresh()
    resolving.value = false
  }
}
</script>

<template>
  <div class="page-stack">
    <section class="panel governance-status" aria-labelledby="governance-status-title">
      <div class="panel-heading">
        <div class="toolbar">
          <h2 id="governance-status-title">群治理状态</h2>
          <NTag v-if="data" size="small" :type="data.enabled ? 'success' : 'default'">
            {{ data.enabled ? '已启用' : '未启用' }}
          </NTag>
        </div>
        <NButton size="small" secondary :loading="loading" :disabled="loading" @click="refresh">
          <template #icon><RefreshCw :size="14" aria-hidden="true" /></template>
          刷新
        </NButton>
      </div>
      <NAlert v-if="error" type="error" title="无法读取群治理状态">{{ error }}</NAlert>
      <p v-if="loading && !data" class="empty-note" role="status">正在读取群治理状态</p>
      <p v-else-if="data && !data.available" class="empty-note">群治理服务暂不可用</p>
      <template v-else-if="data">
        <div v-if="groups.length" class="governance-groups">
          <article v-for="group in groups" :key="group.groupId" class="governance-group">
            <div class="panel-heading">
              <h3 class="tabular">群 {{ group.groupId }}</h3>
              <NTag
                size="small"
                :type="!data.enabled ? 'default' : group.dryRun ? 'warning' : 'success'"
              >
                {{ !data.enabled ? '已停用' : group.dryRun ? '安全演练' : '执行中' }}
              </NTag>
            </div>
            <div v-if="group.modules.length" class="toolbar">
              <NTag v-for="module in group.modules" :key="module" size="small" :bordered="false">
                {{ module }}
              </NTag>
            </div>
            <p v-else class="muted">暂无启用的治理模块</p>
            <dl class="governance-counts tabular">
              <div>
                <dt>待验证人数</dt>
                <dd>{{ count(group.pendingVerifications) }}</dd>
              </div>
              <div>
                <dt>近期触发次数</dt>
                <dd>{{ count(group.recentTriggerCount) }}</dd>
              </div>
            </dl>
          </article>
        </div>
        <p v-else class="empty-note">暂无已启用的群治理规则</p>
      </template>
    </section>

    <section class="panel" aria-labelledby="governance-audit-title">
      <div class="panel-heading">
        <h2 id="governance-audit-title">近期审计日志</h2>
        <NSelect
          class="governance-group-select"
          :value="selectedGroup"
          :options="groupOptions"
          :disabled="loading || resolving"
          clearable
          placeholder="所有群"
          aria-label="筛选审计与待验证列表的群"
          @update:value="selectGroup"
        />
      </div>
      <h3>待验证列表</h3>
      <NAlert v-if="actionError" type="error">{{ actionError }}</NAlert>
      <ul v-if="pending.length" class="governance-audit">
        <li v-for="item in pending" :key="item.challengeId" class="governance-event">
          <div class="governance-event-heading">
            <div>群 {{ item.groupId }} · {{ item.userName || item.userId }}</div>
            <time :datetime="new Date(item.expiresAt).toISOString()">{{ timeFormat.format(item.expiresAt) }} 到期</time>
          </div>
          <div class="toolbar">
            <NTag v-if="item.dryRun" size="small" type="warning">安全演练</NTag>
            <NButton size="small" secondary :disabled="loading || resolving" @click="resolve(item, 'allow')">放行</NButton>
            <NPopconfirm positive-text="确认" negative-text="返回" @positive-click="resolve(item, 'cancel')">
              <template #trigger>
                <NButton size="small" :disabled="loading || resolving">取消验证并移出待验证列表</NButton>
              </template>
              取消这位成员的待验证状态？
            </NPopconfirm>
          </div>
        </li>
      </ul>
      <p v-else class="empty-note">暂无待验证成员</p>
      <h3>审计事件</h3>
      <ol v-if="events.length" class="governance-audit">
        <li v-for="event in events" :key="event.id" class="governance-event">
          <div class="governance-event-heading">
            <div class="toolbar">
              <NTag size="small" :bordered="false">{{ triggers[event.trigger] }}</NTag>
              <NTag size="small" :type="outcomes[event.outcome].type">
                {{ outcomes[event.outcome].label }}
              </NTag>
              <NTag v-if="event.dryRun" size="small" type="warning">安全演练</NTag>
            </div>
            <time class="muted tabular" :datetime="new Date(event.occurredAt).toISOString()">
              {{ timeFormat.format(event.occurredAt) }}
            </time>
          </div>
          <div class="muted tabular">群 {{ event.groupId }} · 用户 {{ event.userId }}</div>
          <p class="governance-audit-detail">{{ event.detail }}</p>
        </li>
      </ol>
      <p v-else class="empty-note">
        {{
          data?.available ? '暂无审计事件' : loading ? '正在读取审计日志' : '暂时无法读取审计日志'
        }}
      </p>
    </section>

    <section class="panel" aria-labelledby="governance-settings-title">
      <h2 id="governance-settings-title">群治理规则</h2>
      <JarvisSettingsPanel section="governance" @saved="refresh" />
    </section>
  </div>
</template>

<style scoped>
.governance-group-select {
  width: min(100%, 18rem);
}
.governance-groups {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--sp-3);
}
.governance-group {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-surface);
  overflow-wrap: anywhere;
}
.governance-group .panel-heading {
  margin-bottom: 0;
}
.governance-counts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-3) var(--sp-5);
  margin: auto 0 0;
}
.governance-counts dt {
  color: var(--c-muted);
  font-size: 12px;
}
.governance-counts dd {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
}
.governance-audit {
  margin: var(--sp-2) 0 0;
  padding: 0;
  list-style: none;
}
.governance-event {
  display: grid;
  gap: var(--sp-1);
  padding-block: var(--sp-3);
  border-bottom: 1px solid var(--c-border);
  overflow-wrap: anywhere;
}
.governance-event:last-child {
  padding-bottom: 0;
  border: 0;
}
.governance-event-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
}
.governance-event-heading time {
  font-size: 12px;
}
.governance-audit-detail {
  white-space: pre-wrap;
}
@media (max-width: 1024px) {
  .governance-groups {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 768px) {
  .governance-groups {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
