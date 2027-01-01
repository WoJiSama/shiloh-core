<script setup lang="ts">
import { onMounted, shallowRef, ref } from 'vue'
import { NAlert, NButton, NCard, NEmpty, NTag } from 'naive-ui'
import { api } from '../lib/api'
import { useUiPreferences } from '../shared-ui'

const { t } = useUiPreferences()

interface EvaluationAttempt {
  attempt: number
  passed: boolean
  durationMs: number
  error?: string
}

interface EvaluationScenario {
  id: string
  passed: boolean
  durationMs: number
  error?: string
  attempts: readonly EvaluationAttempt[]
}

interface V2AgentEvalReport {
  scenarios: readonly EvaluationScenario[]
  must_pass: readonly EvaluationScenario[]
  vetoed: boolean
  k: number
  'pass@k': number
  'pass^k': number
  passed: number
  total: number
  score: number
  durationMs: number
  provenance: {
    mode: 'offline'
    supplier: 'scripted-fixtures'
    liveSupplier: null
    codeCommit: string | null
    sourceSha256: string
    modelVersion: string
    policyVersion: string
    promptVersion: string
    packVersion: string
    toolsVersion: string
  }
}

interface EvaluationGate {
  id: string
  repositoryId: string
  targetRef: string
  expectedCommitSha: string
  requiredChecks: string[]
  trustedWorkflowIdentity: string
  gatePolicyVersion: string
  status: 'passed' | 'waiting' | 'failed' | 'unavailable'
  reason: string
  checkedAt: number | null
}

interface EvaluationSnapshot {
  report: V2AgentEvalReport | null
  generatedAt: number | null
  gates: readonly EvaluationGate[]
}

const gateStates = {
  passed: { label: '已通过', type: 'success' },
  waiting: { label: '等待检查', type: 'warning' },
  failed: { label: '未通过', type: 'error' },
  unavailable: { label: '无法核验', type: 'default' }
} as const

const provenanceFields = {
  codeCommit: '代码提交',
  sourceSha256: '源码 SHA-256',
  modelVersion: '模型版本',
  policyVersion: '策略版本',
  promptVersion: '提示词版本',
  packVersion: '扩展包版本',
  toolsVersion: '工具版本'
} as const

const snapshot = shallowRef<EvaluationSnapshot>()
const loading = ref(false)
const checkingId = ref<string>()
const error = ref('')
const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 })

function formatTime(at: number | null) {
  return at === null ? '暂无记录' : new Date(at).toLocaleString('zh-CN')
}

function excerpt(value: string) {
  return value.length > 300 ? value.slice(0, 300) + '…' : value
}

async function load() {
  if (loading.value || checkingId.value !== undefined) return
  loading.value = true
  error.value = ''
  try {
    snapshot.value = await api<EvaluationSnapshot>('/api/evaluations')
  } catch {
    error.value = '无法加载评测数据，请刷新重试。'
  } finally {
    loading.value = false
  }
}

async function checkGate({ id, expectedCommitSha }: EvaluationGate) {
  if (loading.value || checkingId.value !== undefined) return
  checkingId.value = id
  error.value = ''
  try {
    snapshot.value = await api<EvaluationSnapshot>('/api/evaluations/check', {
      method: 'POST',
      body: JSON.stringify({ id, expectedCommitSha })
    })
  } catch {
    error.value = '本次门禁核验失败。请刷新以确认当前状态。'
  } finally {
    checkingId.value = undefined
  }
}

onMounted(load)
</script>

<template>
  <section class="evaluation" aria-label="评测报告">
    <div class="section-heading">
      <h2>离线评测报告</h2>
      <NButton size="small" :loading="loading" :disabled="checkingId !== undefined" @click="load">
        刷新数据
      </NButton>
    </div>
    <NAlert v-if="error" type="error" role="alert">{{ error }}</NAlert>
    <p v-if="loading && !snapshot" role="status">正在加载评测数据…</p>
    <template v-if="snapshot">
      <template v-if="snapshot.report">
        <NCard size="small">
          <div class="section-heading">
            <p>生成时间 {{ formatTime(snapshot.generatedAt) }}</p>
            <NTag :type="snapshot.report.vetoed ? 'error' : 'success'">
              {{ snapshot.report.vetoed ? 'must_pass 已否决' : 'must_pass 已通过' }}
            </NTag>
          </div>
          <dl class="metrics">
            <div><dt>通过场景</dt><dd>{{ snapshot.report.passed }} / {{ snapshot.report.total }}</dd></div>
            <div><dt>得分</dt><dd>{{ percentage.format(snapshot.report.score) }}</dd></div>
            <div><dt>总耗时</dt><dd>{{ snapshot.report.durationMs }} ms</dd></div>
            <div><dt>每场景尝试次数 k</dt><dd>{{ snapshot.report.k }}</dd></div>
            <div><dt>pass@k · 至少一次通过</dt><dd>{{ percentage.format(snapshot.report['pass@k']) }}</dd></div>
            <div><dt>pass^k · 每次均通过</dt><dd>{{ percentage.format(snapshot.report['pass^k']) }}</dd></div>
          </dl>
        </NCard>

        <NCard size="small" title="数据来源与版本绑定">
          <dl class="metadata">
            <div><dt>评测模式</dt><dd>{{ snapshot.report.provenance.mode }}（离线）</dd></div>
            <div><dt>离线供应商</dt><dd>{{ snapshot.report.provenance.supplier }}（脚本样例）</dd></div>
            <div><dt>在线供应商</dt><dd>{{ snapshot.report.provenance.liveSupplier ?? '未使用' }}</dd></div>
            <div v-for="(label, key) in provenanceFields" :key="key">
              <dt>{{ label }}</dt>
              <dd><code>{{ snapshot.report.provenance[key] ?? '未知' }}</code></dd>
            </div>
          </dl>
        </NCard>

        <NCard
          v-for="group in [
            { label: '必须通过的场景（must_pass）', results: snapshot.report.must_pass },
            { label: '计分场景', results: snapshot.report.scenarios }
          ]"
          :key="group.label"
          size="small"
          :title="group.label"
        >
          <NEmpty v-if="!group.results.length" description="暂无场景结果" />
          <details v-for="scenario in group.results" :key="scenario.id">
            <summary>
              <code>{{ scenario.id }}</code>
              <NTag size="small" :type="scenario.passed ? 'success' : 'error'">
                {{ scenario.passed ? '通过' : '失败' }}
              </NTag>
              <span>{{ scenario.durationMs }} ms</span>
            </summary>
            <p v-if="scenario.error">{{ excerpt(scenario.error) }}</p>
            <ul class="attempts">
              <li v-for="attempt in scenario.attempts" :key="attempt.attempt">
                第 {{ attempt.attempt }} 次 · {{ attempt.passed ? '通过' : '失败' }} · {{ attempt.durationMs }} ms
                <p v-if="attempt.error">{{ excerpt(attempt.error) }}</p>
              </li>
            </ul>
          </details>
        </NCard>
      </template>
      <div v-else>
        <NEmpty :description="t('tasks.evaluationMissing')" />
        <p>{{ t('tasks.evaluationSetup', { command: 'npm run eval:v2 -- --output <report.json>', variable: 'SHILOH_EVAL_REPORT' }) }}</p>
      </div>

      <section class="evaluation" aria-label="提交门禁">
        <h2>提交门禁 · 只读核验</h2>
        <NEmpty v-if="!snapshot.gates.length" description="暂无门禁核验目标" />
        <NCard v-for="gate in snapshot.gates" :key="gate.id" size="small">
          <div class="section-heading">
            <h3>{{ gate.repositoryId }} · {{ gate.targetRef }}</h3>
            <NTag size="small" :type="gateStates[gate.status].type">{{ gateStates[gate.status].label }}</NTag>
          </div>
          <dl class="metadata">
            <div><dt>门禁标识</dt><dd>{{ gate.id }}</dd></div>
            <div><dt>预期提交 SHA</dt><dd><code>{{ gate.expectedCommitSha }}</code></dd></div>
            <div><dt>受信工作流标识</dt><dd>{{ gate.trustedWorkflowIdentity }}</dd></div>
            <div><dt>门禁策略版本</dt><dd>{{ gate.gatePolicyVersion }}</dd></div>
            <div><dt>上次核验</dt><dd>{{ formatTime(gate.checkedAt) }}</dd></div>
            <div><dt>核验说明</dt><dd>{{ excerpt(gate.reason) || '暂无说明' }}</dd></div>
            <div>
              <dt>必需检查</dt>
              <dd>
                <ul v-if="gate.requiredChecks.length" class="attempts">
                  <li v-for="check in gate.requiredChecks" :key="check">{{ check }}</li>
                </ul>
                <span v-else>暂无检查项</span>
              </dd>
            </div>
          </dl>
          <NButton
            size="small"
            :loading="checkingId === gate.id"
            :disabled="loading || checkingId !== undefined"
            @click="checkGate(gate)"
          >
            核验此提交
          </NButton>
        </NCard>
      </section>
    </template>
  </section>
</template>

<style scoped>
.evaluation { display: grid; gap: 14px; min-width: 0; overflow-wrap: anywhere; }
.section-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
h2, h3, p, dd { margin: 0; }
h2 { font-size: 18px; }
h3 { font-size: 15px; }
dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 172px), 1fr)); gap: 12px 18px; }
dt { opacity: 0.8; font-size: 12px; }
.metrics dd { font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
details + details { margin-top: 8px; }
summary { cursor: pointer; }
summary > * { margin-inline-end: 8px; }
.attempts { padding-inline-start: 20px; margin-block: 4px; }
</style>
