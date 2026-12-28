<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { NAlert, NButton, NCard, NEmpty, NTabs, NTabPane, NTag, useDialog } from 'naive-ui'
import PageHeader from '../components/PageHeader.vue'
import PageState from '../components/PageState.vue'
import EvaluationReport from '../components/EvaluationReport.vue'
import AutomationPanel from '../components/AutomationPanel.vue'
import RepairPanel from '../components/RepairPanel.vue'
import DevelopmentPanel from '../components/DevelopmentPanel.vue'
import QuotaStatus from '../components/QuotaStatus.vue'
import TaskSessionCard from '../components/TaskSessionCard.vue'
import { errorText, useOpsResource } from '../lib/operations'
import {
  fetchTaskCenter,
  getSessionKey,
  performTaskAction,
  type CenterTask,
  type SessionKey,
  type TaskAction
} from '../lib/taskCenterApi'

const { data, error, loading, refresh, updatedAt } = useOpsResource(fetchTaskCenter)
const dialog = useDialog()
const busy = ref(false)
const actionError = ref('')
const actionNotice = ref('')
const tab = ref('tasks')
const showArchived = ref(false)
const statusFilter = ref('all')
const confirmedModelApprovals = ref(new Set<string>())
const indexKey = reactive<SessionKey>({
  workspaceId: '',
  deviceId: '',
  profileId: '',
  sessionId: '',
  provider: 'codex'
})
const keyFields = [
  ['workspaceId', '工作区 ID'],
  ['deviceId', '设备 ID'],
  ['profileId', '配置档案 ID'],
  ['sessionId', '会话 ID']
] as const
const statusLabels: Record<CenterTask['status'], string> = {
  pending: '待审批',
  queued: '排队中',
  running: '执行中',
  succeeded: '已成功',
  failed: '已失败',
  unknown: '结果未知',
  cancelled: '已取消'
}
const statusTypes = {
  pending: 'warning',
  queued: 'info',
  running: 'info',
  succeeded: 'success',
  failed: 'error',
  unknown: 'warning',
  cancelled: 'default'
} as const
const receiptSources = { device: '设备回执', manual: '人工核验', read_only: '只读核验' }
const taskNames: Record<string, string> = {
  'session.index': '索引会话',
  'session.collect': '归集会话内容',
  'cli.resume': '续接 Codex CLI'
}
const pending = computed(
  () => data.value?.tasks.filter((task) => task.status === 'pending').length ?? 0
)
const unknown = computed(
  () => data.value?.tasks.filter((task) => task.status === 'unknown').length ?? 0
)
const tasks = computed(
  () =>
    data.value?.tasks.filter(
      (task) => statusFilter.value === 'all' || task.status === statusFilter.value
    ) ?? []
)
const sessions = computed(
  () => data.value?.sessions.filter((session) => showArchived.value || !session.archived) ?? []
)

async function act(action: TaskAction) {
  if (busy.value || loading.value) return
  busy.value = true
  actionError.value = ''
  actionNotice.value = ''
  try {
    const result = await performTaskAction(action)
    if (!result.ok) throw new Error('request_failed')
    if (action.action === 'approve') confirmedModelApprovals.value.delete(action.approvalId)
    actionNotice.value = action.action === 'discover' ? '已完成本机会话发现。' : '操作已受理。'
    if (action.action === 'submit') {
      actionNotice.value = '已提交申请，请在任务中心审批。'
      statusFilter.value = 'all'
      tab.value = 'tasks'
    }
  } catch (cause) {
    actionError.value = errorText(cause)
  } finally {
    await refresh()
    busy.value = false
  }
}

function eligibleForApproval(task: CenterTask) {
  const job = task.job
  if (job?.capability !== 'cli.resume') return true
  return (
    data.value?.sessions.some(
      (session) =>
        session.deviceId === data.value?.selfDeviceId &&
        session.deviceId === task.deviceId &&
        session.workspaceId === task.workspaceId &&
        session.profileId === job.profileId &&
        session.sessionId === job.sessionId &&
        session.provider === 'codex' &&
        session.nativeVerified === true &&
        (session.modelGrantedUntil ?? 0) > Date.now()
    ) ?? false
  )
}

function approve(task: CenterTask) {
  if (
    task.repairPlan ||
    !task.approvalId ||
    !eligibleForApproval(task) ||
    (task.job?.modelEgress && !confirmedModelApprovals.value.has(task.approvalId))
  )
    return
  const action = { action: 'approve', taskId: task.taskId, approvalId: task.approvalId } as const
  dialog.warning({
    title: '批准任务',
    content: [
      task.reason || '批准后，目标设备可以领取并执行本次任务。',
      '策略版本 ' + task.policyVersion,
      task.job?.modelEgress ? '此任务会将会话内容或提示词发送到外部模型。' : ''
    ]
      .filter(Boolean)
      .join(' '),
    positiveText: '批准执行',
    negativeText: '返回',
    onPositiveClick: () => {
      const current = data.value?.tasks.find(({ taskId }) => taskId === action.taskId)
      if (
        current?.approvalId !== action.approvalId ||
        current.repairPlan ||
        !eligibleForApproval(current)
      ) {
        actionError.value = '任务审批状态或授权已变更，请刷新后重试。'
        return
      }
      return act(action)
    }
  })
}

function submitIndex() {
  const key = getSessionKey(indexKey)
  key.workspaceId = key.workspaceId.trim()
  key.deviceId = key.deviceId.trim() || data.value?.selfDeviceId || ''
  key.profileId = key.profileId.trim()
  key.sessionId = key.sessionId.trim()
  if (key.workspaceId && key.deviceId && key.profileId && key.sessionId) {
    void act({ action: 'submit', key, capability: 'session.index' })
  }
}

function formatTime(value: number) {
  return new Date(value).toLocaleString('zh-CN')
}
const workspacePolicy = 'git-l2-v1'
</script>

<template>
  <div class="page-stack task-center">
    <PageHeader
      title="任务与会话"
      description="审批跨设备任务、核对执行回执，按会话管理内容与模型授权。"
    >
      <template #actions>
        <span v-if="updatedAt" class="muted">更新于 {{ updatedAt }}</span>
        <NButton :loading="loading" :disabled="busy" @click="refresh">刷新</NButton>
      </template>
    </PageHeader>
    <NAlert v-if="error && data" type="error" title="刷新失败">{{ error }}</NAlert>
    <NAlert v-if="actionError" type="error" title="操作失败">{{ actionError }}</NAlert>
    <NAlert v-else-if="actionNotice" type="success" role="status">{{ actionNotice }}</NAlert>
    <PageState :loading="loading && !data" :error="!data ? error : ''" @retry="refresh">
      <template v-if="data">
        <div class="metrics" aria-label="任务与会话概览">
          <div>
            <span>待审批</span><strong>{{ pending }}</strong>
          </div>
          <div>
            <span>结果未知</span><strong>{{ unknown }}</strong>
          </div>
          <div>
            <span>已索引会话</span><strong>{{ data.sessions.length }}</strong>
          </div>
        </div>
        <NTabs v-model:value="tab" type="line" animated>
          <NTabPane name="tasks" tab="任务中心">
            <section class="results" aria-label="任务中心">
              <div class="toolbar">
                <p class="muted">按执行状态查找任务，展开查看尝试和证据。</p>
                <label
                  >状态
                  <select v-model="statusFilter">
                    <option value="all">全部</option>
                    <option v-for="(label, status) in statusLabels" :key="status" :value="status">
                      {{ label }}
                    </option>
                  </select>
                </label>
              </div>
              <NEmpty v-if="!tasks.length" description="暂无符合条件的任务" />
              <NCard v-for="task in tasks" :key="task.taskId" size="small">
                <div class="item-heading">
                  <div>
                    <h3>
                      {{
                        taskNames[task.job?.capability ?? ''] ??
                        task.job?.capability ??
                        (task.repairPlan ? '有界修复 · '+task.repairPlan : undefined) ??
                        (task.event ? '隔离分析 · '+task.event.ruleId+' · '+task.event.event : undefined) ??
                        task.branch?.node ??
                        (task.policyVersion === workspacePolicy ? '工作区变更' : task.subject)
                      }}
                    </h3>
                    <small class="muted"
                      >{{ task.taskId }} · {{ task.workspaceId }} · {{ task.deviceId }} · {{ task.agentId }}</small
                    >
                  </div>
                  <NTag :type="statusTypes[task.status]" size="small">{{
                    statusLabels[task.status]
                  }}</NTag>
                </div>
                <p class="muted">
                  剩余预算 {{ task.remainingBudget }} · 最多 {{ task.maxAttempts }} 次尝试 · 截止
                  {{ formatTime(task.deadlineMs) }}
                </p>
                <p v-if="task.parentTaskId">父任务 {{ task.parentTaskId }} <span v-if="task.branch?.dependencies.length"> · 依赖 {{ task.branch.dependencies.join('、') }}</span></p>
                <p v-if="task.branch?.evidencePending">证据冲突，等待核实，后续分支已暂停。</p>
                <p v-if="task.reason">原因 {{ task.reason }}</p>
                <p class="muted">策略版本 {{ task.policyVersion }}</p>
                <template v-if="task.job">
                  <p>{{ task.job.profileId }} · {{ task.job.sessionId }}</p>
                  <NTag v-if="task.job.modelEgress" type="warning" size="small">将发送到模型</NTag>
                  <details v-if="task.job.prompt" :open="task.status === 'pending'">
                    <summary>续接提示词</summary>
                    <pre>{{ task.job.prompt }}</pre>
                  </details>
                </template>
                <div
                  v-if="task.status === 'pending' && task.approvalId && task.job?.modelEgress"
                  class="actions"
                >
                  <label>
                    <input
                      v-model="confirmedModelApprovals"
                      type="checkbox"
                      :value="task.approvalId"
                      :disabled="busy || loading"
                    />
                    我确认此次执行会向外部模型发送会话内容或提示词
                  </label>
                </div>
                <p v-if="task.status === 'pending' && !eligibleForApproval(task)" class="muted">
                  续接审批需要已核验的本机 Codex 会话和有效的外部模型授权。
                </p>
                <div class="actions">
                  <NButton v-if="task.repairPlan" size="small" @click="tab = 'repairs'">
                    查看有界修复
                  </NButton>
                  <NButton
                    v-if="!task.repairPlan && task.status === 'pending' && task.approvalId"
                    type="primary"
                    size="small"
                    :disabled="
                      busy ||
                      loading ||
                      !eligibleForApproval(task) ||
                      (task.job?.modelEgress && !confirmedModelApprovals.has(task.approvalId))
                    "
                    @click="approve(task)"
                    >批准</NButton
                  >
                  <NButton
                    v-if="task.job && ['pending', 'queued', 'running'].includes(task.status)"
                    size="small"
                    :disabled="busy || loading"
                    @click="act({ action: 'cancel', taskId: task.taskId })"
                    >取消任务</NButton
                  >
                  <NButton
                    v-if="task.job && task.status === 'failed'"
                    size="small"
                    :disabled="busy || loading"
                    @click="act({ action: 'retry', taskId: task.taskId })"
                    >申请重试</NButton
                  >
                </div>
                <details v-if="task.runs.length" :open="task.status === 'unknown'">
                  <summary>执行记录与证据（{{ task.runs.length }}）</summary>
                  <article v-for="run in task.runs" :key="run.executionId" class="run">
                    <div class="item-heading">
                      <div>
                        <strong>第 {{ run.attempt }} 次尝试</strong> · {{ run.executionId }}
                      </div>
                      <NTag :type="statusTypes[run.status]" size="small">{{
                        statusLabels[run.status]
                      }}</NTag>
                    </div>
                    <p class="muted">
                      入队 {{ formatTime(run.queuedAt)
                      }}<template v-if="run.startedAt">
                        · 开始 {{ formatTime(run.startedAt) }}</template
                      ><template v-if="run.finishedAt">
                        · 结束 {{ formatTime(run.finishedAt) }}</template
                      >
                    </p>
                    <p v-if="run.artifactId">
                      执行产物 <code>{{ run.artifactId }}</code>
                    </p>
                    <p v-if="!run.receipts.length" class="muted">暂无执行回执</p>
                    <ul v-else class="receipts">
                      <li v-for="(receipt, index) in run.receipts" :key="index">
                        <strong>{{ receiptSources[receipt.source] }}</strong> ·
                        {{ statusLabels[receipt.status] }} · {{ receipt.deviceId }} ·
                        {{ formatTime(receipt.receivedAt) }}
                        <div v-if="receipt.verifiedBy">核验方 {{ receipt.verifiedBy }}</div>
                        <div v-if="receipt.artifactId">
                          回执产物 <code>{{ receipt.artifactId }}</code>
                        </div>
                        <div>
                          SHA-256 <code>{{ receipt.evidenceSha256 }}</code>
                        </div>
                      </li>
                    </ul>
                    <NButton
                      v-if="!task.repairPlan && !task.event && !task.branch && task.policyVersion !== workspacePolicy && run.status === 'unknown'"
                      size="small"
                      :disabled="busy || loading"
                      @click="
                        act({
                          action: 'reconcile',
                          taskId: task.taskId,
                          executionId: run.executionId
                        })
                      "
                      >只读核验</NButton
                    >
                  </article>
                </details>
              </NCard>
            </section>
          </NTabPane>
          <NTabPane name="sessions" tab="会话中心" display-directive="if">
            <section class="results" aria-label="会话中心">
              <NCard size="small" title="发现本机会话">
                <p class="muted">在已授权的本地导出文件中查找会话。</p>
                <NButton :disabled="busy || loading" @click="act({ action: 'discover' })"
                  >发现本机会话</NButton
                >
              </NCard>
              <NCard size="small" title="申请索引会话">
                <form class="results" @submit.prevent="submitIndex">
                  <p class="muted">填写已获授权的工作区和会话标识。任务获批后建立索引。</p>
                  <div class="key-form">
                    <label v-for="[field, label] in keyFields" :key="field"
                      >{{ label }}
                      <input
                        v-model="indexKey[field]"
                        :required="field !== 'deviceId'"
                        :placeholder="field === 'deviceId' ? data.selfDeviceId : undefined"
                        :disabled="busy || loading"
                      />
                    </label>
                    <label
                      >来源
                      <select v-model="indexKey.provider" :disabled="busy || loading">
                        <option value="codex">Codex</option>
                        <option value="claude">Claude</option>
                        <option value="agy">Antigravity</option>
                        <option value="ide">IDE</option>
                      </select>
                    </label>
                  </div>
                  <div>
                    <NButton type="primary" attr-type="submit" :disabled="busy || loading"
                      >提交索引申请</NButton
                    >
                  </div>
                </form>
              </NCard>
              <div class="toolbar">
                <p class="muted">归档和简报设置管理会话展示。执行证据可在任务中心查看。</p>
                <label><input v-model="showArchived" type="checkbox" /> 显示归档会话</label>
              </div>
              <NEmpty v-if="!sessions.length" description="暂无可显示的会话" />
              <TaskSessionCard
                v-for="session in sessions"
                :key="JSON.stringify(getSessionKey(session))"
                :session="session"
                :busy="busy || loading"
                :self-device-id="data.selfDeviceId"
                @action="act"
              />
            </section>
          </NTabPane>
          <NTabPane name="evaluations" tab="评测报告" display-directive="if">
            <EvaluationReport />
          </NTabPane>
          <NTabPane name="automation" tab="事件规则" display-directive="if">
            <AutomationPanel />
          </NTabPane>
          <NTabPane name="repairs" tab="修复与版本诊断" display-directive="if">
            <RepairPanel @change="refresh" />
          </NTabPane>
          <NTabPane name="review" tab="代码评审" display-directive="if">
            <DevelopmentPanel @change="refresh" />
          </NTabPane>
          <NTabPane name="quota" tab="额度与档案" display-directive="if">
            <QuotaStatus v-if="data.quota" :summary="data.quota" />
            <NEmpty v-else description="尚无额度记录" />
          </NTabPane>
        </NTabs>
      </template>
    </PageState>
  </div>
</template>

<style scoped>
.task-center {
  min-width: 0;
}
.metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: clamp(6px, 2vw, 16px);
}
.metrics > div {
  display: grid;
  gap: 4px;
  padding: clamp(8px, 2vw, 16px);
  border: 1px solid var(--line, #8884);
  border-radius: 10px;
}
.metrics span,
.muted {
  opacity: 0.72;
}
.metrics strong {
  font-size: clamp(1.3rem, 3vw, 1.9rem);
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.results {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.results p {
  margin: 6px 0;
}
.item-heading,
.toolbar,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.item-heading,
.toolbar {
  justify-content: space-between;
}
.item-heading h3 {
  margin: 0;
  font-size: 1rem;
}
.key-form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr));
  gap: 10px;
}
.key-form label {
  display: grid;
  gap: 4px;
}
.key-form input,
select {
  min-width: 0;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--line, #8886);
  border-radius: 5px;
  padding: 5px 8px;
}
select option {
  color: CanvasText;
  background: Canvas;
}
.actions:not(:empty),
details {
  margin-top: 8px;
}
summary {
  cursor: pointer;
}
.run {
  margin: 8px 0;
  padding: 10px;
  border: 1px solid var(--n-border-color);
  border-radius: 6px;
}
.receipts {
  padding-inline-start: 20px;
}
.results :is(p, small, strong, code, pre, h3, .run) {
  overflow-wrap: anywhere;
}
pre {
  white-space: pre-wrap;
}
</style>
