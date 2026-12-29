<script setup lang="ts">
import { computed, onMounted, onUnmounted, shallowRef } from 'vue'
import { fetchDeviceNodes, type DeviceNode } from '../../../lib/deviceNodes'
import type {
  WorkflowCondition, WorkflowDecision, WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowRun,
  WorkflowTarget, WorkflowTriggerMode, WorkflowVerdict,
} from '../../../../../core/contracts/workflows.js'

const props = defineProps<{ graph: WorkflowGraph; selected: string; running: boolean; run?: WorkflowRun | undefined; en: boolean; dark: boolean }>()
const emit = defineEmits<{ change: [graph: WorkflowGraph]; remove: []; watch: [nodeId: string]; decide: [decision: WorkflowDecision] }>()
const t = (english: string, chinese: string) => props.en ? english : chinese
const graph = computed(() => props.running && props.run ? props.run.graph : props.graph)
const devices = shallowRef<DeviceNode[]>([])
const lookup = new AbortController()
onMounted(async () => {
  if (!globalThis.isSecureContext) return
  try {
    const snapshot = await fetchDeviceNodes(lookup.signal)
    devices.value = snapshot.nodes.filter(item => item.transport === 'workflow' && item.workflowReady)
  } catch { /* Explicit desktop IDs and offline workspaces can still be entered. */ }
})
onUnmounted(() => lookup.abort())
const node = computed(() => graph.value.nodes.find(item => item.id === props.selected))
const edge = computed(() => graph.value.edges.find(item => item.id === props.selected))
const step = computed(() => props.run?.steps.filter(item => item.nodeId === node.value?.id && item.resolution !== 'replaced').at(-1))
const wait = computed(() => {
  const candidates = props.run?.steps.filter(item => item.resolution !== 'replaced' &&
    (item.state === 'WAITING_APPROVAL' || item.state === 'UNKNOWN' || item.state === 'FAILED')) ?? []
  return candidates.find(item => item.id === step.value?.id) ?? candidates[0]
})
const canAcceptVerdict = computed(() => wait.value?.waitReason === 'inconclusive' &&
  graph.value.edges.some(edge => edge.from === wait.value?.nodeId && edge.when === 'PASS'))
const watched = computed(() => node.value?.kind === 'cli' ? node.value : graph.value.nodes.find(item => item.kind === 'cli'))
const target = computed<WorkflowTarget>(() => node.value?.target ?? {
  deviceId: '', workspaceId: '', permission: 'read-only', tool: 'codex',
})
const text = (event: Event) => (event.target as HTMLInputElement).value
const checked = (event: Event) => (event.target as HTMLInputElement).checked
const labelOf = (id: string) => graph.value.nodes.find(item => item.id === id)?.label ?? id
const names = computed(() => ({
  trigger: t('Trigger', '触发'), cli: t('Host CLI', '电脑 CLI'), agent: t('Agent', '智能体'),
  if: t('Check', '分支判断'), approval: t('Approval', '主人确认'), finish: t('Finish', '结束'),
}))
const states = computed<Record<string, string>>(() => ({
  READY: t('Ready', '就绪'), WAITING_APPROVAL: t('Awaiting approval', '等待确认'), RUNNING: t('Running', '运行中'),
  SUCCEEDED: t('Succeeded', '已完成'), FAILED: t('Failed', '失败'), UNKNOWN: t('Unconfirmed', '结果待核验'),
  STOPPED: t('Stopped', '已停止'), PAUSED: t('Paused', '已暂停'),
}))
const verdicts = computed<Record<WorkflowVerdict, string>>(() => ({
  PASS: t('Pass', '通过'), FAIL: t('Fail', '未通过'), INCONCLUSIVE: t('Inconclusive', '证据不足'),
}))
const reasons = computed<Record<string, string>>(() => ({
  approval: t('This step needs your approval.', '该步骤需要你的确认。'),
  loop_limit: t('This check has reached its round limit.', '本轮检查已达到轮次上限。'),
  inconclusive: t('There is insufficient evidence for this check.', '现有证据不足以完成判断。'),
  steps_limit: t('The run reached its step limit.', '运行已达到步数上限。'),
  budget_limit: t('The run reached its budget limit.', '运行已达到预算上限。'),
  deadline: t('The run reached its deadline.', '运行已达到时限。'),
}))
const sides = computed(() => ({ top: t('top', '上'), bottom: t('bottom', '下'), left: t('left', '左'), right: t('right', '右') }))
function endpoint(port?: WorkflowEdge['fromPort']) {
  return port ? sides.value[port.side] + ' · ' + Math.round(port.offset * 100) + '%' : t('Automatic anchor', '自动锚点')
}
function patchNode(patch: Partial<WorkflowNode>) {
  const id = node.value?.id
  if (!id || props.running) return
  emit('change', { ...props.graph, nodes: props.graph.nodes.map(item => item.id === id ? { ...item, ...patch } : item) })
}
function triggerMode(mode: WorkflowTriggerMode) {
  if (!node.value || props.running) return
  const { schedule, ...base } = node.value
  const next = mode === 'schedule' ? { ...base, triggerMode: mode, schedule: schedule ?? '0 9 * * *' } : { ...base, triggerMode: mode }
  emit('change', { ...props.graph, nodes: props.graph.nodes.map(item => item.id === next.id ? next : item) })
}
function triggerSchedule(event: Event) {
  const input = event.target as HTMLInputElement
  const value = input.value.trim()
  const valid = /^[\d*,/\-]+(?: [\d*,/\-]+){4}$/u.test(value)
  input.setCustomValidity(valid ? '' : t('Enter five schedule fields, for example 0 3 * * * for 3 AM.', '请输入五段定时规则，例如 0 3 * * * 表示凌晨三点。'))
  if (valid) patchNode({ schedule: value })
  else input.reportValidity()
}
function patchTarget(patch: Partial<WorkflowTarget>) {
  const next = { ...target.value, ...patch }
  if (next.tool === 'agy') {
    next.permission = 'read-only'
    delete next.continueSession
  }
  if (next.permission === 'read-only') delete next.allowNativeSubagents
  patchNode({ target: next })
}
function branch(value: string) {
  if (!edge.value || props.running) return
  emit('change', { ...props.graph, edges: props.graph.edges.map(item => {
    if (item.id !== edge.value?.id) return item
    const { when, ...base } = item
    return value ? { ...base, when: value as WorkflowVerdict } : base
  }) })
}
function condition(kind: WorkflowCondition['kind']) {
  patchNode({ condition: kind === 'exit-code' ? { kind, expected: 0 } : { kind } })
}
function number(event: Event, min: number, max: number) {
  const value = (event.target as HTMLInputElement).valueAsNumber
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined
}
function decide(action: WorkflowDecision['action']) {
  if (!props.run || !['RUNNING', 'PAUSED'].includes(props.run.status)) return
  emit('decide', action === 'stop' ? { action } : wait.value ? { action, stepId: wait.value.id } : { action })
}
</script>

<template>
  <aside class="workflow-panel" :class="{ dark }" data-testid="workflow-panel">
    <header class="panel-heading">
      <h2 data-testid="workflow-panel-title">{{ running ? t('Run details', '运行详情') : edge ? t('Connection', '连线') : node ? names[node.kind] : t('Workflow', '工作流') }}</h2>
      <span v-if="running && run" class="badge" :data-state="run.status">{{ states[run.status] }}</span>
    </header>

    <template v-if="running">
      <p v-if="!run" class="surface">{{ t('Select a run to see its details.', '选择一次运行查看详情。') }}</p>
      <template v-else>
        <div class="surface run-summary">
          <strong>{{ node?.label ?? graph.title }}</strong>
          <span v-if="node?.target">{{ node.target.deviceId === 'select-device' ? t('Choose a device', '请选择执行设备') : node.target.deviceId }} · {{ node.target.workspaceId === 'select-workspace' ? t('Choose a workspace', '请选择工作区') : node.target.workspaceId }}</span>
          <span v-if="step">{{ states[step.state] }}<template v-if="step.verdict"> · {{ verdicts[step.verdict] }}</template></span>
          <span>{{ t('Steps', '步数') }} {{ run.dispatchedSteps }} / {{ run.graph.limits.maxSteps }}  ·  {{ t('Budget', '预算') }} {{ run.budgetUsed }} / {{ run.graph.limits.maxBudget }}</span>
        </div>
        <div v-if="edge" class="surface endpoint"><strong>{{ labelOf(edge.from) }} → {{ labelOf(edge.to) }}</strong>
          <span>{{ edge.when ? verdicts[edge.when] : t('Always', '始终') }}</span>
        </div>
        <div v-if="step?.output?.summary || step?.output?.changedFiles?.length || step?.output?.errors?.length || step?.output?.artifacts?.length" class="surface run-summary">
          <p v-if="step.output.summary">{{ step.output.summary }}</p>
          <template v-if="step.output.changedFiles?.length">
            <strong>{{ t('Changed files', '改动文件') }}</strong>
            <code v-for="(file, index) in step.output.changedFiles" :key="index">{{ file }}</code>
          </template>
          <template v-if="step.output.errors?.length">
            <strong>{{ t('Errors', '错误') }}</strong>
            <code v-for="(error, index) in step.output.errors" :key="index">{{ error }}</code>
          </template>
          <template v-if="step.output.artifacts?.length">
            <strong>{{ t('Artifacts', '产物') }}</strong>
            <code v-for="(artifact, index) in step.output.artifacts" :key="index">{{ artifact }}</code>
          </template>
        </div>
        <button v-if="watched" class="action primary watch-button" type="button" data-testid="workflow-watch-open" @click="emit('watch', watched.id)">
          {{ t('Watch live CLI', '打开实时 CLI 观战') }}
        </button>
        <section v-if="(wait || run.pauseReason) && ['PAUSED', 'RUNNING'].includes(run.status)" class="decision">
          <strong>{{ t('Awaiting your decision', '等待你的裁决') }}</strong>
          <span v-if="wait">{{ labelOf(wait.nodeId) }} · {{ states[wait.state] }}</span>
          <span v-if="wait?.waitReason || run.pauseReason">{{ reasons[wait?.waitReason ?? run.pauseReason ?? ''] }}</span>
          <button v-if="wait?.waitReason === 'approval'" class="action positive" type="button" data-testid="workflow-decision-approve" @click="decide('approve')">{{ t('Approve and continue', '批准并继续') }}</button>
          <button v-if="canAcceptVerdict" class="action positive" type="button" data-testid="workflow-decision-approve" @click="decide('approve')">{{ t('Confirm the check passed', '确认检查通过') }}</button>
          <button v-if="wait?.waitReason === 'loop_limit'" class="action primary" type="button" data-testid="workflow-decision-add_round" @click="decide('add_round')">{{ t('Allow one more round', '允许再跑一轮') }}</button>
          <button v-if="wait?.state === 'FAILED'" class="action" type="button" data-testid="workflow-decision-retry" @click="decide('retry')">{{ t('Retry failed step', '重试失败步骤') }}</button>
          <button v-if="wait?.state === 'UNKNOWN'" class="action" type="button" data-testid="workflow-decision-mark_not_executed" @click="decide('mark_not_executed')">{{ t('Confirm the step did not run', '确认该步骤未执行') }}</button>
          <button class="action danger" type="button" data-testid="workflow-decision-stop" @click="decide('stop')">{{ t('Stop run', '停止运行') }}</button>
        </section>
      </template>
    </template>

    <template v-else-if="edge">
      <div class="surface endpoint">
        <strong>{{ labelOf(edge.from) }}</strong><span>{{ endpoint(edge.fromPort) }}</span>
        <span aria-hidden="true">↓</span>
        <strong>{{ labelOf(edge.to) }}</strong><span>{{ endpoint(edge.toPort) }}</span>
      </div>
      <label v-if="graph.nodes.some(item => item.id === edge?.from && item.kind === 'if')" class="field">
        {{ t('Follow this connection on', '此连线的分支结果') }}
        <select data-testid="workflow-edge-branch" :value="edge.when ?? ''" @change="branch(text($event))">
          <option value="">{{ t('Always', '始终') }}</option>
          <option v-for="(label, value) in verdicts" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <button class="action danger remove" type="button" data-testid="workflow-selection-remove" @click="emit('remove')">{{ t('Delete connection', '删除连线') }}</button>
    </template>

    <template v-else-if="node">
      <label class="field">{{ t('Name', '名称') }}
        <input data-testid="workflow-node-label" :value="node.label" maxlength="256" @change="patchNode({ label: text($event).trim() || node.label })">
      </label>
      <template v-if="node.kind === 'trigger'">
        <label class="field">{{ t('Trigger mode', '触发方式') }}
          <select data-testid="workflow-trigger-mode" :value="node.triggerMode ?? 'manual'" @change="triggerMode(text($event) as WorkflowTriggerMode)">
            <option value="manual">{{ t('Manual', '手动') }}</option>
            <option value="schedule">{{ t('Scheduled', '定时') }}</option>
            <option value="idle-quota">{{ t('When quota is available', '有空闲额度时') }}</option>
            <option value="github">GitHub</option>
          </select>
        </label>
        <label v-if="node.triggerMode === 'schedule'" class="field">{{ t('Schedule', '定时规则') }}
          <input :value="node.schedule ?? ''" data-testid="workflow-trigger-schedule" @change="triggerSchedule($event)">
        </label>
      </template>
      <template v-if="node.kind === 'cli'">
        <label class="field">{{ t('Device', '执行设备') }}
          <input data-testid="workflow-cli-device" list="workflow-devices" :value="target.deviceId === 'select-device' ? '' : target.deviceId"
            :placeholder="t('Choose or enter a device ID', '选择或输入设备标识')" @change="patchTarget({ deviceId: text($event).trim() })">
          <datalist id="workflow-devices"><option v-for="device in devices" :key="device.deviceId" :value="device.deviceId">{{ device.name }}</option></datalist>
        </label>
        <label class="field">{{ t('Workspace', '工作区') }}
          <input data-testid="workflow-cli-workspace" :value="target.workspaceId === 'select-workspace' ? '' : target.workspaceId"
            :placeholder="t('Enter a workspace ID', '输入已授权的工作区标识')" @change="patchTarget({ workspaceId: text($event).trim() })">
        </label>
        <label class="field">{{ t('CLI', '执行工具') }}
          <select data-testid="workflow-cli-tool" :value="target.tool" @change="patchTarget({ tool: text($event) as WorkflowTarget['tool'] })">
            <option value="codex">Codex</option><option value="agy">Antigravity</option><option value="deepseekHarness">DeepSeek Harness</option>
          </select>
        </label>
        <label class="field">{{ t('Code permissions', '代码权限') }}
          <select data-testid="workflow-cli-permission" :disabled="target.tool === 'agy'" :value="target.permission" @change="patchTarget({ permission: text($event) as WorkflowTarget['permission'] })">
            <option value="read-only">{{ t('Read-only review', '只读评审') }}</option>
            <option value="worktree">{{ t('Write in an isolated worktree', '在独立工作树写入') }}</option>
            <option value="approve-write">{{ t('Approve the plan before writing', '确认计划后写入') }}</option>
          </select>
        </label>
      </template>
      <label v-if="['cli', 'agent', 'approval'].includes(node.kind)" class="field">
        {{ t('Goal', '任务目标') }}<textarea :value="node.goal ?? ''" rows="4" maxlength="4096" data-testid="workflow-node-goal" @change="patchNode(text($event).trim() ? { goal: text($event) } : {})" />
      </label>
      <label v-if="node.kind === 'agent'" class="field">{{ t('Agent', '智能体') }}
        <input :value="node.agentId ?? ''" data-testid="workflow-agent-id" @change="patchNode({ agentId: text($event).trim() })">
      </label>
      <div v-if="node.kind === 'cli'" class="toggles">
        <label><input data-testid="workflow-cli-subagents" type="checkbox" :disabled="target.permission === 'read-only'" :checked="target.allowNativeSubagents === true" @change="patchTarget({ allowNativeSubagents: checked($event) })">{{ t('Allow the CLI to delegate to native subagents', '允许工具派发原厂助手') }}</label>
        <label><input data-testid="workflow-cli-continue" type="checkbox" :disabled="target.tool === 'agy'" :checked="target.continueSession === true" @change="patchTarget({ continueSession: checked($event) })">{{ t('Continue the same CLI session', '续接同一工具会话') }}</label>
        <label><input data-testid="workflow-cli-experience" type="checkbox" :checked="target.includeExperience === true" @change="patchTarget({ includeExperience: checked($event) })">{{ t('Attach relevant experience', '附带相关经验') }}</label>
      </div>
      <template v-if="node.kind === 'if'">
        <label class="field">{{ t('Check the result using', '判断依据') }}
          <select :value="node.condition?.kind ?? 'verdict'" data-testid="workflow-if-kind" @change="condition(text($event) as WorkflowCondition['kind'])">
            <option value="verdict">{{ t('Review verdict', '评审结论') }}</option>
            <option value="exit-code">{{ t('Exit code', '退出码') }}</option>
            <option value="ci-green">{{ t('CI result', 'CI 结果') }}</option>
          </select>
        </label>
        <label v-if="!node.condition || node.condition.kind === 'verdict'" class="field">{{ t('Review criteria', '评审条件') }}
          <textarea :value="node.condition?.goal ?? ''" rows="3" maxlength="1024" data-testid="workflow-if-goal" @change="patchNode({ condition: { kind: 'verdict', goal: text($event) } })" />
        </label>
        <label v-if="node.condition?.kind === 'exit-code'" class="field">{{ t('Expected exit code', '预期退出码') }}
          <input type="number" min="0" max="65535" :value="node.condition.expected" @change="number($event, 0, 65535) !== undefined && patchNode({ condition: { kind: 'exit-code', expected: number($event, 0, 65535)! } })">
        </label>
        <label class="field">{{ t('Maximum repeat rounds', '最多重复轮数') }}
          <input type="number" data-testid="workflow-if-rounds" min="1" max="32" :value="node.loopLimit ?? 1" @change="number($event, 1, 32) !== undefined && patchNode({ loopLimit: number($event, 1, 32)! })">
        </label>
      </template>
      <button v-if="node.kind !== 'trigger'" class="action danger remove" type="button" data-testid="workflow-selection-remove" @click="emit('remove')">{{ t('Delete node', '删除节点') }}</button>
    </template>

    <template v-else>
      <div class="surface run-summary"><strong>{{ graph.title }}</strong>
        <span>{{ graph.nodes.length }} {{ t('nodes', '个节点') }} · {{ graph.edges.length }} {{ t('connections', '条连线') }}</span>
      </div>
    </template>
  </aside>
</template>

<style scoped>
.workflow-panel { --panel: #fff; --surface: #f7f8fb; --ink: #192237; --muted: #64718a; --line: #e0e5ef; --accent: #4f46e5; --danger: #b42338; --positive: #047354; color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 17px; display: flex; flex-direction: column; gap: 13px; min-width: 0; height: fit-content; }
.workflow-panel.dark { --panel: #151826; --surface: #1c2133; --ink: #ecedfb; --muted: #a9b3cc; --line: #343b52; --accent: #a39aff; --danger: #ff9bad; --positive: #7ae6b8; }
.panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
h2 { font-size: 15px; font-weight: 750; margin: 0; line-height: 1.4; }
.badge { font-size: 11px; border: 1px solid var(--line); background: var(--surface); padding: 3px 7px; border-radius: 999px; color: var(--muted); }
.badge[data-state="RUNNING"] { color: var(--accent); }
.badge[data-state="SUCCEEDED"] { color: var(--positive); }
.surface, .decision { margin: 0; display: grid; gap: 5px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); padding: 10px 11px; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.surface p { margin: 0; white-space: pre-wrap; }
strong { color: var(--ink); font-size: 12px; }
.field { display: grid; min-width: 0; gap: 6px; color: var(--muted); font-size: 12px; font-weight: 650; }
.field :is(input, select, textarea) { background: var(--surface); color: var(--ink); border: 1px solid var(--line); border-radius: 8px; width: 100%; padding: 8px; box-sizing: border-box; font: inherit; font-weight: 450; }
.field textarea { resize: vertical; }
.toggles { display: grid; gap: 8px; color: var(--muted); font-size: 12px; }
.toggles label { display: flex; align-items: flex-start; gap: 7px; }
input[type="checkbox"] { accent-color: var(--accent); }
.action { border: 1px solid var(--line); background: var(--panel); color: var(--ink); font: inherit; font-size: 12px; font-weight: 650; border-radius: 8px; padding: 7px 9px; cursor: pointer; }
.action:hover, .action:focus-visible, .field :is(input, select, textarea):focus-visible { border-color: var(--accent); outline: 1px solid var(--accent); }
.primary { color: var(--accent); }
.positive { color: var(--positive); }
.danger { color: var(--danger); }
.remove { align-self: flex-end; }
.decision { gap: 8px; border-color: color-mix(in srgb, var(--accent) 45%, var(--line)); }
</style>
