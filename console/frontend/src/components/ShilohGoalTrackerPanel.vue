<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { RefreshCw } from 'lucide-vue-next'
import { NAlert, NButton, NInput, NInputNumber, NSwitch, NTag } from 'naive-ui'
import {
  createJarvisGoal,
  fetchJarvisGoals,
  runJarvisGoal,
  setJarvisGoalStatus,
  type TrackedGoalDto,
  type TrackedGoalStatus
} from '../lib/jarvisPhase9Api'
import { count, errorText, useOpsResource } from '../lib/operations'
import JarvisSettingsPanel from './JarvisSettingsPanel.vue'

const goalStatuses = {
  active: { label: '追踪中', type: 'success' },
  paused: { label: '已暂停', type: 'warning' },
  completed: { label: '已完成', type: 'info' },
  cancelled: { label: '已取消', type: 'default' }
} as const satisfies Record<TrackedGoalStatus, { label: string; type: string }>
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

type GoalAction = { kind: 'create' } | { kind: 'run' | 'status'; goalId: string }
const pending = ref<GoalAction>()
const actionError = ref<{ goalId?: string; text: string }>()
const confirmingId = ref<string>()
const title = ref('')
const objective = ref('')
const intervalHours = ref<number | null>(null)
const notifyOnChange = ref(true)
let writing: Promise<TrackedGoalDto> | undefined
let leaving = false
onBeforeUnmount(() => {
  leaving = true
})

const { data, loading, error, refresh } = useOpsResource(async (signal) => {
  // A visibility refresh can start while a write is in progress.
  await writing?.catch(() => undefined)
  signal.throwIfAborted()
  return fetchJarvisGoals({ signal })
})
const busy = computed(() => loading.value || Boolean(pending.value))
const activeCount = computed(
  () => data.value?.goals.filter((goal) => goal.status === 'active').length
)
const canCreate = computed(
  () =>
    title.value.trim().length > 0 &&
    objective.value.trim().length >= 4 &&
    (intervalHours.value === null ||
      (Number.isInteger(intervalHours.value) &&
        intervalHours.value >= 1 &&
        intervalHours.value <= 168))
)

async function mutate(action: GoalAction, request: () => Promise<TrackedGoalDto>) {
  if (busy.value || !data.value) return false
  pending.value = action
  actionError.value = undefined
  try {
    writing = request()
    const goal = await writing
    if (leaving) return false
    const current = data.value
    data.value = {
      ...current,
      goals: current.goals.some((item) => item.id === goal.id)
        ? current.goals.map((item) => (item.id === goal.id ? goal : item))
        : [...current.goals, goal],
      runsToday: current.runsToday + (action.kind === 'run' ? 1 : 0)
    }
    confirmingId.value = undefined
    if (action.kind === 'run') await refresh()
    return !leaving
  } catch (cause) {
    if (!leaving) {
      actionError.value = {
        goalId: action.kind === 'create' ? undefined : action.goalId,
        text: errorText(cause)
      }
    }
    return false
  } finally {
    writing = undefined
    pending.value = undefined
  }
}

async function createGoal() {
  if (!canCreate.value) return
  const created = await mutate({ kind: 'create' }, async () => {
    const { goal } = await createJarvisGoal({
      title: title.value.trim(),
      objective: objective.value.trim(),
      intervalHours: intervalHours.value ?? undefined,
      notifyOnChange: notifyOnChange.value
    })
    return goal
  })
  if (!created) return
  title.value = ''
  objective.value = ''
  intervalHours.value = null
  notifyOnChange.value = true
}

function runGoal(id: string) {
  return mutate({ kind: 'run', goalId: id }, async () => {
    const { goal, finding } = await runJarvisGoal(id)
    return { ...goal, lastFinding: finding }
  })
}

function changeStatus(id: string, status: Parameters<typeof setJarvisGoalStatus>[1]) {
  if (status === 'cancelled' && confirmingId.value !== id) return
  return mutate({ kind: 'status', goalId: id }, async () => {
    const { goal } = await setJarvisGoalStatus(id, status)
    return goal
  })
}
</script>

<template>
  <div class="page-stack">
    <section class="panel goal-controls" aria-labelledby="goal-tracker-title">
      <div class="panel-heading">
        <h2 id="goal-tracker-title">目标追踪</h2>
        <div class="toolbar">
          <div v-if="data" class="goal-counters" aria-live="polite">
            <span
              >追踪中 <strong class="tabular">{{ count(activeCount) }}</strong></span
            >
            <span>
              今日巡检
              <strong class="tabular"
                >{{ count(data.runsToday) }} / {{ count(data.maxRunsPerDay) }}</strong
              >
            </span>
          </div>
          <NButton size="small" secondary :loading="loading" :disabled="busy" @click="refresh">
            <template #icon><RefreshCw :size="14" aria-hidden="true" /></template>
            刷新
          </NButton>
        </div>
      </div>
      <NAlert v-if="error" type="error" title="无法读取追踪目标">{{ error }}</NAlert>
      <p v-else-if="loading && !data" class="empty-note" role="status">正在读取追踪目标</p>
      <form
        v-if="data"
        class="goal-form"
        aria-labelledby="goal-create-title"
        @submit.prevent="createGoal"
      >
        <h3 id="goal-create-title">新增追踪目标</h3>
        <div class="goal-form-fields">
          <label class="form-field">
            <span>目标标题</span>
            <NInput
              v-model:value="title"
              :maxlength="120"
              :disabled="busy"
              :input-props="{ 'aria-label': '目标标题' }"
            />
          </label>
          <label class="form-field">
            <span>巡检间隔（小时）</span>
            <NInputNumber
              v-model:value="intervalHours"
              :min="1"
              :max="168"
              :precision="0"
              :disabled="busy"
              placeholder="使用默认间隔"
              :input-props="{ 'aria-label': '巡检间隔（小时）' }"
            />
          </label>
        </div>
        <label class="form-field">
          <span>追踪说明</span>
          <NInput
            v-model:value="objective"
            type="textarea"
            :rows="3"
            :maxlength="2000"
            :disabled="busy"
            placeholder="填写要关注的进展，至少 4 个字符"
            :input-props="{ 'aria-label': '追踪说明' }"
          />
        </label>
        <NAlert v-if="actionError && !actionError.goalId" type="error">{{
          actionError.text
        }}</NAlert>
        <div class="goal-form-footer">
          <label class="goal-notification">
            <NSwitch v-model:value="notifyOnChange" :disabled="busy" aria-label="有变化时通知" />
            有变化时通知
          </label>
          <NButton
            type="primary"
            attr-type="submit"
            :loading="pending?.kind === 'create'"
            :disabled="busy || !canCreate"
          >
            创建目标
          </NButton>
        </div>
      </form>
    </section>

    <section v-if="data?.goals.length" class="goal-grid" aria-label="追踪目标列表">
      <article v-for="goal in data.goals" :key="goal.id" class="panel goal-card">
        <div class="panel-heading">
          <h3>{{ goal.title }}</h3>
          <NTag size="small" :type="goalStatuses[goal.status].type">
            {{ goalStatuses[goal.status].label }}
          </NTag>
        </div>
        <p class="goal-text">{{ goal.objective }}</p>
        <small class="muted tabular">
          已巡检 {{ count(goal.runCount) }} 次 · 每 {{ count(goal.intervalHours) }} 小时
        </small>
        <div v-if="goal.lastFinding" class="goal-finding">
          <div class="goal-finding-heading">
            <NTag size="small" :type="goal.lastFinding.changed ? 'success' : 'default'">
              {{ goal.lastFinding.changed ? '有新进展' : '无变化' }}
            </NTag>
            <time class="muted tabular" :datetime="new Date(goal.lastFinding.ranAt).toISOString()">
              {{ timeFormat.format(goal.lastFinding.ranAt) }}
            </time>
          </div>
          <p class="goal-text">{{ goal.lastFinding.summary }}</p>
          <p v-if="goal.lastFinding.error" class="goal-finding-error">
            巡检异常 · {{ goal.lastFinding.error }}
          </p>
        </div>
        <p v-else class="muted">暂无巡检结果</p>
        <NAlert v-if="actionError?.goalId === goal.id" type="error">{{ actionError.text }}</NAlert>
        <div
          v-if="goal.status === 'active' || goal.status === 'paused'"
          class="goal-actions toolbar"
        >
          <template v-if="confirmingId === goal.id">
            <span>确认取消此目标？</span>
            <NButton
              size="small"
              type="error"
              :disabled="busy"
              @click="changeStatus(goal.id, 'cancelled')"
            >
              确认取消
            </NButton>
            <NButton size="small" quaternary :disabled="busy" @click="confirmingId = undefined">
              保留目标
            </NButton>
          </template>
          <template v-else>
            <NButton
              size="small"
              secondary
              type="primary"
              :loading="pending?.kind === 'run' && pending.goalId === goal.id"
              :disabled="busy"
              @click="runGoal(goal.id)"
            >
              立即巡检
            </NButton>
            <NButton
              size="small"
              secondary
              :disabled="busy"
              @click="changeStatus(goal.id, goal.status === 'active' ? 'paused' : 'active')"
            >
              {{ goal.status === 'active' ? '暂停' : '恢复' }}
            </NButton>
            <NButton size="small" quaternary :disabled="busy" @click="confirmingId = goal.id">
              取消
            </NButton>
          </template>
        </div>
      </article>
    </section>
    <p v-else-if="data" class="panel empty-note">暂无追踪目标</p>

    <section class="panel" aria-labelledby="goal-settings-title">
      <h2 id="goal-settings-title">目标追踪设置</h2>
      <JarvisSettingsPanel section="goals" @saved="refresh" />
    </section>
  </div>
</template>

<style scoped>
.goal-counters,
.goal-form-footer,
.goal-notification,
.goal-finding-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.goal-counters {
  gap: var(--sp-3);
  color: var(--c-muted);
}
.goal-counters strong {
  color: var(--c-text);
}
.goal-form {
  display: grid;
  gap: var(--sp-4);
  padding-top: var(--sp-4);
  border-top: 1px solid var(--c-border);
}
.goal-form-fields,
.goal-grid {
  display: grid;
  gap: var(--sp-4);
}
.goal-form-fields {
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
}
.goal-form-footer,
.goal-finding-heading {
  justify-content: space-between;
}
.goal-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.goal-card {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  overflow-wrap: anywhere;
}
.goal-card .panel-heading {
  margin-bottom: 0;
}
.goal-card h3 {
  font-weight: 650;
}
.goal-text {
  white-space: pre-wrap;
}
.goal-finding {
  display: grid;
  gap: var(--sp-2);
  padding: var(--sp-3);
  border-radius: var(--radius-md);
  background: var(--c-soft);
}
.goal-finding-error {
  color: var(--c-warning);
}
.goal-actions {
  margin-top: auto;
  padding-top: var(--sp-2);
}
@media (max-width: 1024px) {
  .goal-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 768px) {
  .goal-form-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
