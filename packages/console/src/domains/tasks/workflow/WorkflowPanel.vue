<script setup lang="ts">
import { computed, onMounted, onUnmounted, shallowRef } from 'vue'
import { enUS, zhCN } from '../../../shared-ui/messages/tasks'
import { fetchDeviceNodes, type DeviceNode } from '../../../lib/deviceNodes'
import type {
  CoordinatorFence, WorkflowCondition, WorkflowDecision, WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowRun,
  WorkflowTarget, WorkflowTriggerMode, WorkflowVerdict, WorkflowTool,
} from '../../../../../core/contracts/workflows.js'

const props = defineProps<{ graph: WorkflowGraph; selected: string; running: boolean; run?: WorkflowRun | undefined; en: boolean; dark: boolean }>()
const emit = defineEmits<{ change: [graph: WorkflowGraph]; remove: []; watch: [nodeId: string]; decide: [decision: WorkflowDecision] }>()
const t = (english: string, chinese: string) => props.en ? english : chinese
const messages = computed(() => props.en ? enUS : zhCN)
const graph = computed(() => {
  if (!props.running || !props.run) return props.graph
  const source = props.run.graph
  const bindings = props.run.plan?.bindings
  return bindings && source.lanes
    ? { ...source, lanes:source.lanes.map(lane=>({...lane,binding:bindings[lane.id]??lane.binding})) }
    : source
})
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
const step = computed(() => props.run?.steps.filter(item => item.nodeId === node.value?.id && !item.childId && item.resolution !== 'replaced').at(-1))
const canContinue = computed(() => !!props.run && !props.run.pauseReason && ['PAUSED', 'RUNNING'].includes(props.run.status))
const wait = computed(() => {
  const candidates = props.run?.steps.filter(item => !item.resolution && (item.state === 'UNKNOWN' || (canContinue.value && (item.state === 'WAITING_APPROVAL' && !item.mergeApproved || item.state === 'FAILED')))) ?? []
  return candidates.find(item => item.id === step.value?.id) ?? candidates[0]
})
const canAcceptVerdict = computed(() => canContinue.value && wait.value?.waitReason === 'inconclusive' &&
  graph.value.edges.some(edge => edge.from === wait.value?.nodeId && (edge.when === 'PASS' || edge.to === edge.from)))
const lane = computed(() => graph.value.lanes?.find(item => item.id === node.value?.laneId))
const executable = (item: WorkflowNode) => item.kind === 'cli' || item.kind === 'action' &&
  graph.value.lanes?.some(lane => lane.id === item.laneId && lane.binding.kind === 'cli')
const watched = computed(() => node.value && executable(node.value) ? node.value : graph.value.nodes.find(executable))
const coordinatorLanes = computed(() => graph.value.lanes?.filter(item => item.id !== node.value?.laneId && ['cli','role','model'].includes(item.binding.kind)) ?? [])
const coordinatorTools: WorkflowTool[]=['codex','agy','deepseekHarness']
function fence(patch: Partial<CoordinatorFence>) {
  if(node.value?.coordinator)patchNode({coordinator:{...node.value.coordinator,...patch}})
}
function allowLane(id:string,include:boolean){
  const current=node.value?.coordinator
  if(!current)return
  const ids=include?[...new Set([...current.laneIds,id])]:current.laneIds.filter(item=>item!==id)
  const bindings=coordinatorLanes.value.filter(lane=>ids.includes(lane.id)).map(lane=>lane.binding)
  const deviceIds=bindings.flatMap(binding=>binding.kind==='cli'?[binding.target.deviceId]:binding.kind==='role'&&binding.deviceId?[binding.deviceId]:[])
  const tools=bindings.flatMap(binding=>binding.kind==='cli'?[binding.target.tool]:[])
  fence({laneIds:ids,deviceIds:[...new Set(deviceIds)],tools:[...new Set(tools)]})
}
function allowTool(tool:WorkflowTool,include:boolean){
  const tools=node.value?.coordinator?.tools??[]
  fence({tools:include?[...new Set([...tools,tool])]:tools.filter(item=>item!==tool)})
}
function setNodeMode(event: Event) {
  const selected=node.value
  if(!selected||props.running)return
  const mode=text(event)
  const { mode: _previous,...rest }=selected
  const next=mode==='auto'||mode==='fast'||mode==='review'?{...rest,mode:mode as 'auto'|'fast'|'review'}:rest
  emit('change',{...props.graph,nodes:props.graph.nodes.map(item=>item.id===selected.id?next:item)})
}
const target = computed<WorkflowTarget>(() => node.value?.target ?? {
  deviceId: '', workspaceId: '', permission: 'read-only', tool: 'codex',
})
const executionTarget = computed(() => node.value?.target ?? (lane.value?.binding.kind === 'cli' ? lane.value.binding.target : undefined))
const text = (event: Event) => (event.target as HTMLInputElement).value
const checked = (event: Event) => (event.target as HTMLInputElement).checked
const labelOf = (id: string) => graph.value.nodes.find(item => item.id === id)?.label ?? id
const names = computed(() => ({
  trigger: t('Trigger', '触发'), cli: t('Host CLI', '电脑 CLI'), agent: t('Agent', '智能体'),
  action: t('Action', '操作'), coordinator:t('Coordinator', '协调任务'), notify:t('Notification', '通知'),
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
  question:t('A subtask needs an answer.', '子任务需要你的回复。'), merge:t('Review the child changes before merging.', '合并前请审阅子任务的改动。'),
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
  if (!props.run || props.run.status === 'SUCCEEDED') return
  if (!canContinue.value && action !== 'mark_not_executed' && action !== 'settle_late_success' && action !== 'settle_executed_failure' && action !== 'stop') return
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
          <span v-if="executionTarget">{{ executionTarget.deviceId === 'select-device' ? t('Choose a device', '请选择执行设备') : executionTarget.deviceId }} · {{ executionTarget.workspaceId === 'select-workspace' ? t('Choose a workspace', '请选择工作区') : executionTarget.workspaceId }}</span>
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
        <section v-if="(wait || run.pauseReason) && (run.status !== 'STOPPED' || wait?.state === 'UNKNOWN') && run.status !== 'SUCCEEDED'" class="decision">
          <strong>{{ t('Awaiting your decision', '等待你的裁决') }}</strong>
          <span v-if="wait">{{ labelOf(wait.nodeId) }} · {{ states[wait.state] }}</span>
          <span v-if="wait?.waitReason || run.pauseReason">{{ reasons[wait?.waitReason ?? run.pauseReason ?? ''] }}</span>
          <span v-if="wait?.mergeState === 'expired'">{{ messages['tasks.mergeExpired'] }}</span>
          <button v-if="canContinue && (wait?.waitReason === 'approval' || wait?.waitReason === 'merge')" class="action positive" type="button" data-testid="workflow-decision-approve" @click="decide('approve')">{{ t('Approve and continue', '批准并继续') }}</button>
          <button v-if="canAcceptVerdict" class="action positive" type="button" data-testid="workflow-decision-approve" @click="decide('approve')">{{ t('Confirm the check passed', '确认检查通过') }}</button>
          <button v-if="canContinue && wait?.waitReason === 'loop_limit'" class="action primary" type="button" data-testid="workflow-decision-add_round" @click="decide('add_round')">{{ t('Allow one more round', '允许再跑一轮') }}</button>
          <button v-if="wait?.state === 'FAILED'" class="action" type="button" data-testid="workflow-decision-retry" @click="decide('retry')">{{ t('Retry failed step', '重试失败步骤') }}</button>
          <template v-if="wait?.state === 'UNKNOWN' && wait.lateSuccess">
            <span>{{ canContinue ? t('The device reported success after reconnecting. Stop the run to settle this step.', '设备重连后返回了成功回执。请先停止运行，再结算此步骤。') : t('The device reported success. Settlement counts this step against the budget and releases its locks. The run stays paused or stopped.', '设备已返回成功回执。结算将计入本次预算并释放写锁，运行保持暂停或停止。') }}</span>
            <button v-if="!canContinue" class="action" type="button" data-testid="workflow-decision-settle_late_success" @click="decide('settle_late_success')">{{ t('Confirm execution and settle', '确认已执行并结算') }}</button>
          </template>
          <template v-else-if="wait?.state === 'UNKNOWN'">
            <span v-if="wait.lateFailure">{{ messages['tasks.lateFailure'] }}</span>
            <button v-else class="action" type="button" data-testid="workflow-decision-mark_not_executed" @click="decide('mark_not_executed')">{{ t('Confirm the step did not run', '确认该步骤未执行') }}</button>
            <span>{{ messages['tasks.settleFailureHint'] }}</span>
            <button class="action" type="button" data-testid="workflow-decision-settle_executed_failure" @click="decide('settle_executed_failure')">{{ messages['tasks.settleFailure'] }}</button>
          </template>
          <button v-if="run.status !== 'STOPPED'" class="action danger" type="button" data-testid="workflow-decision-stop" @click="decide('stop')">{{ t('Stop run', '停止运行') }}</button>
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
      <template v-if="lane">
        <p>{{ t('Lane', '泳道') }} · {{ lane.label }}</p>
        <label class="field" v-if="node.kind==='action'||node.kind==='coordinator'">{{ t('Step permissions','本步执行权限') }}
          <select data-testid="workflow-step-mode" :value="node.mode??''" @change="setNodeMode">
            <option value="">{{ t('Inherit lane mode','继承泳道设置') }}</option>
            <option value="review">{{ t('Request review','请求审阅') }}</option>
            <option value="auto">{{ t('Automatic','自动判断') }}</option>
            <option value="fast">{{ t('Turbo within allowed limits','极速模式（受上级限制）') }}</option>
          </select>
        </label>
        <p class="domain-muted">{{ t('This step inherits its execution binding from the lane.', '此步骤继承泳道的执行配置。') }}</p>
        <label v-if="node.kind==='action' && lane.binding.kind==='cli'">
          <input type="checkbox" :checked="node.fresh" @change="patchNode({fresh:checked($event)})" /> {{ graph.projectId ? t('Start a fresh session and worktree', '新开会话并使用独立工作树') : t('Start a fresh session for this step', '此步骤开始新会话') }}
        </label>
      </template>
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
      <label v-if="['cli', 'agent', 'approval', 'action', 'notify', 'coordinator'].includes(node.kind)" class="field">
        {{ t('Goal', '任务目标') }}<textarea :value="node.goal ?? ''" rows="4" maxlength="4096" data-testid="workflow-node-goal" @change="patchNode(text($event).trim() ? { goal: text($event) } : (node.goal ? { goal:node.goal } : {}))" />
      </label>
      <fieldset v-if="node.coordinator" class="fence" data-testid="coordinator-fence">
        <legend>{{ t('Child task limits', '子任务范围') }}</legend>
        <strong>{{ t('Eligible lanes', '可派发泳道') }}</strong>
        <label v-for="item in coordinatorLanes" :key="item.id"><input type="checkbox" :checked="node.coordinator.laneIds.includes(item.id)" @change="allowLane(item.id,checked($event))" /> {{ item.label }}</label>
        <strong>{{ t('Eligible tools', '可用工具') }}</strong>
        <label v-for="tool in coordinatorTools" :key="tool"><input type="checkbox" :checked="node.coordinator.tools.includes(tool)" @change="allowTool(tool,checked($event))" /> {{ tool === 'deepseekHarness' ? 'DeepSeek' : tool === 'agy' ? 'Antigravity' : 'Codex' }}</label>
        <label class="field">{{ t('Maximum children', '最多子任务') }}<input type="number" min="1" max="16" :value="node.coordinator.maxChildren" @change="number($event,1,16)!==undefined && fence({maxChildren:number($event,1,16)!})" /></label>
        <label class="field">{{ t('Parallel jobs', '并行任务数') }}<input type="number" min="1" max="8" :value="node.coordinator.maxParallel" @change="number($event,1,8)!==undefined && fence({maxParallel:number($event,1,8)!})" /></label>
        <label class="field">{{ t('Task budget', '任务预算') }}<input type="number" min="1" max="1000" :value="node.coordinator.maxBudget" @change="number($event,1,1000)!==undefined && fence({maxBudget:number($event,1,1000)!})" /></label>
        <label class="field">{{ t('Maximum questions', '最多提问数') }}<input type="number" min="0" max="4" :value="node.coordinator.maxQuestions ?? 2" @change="number($event,0,4)!==undefined && fence({maxQuestions:number($event,0,4)!})" /></label>
      </fieldset>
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
 .fence { border:1px solid var(--wf-line); border-radius:8px; padding:8px; display:grid; gap:6px; }
</style>
