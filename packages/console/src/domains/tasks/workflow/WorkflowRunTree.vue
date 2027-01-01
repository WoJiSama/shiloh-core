<script setup lang="ts">
import { computed, onScopeDispose, reactive, watch } from 'vue'
import { GitBranch } from 'lucide-vue-next'
import type { WorkflowDecision, WorkflowRun, WorkflowStepState } from '../../../../../core/contracts/workflows.js'
import { useUiPreferences } from '../../../shared-ui'
import { useDomainResource, publicError } from '../../resource'

interface ChildTask {
  id: string
  parentStepId: string
  laneId: string
  goal: string
  status: string
  questions?: string[]
  waitReason?: string
  runId: string
  stepId?: string
  summary?: string
  branch?: string
}
const props = defineProps<{ run: WorkflowRun; busy?: boolean }>()
const emit = defineEmits<{ decide: [decision:WorkflowDecision] }>()
const answers = reactive<Record<string,string>>({})
const { locale } = useUiPreferences()
const say = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const { data, error, refresh } = useDomainResource<{ children: ChildTask[] }>(() =>
  '/api/workflows/children?runId=' + encodeURIComponent(props.run.id), 'workflow-children')
const waiting = computed(() => new Map(props.run.steps.map(step=>[step.id, step.waitReason])))
const refreshSteps = computed(() => JSON.stringify(props.run.steps.map(step=>[step.id,step.state,step.waitReason,step.decisionRevision])))
watch(refreshSteps,()=>refresh())
function waitingFor(child:ChildTask,reason:string){
  return !props.run.pauseReason && props.run.status !== 'STOPPED' && child.status === 'WAITING_APPROVAL' && (child.waitReason ?? waiting.value.get(child.stepId ?? '')) === reason
}
function answer(child:ChildTask){
  const text=answers[child.id]?.trim()
  if(child.stepId&&text)emit('decide',{action:'answer',stepId:child.stepId,answer:text})
}
const interval = setInterval(() => { if (props.run.status === 'RUNNING') refresh() }, 2500)
onScopeDispose(() => clearInterval(interval))
const steps = computed(() => {
  const nodes = new Map(props.run.graph.nodes.map(node => [node.id, node]))
  const children = data.value?.children ?? []
  return props.run.steps.filter(step=>!step.childId && !step.resolution).map(step => ({ step, node: nodes.get(step.nodeId), children:children.filter(child => child.parentStepId === step.id) }))
})
function state(value: string) {
  const labels: Record<WorkflowStepState, string> = {
    READY:say('排队中','Queued'), WAITING_APPROVAL:say('待审批','Awaiting approval'), RUNNING:say('运行中','Running'),
    SUCCEEDED:say('已完成','Succeeded'), FAILED:say('失败','Failed'), UNKNOWN:say('待核实','Unconfirmed'), STOPPED:say('已停止','Stopped'),
  }
  return labels[value.toUpperCase() as WorkflowStepState] ?? say('状态待更新', 'Status pending')
}
</script>

<template>
  <section class="workflow-run-tree sh-card domain-section" data-testid="workflow-run-tree">
    <header class="domain-header">
      <h2 class="domain-row"><GitBranch :size="17" />{{ say('执行步骤与子任务', 'Run steps and subtasks') }}</h2>
      <span v-if="run.plan" class="domain-badge">{{ say('工作流版本','Workflow revision') }} {{ run.plan.revision }}</span>
    </header>
    <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
    <ul class="step-tree">
      <li v-for="{ step, node, children } in steps" :key="step.id" class="run-step" :data-step-id="step.id">
        <details :open="node?.kind === 'coordinator' || children.length > 0">
          <summary><strong>{{ node?.label }}</strong><span class="domain-badge">{{ state(step.state) }}</span></summary>
          <div v-if="step.output?.summary" class="domain-wrap step-summary">{{ step.output.summary }}</div>
          <ul v-if="children.length" class="step-tree nested-tree">
            <li v-for="child in children" :key="child.id" class="run-step" :data-child-id="child.id">
              <details open>
                <summary><strong>{{ child.goal }}</strong><span class="domain-badge">{{ state(child.status) }}</span></summary>
                <p v-if="child.branch" class="domain-muted domain-wrap">{{ child.branch }}</p>
                <p v-if="child.summary" class="domain-wrap">{{ child.summary }}</p>
                <ul v-if="child.questions?.length"><li v-for="question in child.questions" :key="question" class="domain-wrap">{{ question }}</li></ul>
                <form v-if="waitingFor(child,'question')" class="domain-stack response-form" @submit.prevent="answer(child)">
                  <label class="domain-field">{{ say('回复子任务问题', 'Answer the subtask question') }}
                    <textarea v-model.trim="answers[child.id]" class="domain-input" maxlength="4000" rows="3" required />
                  </label>
                  <button class="domain-button" type="submit" data-tone="brand" :disabled="busy || !answers[child.id]">{{ say('提交回复','Send answer') }}</button>
                </form>
                <div v-if="child.stepId && waitingFor(child,'merge')" class="domain-actions response-form">
                  <button class="domain-button" type="button" data-tone="brand" :disabled="busy" @click="emit('decide',{action:'approve',stepId:child.stepId})">{{ say('批准合并','Approve merge') }}</button>
                  <button class="domain-button" type="button" data-tone="err" :disabled="busy" @click="emit('decide',{action:'stop'})">{{ say('停止运行','Stop run') }}</button>
                </div>
                <RouterLink v-if="child.runId !== run.id" class="domain-button" :to="{path:'/tasks',query:{view:'workflows',runId:child.runId}}">{{ say('查看子任务运行','Open child run') }}</RouterLink>
              </details>
            </li>
          </ul>
        </details>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.step-tree { list-style:none; padding:0; margin:0; display:grid; gap:6px; }
.nested-tree { margin:8px 0 1px 9px; padding-left:12px; border-left:1px solid var(--sh-border); }
.run-step { padding:8px 10px; border:1px solid var(--sh-border); border-radius:7px; }
.run-step summary { cursor:pointer; overflow-wrap:anywhere; }
.run-step summary .domain-badge { margin-inline-start:8px; }
.response-form { margin-block-start:9px; }
.run-step p,.step-summary { margin:7px 0 0; }
</style>
