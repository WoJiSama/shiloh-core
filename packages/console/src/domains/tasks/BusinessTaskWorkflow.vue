<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { canonicalJson, type BusinessTask } from '../../../../core/contracts/businessTasks.js'
import type { WorkflowGraph } from '../../../../core/contracts/workflows.js'
import { useUiPreferences } from '../../shared-ui'
import WorkflowCanvas from './workflow/WorkflowCanvas.vue'

const props = defineProps<{ task: BusinessTask; editable: boolean; busy: boolean }>()
const emit = defineEmits<{ save: [graph: WorkflowGraph, expectedWorkflowRevision: number] }>()
const { t, locale, theme } = useUiPreferences()
const editing = ref(false)
const selected = ref('')
const graph = shallowRef<WorkflowGraph>()
const text = ref('')
const localError = ref<'businessTasks.invalidJson' | 'businessTasks.frozenChange'>()
const revision = ref(0)
const progress = computed(() => props.task.lanePointers)
const dirtyText = computed(() => !!graph.value && text.value !== JSON.stringify(graph.value, null, 2))

function reset() {
  editing.value = false
  selected.value = ''
  graph.value = props.task.workflowGraph ?? undefined
  text.value = graph.value ? JSON.stringify(graph.value, null, 2) : ''
  localError.value = undefined
  revision.value = props.task.workflowRevision
}
watch(() => [props.task.taskId, props.task.workflowRevision], reset, { immediate: true })
watch(() => props.editable, editable => { if (!editable) reset() })

function updateGraph(value: WorkflowGraph) {
  graph.value = value
  text.value = JSON.stringify(value, null, 2)
}

function preservesFrozen(original: WorkflowGraph, next: WorkflowGraph) {
  if (!progress.value) return true
  if (next.id !== original.id || next.version !== original.version || next.projectId !== original.projectId) return false
  const equal = (a: unknown, b: unknown) => a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b)
  for (const lane of progress.value.lanes) {
    const ids = new Set([...lane.completedNodeIds, ...lane.active.map(item => item.nodeId)])
    for (const id of ids) {
      if (!equal(original.nodes.find(n => n.id === id), next.nodes.find(n => n?.id === id))) return false
    }
    if (lane.laneId !== null && ids.size) {
      const before = original.lanes?.find(item => item.id === lane.laneId)
      const after = next.lanes?.find(item => item?.id === lane.laneId)
      if (!before || !after || !equal(before.binding, after.binding) ||
        before.mode !== after.mode || before.continueSession !== after.continueSession) return false
    }
  }
  return progress.value.traversedEdgeIds.every(id =>
    equal(original.edges.find(e => e.id === id), next.edges.find(e => e?.id === id)))
}

function save() {
  localError.value = undefined
  try {
    const next = JSON.parse(text.value) as WorkflowGraph
    if (!next || !Array.isArray(next.nodes) || !Array.isArray(next.edges)) throw new Error()
    if (props.task.workflowGraph && !preservesFrozen(props.task.workflowGraph, next)) {
      localError.value = 'businessTasks.frozenChange'
      return
    }
    emit('save', next, revision.value)
  } catch {
    localError.value = 'businessTasks.invalidJson'
  }
}
</script>

<template>
  <section v-if="graph || editable" class="sh-card domain-section">
    <header class="domain-header">
      <h2>{{ t('businessTasks.workflow') }}</h2>
      <button v-if="editable && !editing" type="button" class="domain-button" :disabled="busy" @click="editing = true">
        {{ t(graph ? 'businessTasks.editWorkflow' : 'businessTasks.mountWorkflow') }}
      </button>
    </header>
    <WorkflowCanvas v-if="graph" :graph="graph" :selected="selected" :running="!editing || busy || dirtyText"
      :task-progress="progress" :en="locale === 'en-US'" :dark="theme === 'dark'" @change="updateGraph" @select="selected = $event" />
    <form v-if="editing" class="domain-stack" @submit.prevent="save">
      <p v-if="progress" class="domain-muted">{{ t('businessTasks.frozen') }}</p>
      <label class="domain-field">{{ t('businessTasks.graphJson') }}
        <textarea v-model="text" class="domain-input graph-text" rows="12" required :disabled="busy" spellcheck="false" />
      </label>
      <p v-if="localError" class="domain-error" role="alert">{{ t(localError) }}</p>
      <div class="domain-actions">
        <button class="domain-button" data-tone="brand" :disabled="busy" type="submit">{{ t('businessTasks.saveWorkflow') }}</button>
        <button class="domain-button" :disabled="busy" type="button" @click="reset">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.workflow-canvas { min-height: 330px; }
.graph-text { font-family: ui-monospace, monospace; }
</style>
