<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NAlert, NButton, NCard, NEmpty } from 'naive-ui'
import { api } from '../lib/api'
import { useOpsResource } from '../lib/operations'

interface Plan {
  id: string
  fullName: string
  gateId: string
  workspaceId: string
  remoteId: string
  deviceId: string
  path: string
  tool: string
  requiredJob: string
  failureStep: string
  maxRetries: number
  budgetUnits: number
  timeoutMs: number
  version: string
  target: {
    repositoryId: string
    targetRef: string
    expectedCommitSha: string
    gatePolicyVersion: string
  }
}

interface Attempt {
  executionId: string
  attempt: number
  status: string
  revision?: string
  artifactId?: string
}

interface RepairTask {
  taskId: string
  planId: string
  closed: string | null
  approvalId: string | null
  deadlineMs: number
  version: string
  attempts: Attempt[]
}

interface Diagnostics {
  status: string
  source: string
  generation: number | null
  version: number | null
  devices: Array<{
    deviceId: string
    state: string
    generation: number
    version: number
    reportedAt: number
    drift: string
  }>
}

type Approval = { action: 'approve'; taskId: string; approvalId: string; version: string }
type Cancel = { action: 'cancel'; taskId: string }
type RepairAction =
  | Approval
  | Cancel
  | { action: 'request'; id: string; version: string }
  | { action: 'reconcile'; taskId: string; executionId: string }

type ArtifactKey = { taskId: string; executionId: string; artifactId: string }
type ArtifactPage = { text: string; nextOffset: number | null; trust: 'untrusted' }

const emit = defineEmits<{ change: [] }>()
const repairPath = '/api/repairs'
const options = { cache: 'no-store', redirect: 'error' } as const
const {
  data: repairs,
  loading,
  error,
  refresh
} = useOpsResource((signal) =>
  api<{ plans: Plan[]; tasks: RepairTask[] }>(repairPath, { ...options, signal })
)
const diagnostics = useOpsResource((signal) =>
  api<Diagnostics>('/api/cli-config', { ...options, signal })
)
const plansById = computed(() => new Map(repairs.value?.plans.map((plan) => [plan.id, plan])))
const busy = ref(false)
const blocked = computed(() => busy.value || loading.value || !!error.value || !repairs.value)
const failure = ref('')
const notice = ref('')
const confirmation = ref<Approval | Cancel | null>(null)
const artifact = ref<(ArtifactKey & ArtifactPage) | null>(null)
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval>
let active = true
onMounted(() => {
  clock = setInterval(() => {
    now.value = Date.now()
  }, 1000)
})
onUnmounted(() => {
  active = false
  clearInterval(clock)
})

const statusLabels: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  succeeded: '已成功',
  failed: '已失败',
  cancelled: '已取消',
  expired: '已过期',
  unknown: '结果未知',
  reconcile: '等待对账',
  reconciled: '已对账',
  accepted: '门禁已通过',
  review_required: '需要人工审查',
  target_changed: '目标已变更',
  verification_unavailable: '门禁暂不可用',
  insufficient_evidence: '证据不足',
  no_effective_change: '没有有效变更',
  evidence_changed: '证据已变更',
  disabled: '未启用',
  invalid: '配置无效',
  stale: '版本过旧或冲突',
  ready: '已就绪',
  unavailable: '暂不可用',
  in_sync: '已同步',
  behind: '落后',
  ahead: '超前',
  diverged: '版本分歧',
  managed: '受管理',
  drifted: '已漂移',
  local_drift: '本地漂移',
  uninitialized: '未初始化',
  revoked: '已撤销'
}
const resultText = (value: string) => statusLabels[value] ?? value
const formatTime = (value: number) => new Date(value).toLocaleString('zh-CN')

function requestBlocked(plan: Plan) {
  return repairs.value?.tasks.some(
    (task) =>
      (task.closed === null && (task.planId === plan.id || plansById.value.get(task.planId)?.workspaceId === plan.workspaceId)) ||
      (plansById.value.get(task.planId)?.workspaceId === plan.workspaceId &&
        task.attempts.some((attempt) => attempt.status === 'unknown'))
  )
}

function canApprove(task: RepairTask) {
  const plan = plansById.value.get(task.planId)
  return (
    task.closed === null &&
    !!task.approvalId &&
    task.deadlineMs > now.value &&
    !!plan?.fullName &&
    task.version === plan.version
  )
}

function askApproval(task: RepairTask) {
  if (blocked.value || !canApprove(task) || !task.approvalId) return
  confirmation.value = {
    action: 'approve',
    taskId: task.taskId,
    approvalId: task.approvalId,
    version: task.version
  }
}

async function confirm() {
  const action = confirmation.value
  confirmation.value = null
  if (!action || blocked.value) return
  now.value = Date.now()
  const task = repairs.value?.tasks.find(({ taskId }) => taskId === action.taskId)
  if (
    !task ||
    task.closed !== null ||
    (action.action === 'approve' &&
      (!canApprove(task) ||
        task.approvalId !== action.approvalId ||
        task.version !== action.version))
  ) {
    failure.value = '审批状态、目标版本或截止时间已变更。请刷新后核对。'
    return
  }
  await perform(action)
}

async function refreshRepairs() {
  confirmation.value = null
  artifact.value = null
  await refresh()
}

async function perform(action: RepairAction) {
  if (blocked.value) return
  confirmation.value = null
  busy.value = true
  failure.value = ''
  notice.value = ''
  try {
    const result = await api<{ status?: string }>(repairPath, {
      ...options,
      method: 'POST',
      body: JSON.stringify(action)
    })
    switch (action.action) {
      case 'request':
        notice.value = '已提交修复申请，请核对目标后单独确认批准。'
        break
      case 'approve':
        notice.value = '已批准修复。请刷新查看执行和门禁结果。'
        break
      case 'cancel':
        notice.value = '已提交取消，请查看最新执行记录。'
        break
      case 'reconcile':
        notice.value =
          result?.status === 'succeeded' ? '只读对账已确认门禁通过。' : '只读对账后结果仍然未知。'
        break
    }
  } catch {
    failure.value = '操作结果未能确认。请核对最新记录、目标版本和当前权限。'
  } finally {
    if (active) {
      await refresh()
      emit('change')
      busy.value = false
    }
  }
}

async function readArtifact(key: ArtifactKey, offset: number) {
  if (blocked.value) return
  busy.value = true
  confirmation.value = null
  artifact.value = null
  failure.value = ''
  try {
    const page = await api<ArtifactPage>(repairPath, {
      ...options,
      method: 'POST',
      body: JSON.stringify({ action: 'read', ...key, offset: String(offset) })
    })
    if (!active) return
    if (
      page.trust !== 'untrusted' ||
      typeof page.text !== 'string' ||
      (page.nextOffset !== null &&
        (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset))
    ) {
      throw new Error('invalid_artifact_page')
    }
    artifact.value = { ...key, ...page }
  } catch {
    if (active) failure.value = '无法读取证据片段。请核对当前权限和证据状态。'
  } finally {
    busy.value = false
  }
}

function openArtifact(task: RepairTask, attempt: Attempt) {
  if (attempt.artifactId)
    void readArtifact(
      {
        taskId: task.taskId,
        executionId: attempt.executionId,
        artifactId: attempt.artifactId
      },
      0
    )
}

function nextArtifact() {
  if (artifact.value?.nextOffset == null) return
  const { taskId, executionId, artifactId, nextOffset } = artifact.value
  void readArtifact({ taskId, executionId, artifactId }, nextOffset)
}
</script>

<template>
  <section class="repair-panel" aria-label="有界修复与 CLI 版本诊断">
    <NCard size="small" title="有界修复">
      <div class="actions">
        <NButton :loading="loading" :disabled="busy || loading" @click="refreshRepairs">
          刷新修复记录
        </NButton>
      </div>
      <NAlert v-if="error" type="warning">无法加载修复记录。请核对主机配置和当前权限。</NAlert>
      <NAlert v-if="failure" type="warning">{{ failure }}</NAlert>
      <p v-if="notice" role="status">{{ notice }}</p>
      <NEmpty
        v-if="repairs && !error && !repairs.plans.length"
        description="主机未配置有界修复计划"
      />
    </NCard>

    <template v-if="repairs && !error">
      <NCard v-for="plan in repairs.plans" :key="plan.id" size="small" :title="plan.id">
        <p>批准后，目标设备可执行此 L2 有界修复，并向下列仓库和分支推送指定文件的变更。</p>
        <dl class="facts">
          <div>
            <dt>推送仓库</dt>
            <dd>{{ plan.fullName }} · {{ plan.target.repositoryId }} · {{ plan.remoteId }}</dd>
          </div>
          <div>
            <dt>推送分支</dt>
            <dd>{{ plan.target.targetRef }}</dd>
          </div>
          <div>
            <dt>修改文件</dt>
            <dd>{{ plan.path }}</dd>
          </div>
          <div>
            <dt>执行设备与工作区</dt>
            <dd>{{ plan.deviceId }} · {{ plan.workspaceId }}</dd>
          </div>
          <div>
            <dt>修复工具</dt>
            <dd>{{ plan.tool }}</dd>
          </div>
          <div>
            <dt>尝试上限</dt>
            <dd>{{ 1 + plan.maxRetries }} 次（可重试 {{ plan.maxRetries }} 次）</dd>
          </div>
          <div>
            <dt>预算</dt>
            <dd>{{ plan.budgetUnits }} 单位</dd>
          </div>
          <div>
            <dt>申请有效期</dt>
            <dd>{{ plan.timeoutMs / 1000 }} 秒</dd>
          </div>
          <div>
            <dt>必需检查与失败步骤</dt>
            <dd>{{ plan.requiredJob }} · {{ plan.failureStep }}</dd>
          </div>
          <div>
            <dt>门禁与策略版本</dt>
            <dd>{{ plan.gateId }} · {{ plan.target.gatePolicyVersion }}</dd>
          </div>
          <div>
            <dt>预期提交</dt>
            <dd>{{ plan.target.expectedCommitSha }}</dd>
          </div>
          <div>
            <dt>修复授权版本</dt>
            <dd>{{ plan.version }}</dd>
          </div>
        </dl>
        <p v-if="requestBlocked(plan)">此计划已有未关闭的任务，或工作区仍有结果未知的尝试。</p>
        <NButton
          :disabled="blocked || !plan.fullName || !!requestBlocked(plan)"
          @click="perform({ action: 'request', id: plan.id, version: plan.version })"
          >申请修复</NButton
        >
        <article
          v-for="task in repairs.tasks.filter(
            (item) => item.planId === plan.id && item.closed === null && item.approvalId
          )"
          :key="task.taskId"
          class="record"
        >
          <p>
            待审批任务 <code>{{ task.taskId }}</code> · 截止 {{ formatTime(task.deadlineMs) }}
          </p>
          <p v-if="task.version !== plan.version">申请的授权版本已变更。</p>
          <p v-else-if="task.deadlineMs <= now">申请已过截止时间。</p>
          <div v-if="confirmation?.action === 'approve' && confirmation.taskId === task.taskId">
            <p>
              确认授权设备 {{ plan.deviceId }} 执行此 L2 修复并推送至 {{ plan.fullName }} ·
              {{ plan.target.targetRef }} · {{ plan.path }}？
            </p>
            <div class="actions">
              <NButton type="warning" :disabled="blocked || !canApprove(task)" @click="confirm"
                >确认批准并允许推送</NButton
              >
              <NButton @click="confirmation = null">返回</NButton>
            </div>
          </div>
          <NButton v-else :disabled="blocked || !canApprove(task)" @click="askApproval(task)"
            >核对并审批</NButton
          >
        </article>
      </NCard>

      <NCard size="small" title="修复历史">
        <NEmpty v-if="!repairs.tasks.length" description="暂无修复记录" />
        <article v-for="task in repairs.tasks" :key="task.taskId" class="record">
          <strong>{{ task.planId }}</strong> ·
          {{ task.closed ? resultText(task.closed) : task.approvalId ? '待审批' : '执行中' }}
          <p>
            任务 <code>{{ task.taskId }}</code> · 截止 {{ formatTime(task.deadlineMs) }}
          </p>
          <p v-if="task.version">
            授权版本 <code>{{ task.version }}</code>
          </p>
          <p v-if="!task.attempts.length">暂无执行尝试</p>
          <ol v-else>
            <li v-for="attempt in task.attempts" :key="attempt.executionId">
              <p>
                第 {{ attempt.attempt }} 次 · {{ resultText(attempt.status) }} ·
                <code>{{ attempt.executionId }}</code>
              </p>
              <p v-if="attempt.revision">
                修复提交 <code>{{ attempt.revision }}</code>
              </p>
              <div class="actions">
                <NButton
                  v-if="
                    attempt.status === 'unknown' &&
                    attempt.revision &&
                    task.version === plansById.get(task.planId)?.version
                  "
                  size="small"
                  :disabled="blocked"
                  @click="
                    perform({
                      action: 'reconcile',
                      taskId: task.taskId,
                      executionId: attempt.executionId
                    })
                  "
                  >只读对账</NButton
                >
                <NButton
                  v-if="attempt.artifactId"
                  size="small"
                  :disabled="blocked"
                  @click="openArtifact(task, attempt)"
                >
                  查看证据片段
                </NButton>
              </div>
              <div
                v-if="
                  artifact?.taskId === task.taskId &&
                  artifact.executionId === attempt.executionId &&
                  artifact.artifactId === attempt.artifactId
                "
                class="record"
              >
                <p>
                  Artifact <code>{{ artifact.artifactId }}</code> · 不可信纯文本
                </p>
                <pre>{{ artifact.text }}</pre>
                <div class="actions">
                  <NButton
                    v-if="artifact.nextOffset !== null"
                    size="small"
                    :disabled="blocked"
                    @click="nextArtifact"
                    >下一片段</NButton
                  >
                  <NButton size="small" @click="artifact = null">关闭证据</NButton>
                </div>
              </div>
            </li>
          </ol>
          <template
            v-if="
              task.closed === null && !task.attempts.some((attempt) => attempt.status === 'unknown')
            "
          >
            <div v-if="confirmation?.action === 'cancel' && confirmation.taskId === task.taskId">
              <p>确认取消修复任务 {{ task.taskId }}？已完成的推送仍保留在远端。</p>
              <div class="actions">
                <NButton type="warning" :disabled="blocked" @click="confirm">确认取消任务</NButton>
                <NButton @click="confirmation = null">返回</NButton>
              </div>
            </div>
            <NButton
              v-else
              size="small"
              :disabled="blocked"
              @click="confirmation = { action: 'cancel', taskId: task.taskId }"
            >
              取消修复任务
            </NButton>
          </template>
        </article>
      </NCard>
    </template>

    <NCard size="small" title="CLI 版本诊断">
      <div class="actions">
        <NButton
          :loading="diagnostics.loading.value"
          :disabled="diagnostics.loading.value"
          @click="diagnostics.refresh"
        >
          刷新版本诊断
        </NButton>
      </div>
      <NAlert v-if="diagnostics.error.value" type="warning">无法加载 CLI 版本诊断。</NAlert>
      <template v-else-if="diagnostics.data.value">
        <dl class="facts">
          <div>
            <dt>配置状态</dt>
            <dd>{{ resultText(diagnostics.data.value.status) }}</dd>
          </div>
          <div>
            <dt>配置来源</dt>
            <dd>{{ diagnostics.data.value.source }}</dd>
          </div>
          <div>
            <dt>代数与版本</dt>
            <dd>
              {{ diagnostics.data.value.generation ?? '—' }} ·
              {{ diagnostics.data.value.version ?? '—' }}
            </dd>
          </div>
        </dl>
        <NEmpty v-if="!diagnostics.data.value.devices.length" description="暂无设备上报" />
        <article
          v-for="device in diagnostics.data.value.devices"
          :key="device.deviceId"
          class="record"
        >
          <strong>{{ device.deviceId }}</strong> · {{ resultText(device.state) }} ·
          {{ resultText(device.drift) }}
          <p>
            设备代数与版本 {{ device.generation }} · {{ device.version }} · 上报于
            {{ formatTime(device.reportedAt) }}
          </p>
        </article>
      </template>
    </NCard>
  </section>
</template>

<style scoped>
.repair-panel {
  display: grid;
  gap: 12px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-block: 8px;
}
.facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 8px 16px;
  margin-block: 12px;
}
dt {
  font-weight: 600;
}
dd {
  margin: 0;
}
.record {
  margin-block: 10px;
  padding: 10px;
  border: 1px solid var(--n-border-color, #8884);
  border-radius: 6px;
}
p {
  margin-block: 6px;
}
ol {
  padding-inline-start: 20px;
}
pre {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
