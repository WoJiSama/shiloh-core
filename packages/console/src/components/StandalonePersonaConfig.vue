<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NSelect, NTab, NTabs } from 'naive-ui'
import { api } from '../lib/api'
import { publicError } from '../domains/resource'
import { consoleRestart, type ConfigSaveResult } from '../lib/consoleRestart'
import { useShilohText } from '../lib/shilohI18n'
import type {
  StandaloneAssignmentView,
  StandaloneLibraryView as LibraryView
} from '../lib/standaloneConfig'
import { clone, equal, validateField, type SchemaFieldDefinition } from '../lib/schemaState'
import { clientId } from '../lib/clientId'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import SaveBar from './SaveBar.vue'
import SchemaField from './SchemaField.vue'
import SchemaPage from '../pages/SchemaPage.vue'
import { workspace } from '../lib/workspace'
import { robotLabel, robotLocation, type WorkspaceTarget } from '../lib/workspaceModel'
import { accountLabel, conversationAddressLabel } from '../lib/workspaceNames'
const restartBlocked = consoleRestart.blocked
const props = defineProps<{ initial: LibraryView; initialPersonaId?: string }>()
const { s, isEn, locale, fmt } = useShilohText()
const copy = computed(() => isEn.value ? {
  restartNote: 'Save templates and agent assignments separately. Restart the service after each save. Edit the default persona in its own tab.',
  templates: 'Persona templates', assignments: 'Agent assignments', default: 'Default persona', agent: 'Agent',
  add: 'New persona', newName: 'New persona', pick: 'Choose a persona template', remove: 'Delete template', templateId: 'Template ID',
  usedBy: 'Agents using this template', unused: 'No visible agents use this template.',
  inspectReferences: 'Check template references in the agent workspace.',
  impact: 'Saving updates every agent using this template after a restart. Each agent keeps its own history. Reassign agents before deleting a template they use.',
  inheritHelp: 'Fields inherit from the default persona. A customized empty value overrides the default.',
  name: 'Persona name', inherited: 'Inherits from default persona', customized: 'Customized', inherit: 'Use inherited value',
  applyHint: 'Takes effect after a service restart', empty: 'Create a template or use the global default persona.',
  loadingAssignments: 'Loading agent assignments…', selectAssignment: 'Persona for {agent}',
  identity: 'Identity', tone: 'Tone', style: 'Speech style', interests: 'Interests and topics', boundaries: 'Boundaries', notes: 'Notes',
  moods: 'Moods', moodName: 'Name', moodHint: 'Prompt', probability: 'Probability',
  reactions: 'Situational reactions', samples: 'Example replies', blacklist: 'Blocked expressions',
  invalidName: 'Enter a unique persona name.', invalidField: 'Check {field} for {persona}.',
  assignmentLoadFailed: 'Unable to load agent assignments', reloadFailed: 'Unable to load settings after the restart',
  saveFailed: 'Unable to save. Your draft is still available.', uncertain: 'Check the save result before trying again. Your draft is still available.',
  assignmentSaved: 'Assignments saved. Restart the service to apply them.', assignmentUnchanged: 'Assignments have no changes.',
  templateSaved: 'Templates saved. Restart the service to apply them.', templateUnchanged: 'Templates have no changes.',
} : {
  restartNote: '模板和机器人分配分别保存。每次保存后重启服务，再进行下一次保存；默认人设在独立配置页编辑。',
  templates: '人设模板', assignments: '机器人分配', default: '默认人设', agent: '机器人',
  add: '新建人设', newName: '新人设', pick: '选择人设模板', remove: '删除模板', templateId: '模板技术标识',
  usedBy: '当前引用此模板的机器人', unused: '当前可见范围内没有机器人引用此模板。',
  inspectReferences: '请在机器人工作区核对实际引用。',
  impact: '模板是可复用资源。保存会影响引用它的机器人，重启后生效；已有经历不会因此合并。被引用的模板不能删除。',
  inheritHelp: '未自定义的字段继承默认人设，自定义空值会覆盖默认内容。',
  name: '人设名字', inherited: '继承默认人设', customized: '已自定义', inherit: '恢复继承',
  applyHint: '保存后重启服务生效', empty: '尚无人设模板，可新建模板或使用全局默认人设。',
  loadingAssignments: '正在加载机器人分配…', selectAssignment: '{agent} 人设',
  identity: '身份定位', tone: '语气', style: '说话风格', interests: '偏好与话题', boundaries: '固定边界', notes: '其他备注',
  moods: '心情', moodName: '名称', moodHint: '提示', probability: '概率',
  reactions: '场景反应', samples: '回复示例', blacklist: '表达黑名单',
  invalidName: '人设名字不能为空或重复', invalidField: '请检查{persona}的{field}。',
  assignmentLoadFailed: '分配列表加载失败', reloadFailed: '重启后配置加载失败',
  saveFailed: '保存失败，草稿已保留', uncertain: '保存结果待核对，请勿重复保存；草稿已保留',
  assignmentSaved: '分配已保存，重启服务后生效', assignmentUnchanged: '分配没有变化',
  templateSaved: '模板已保存，重启服务后生效', templateUnchanged: '模板没有变化',
})
const view = ref(clone(props.initial)),
  draft = ref(clone(props.initial.personas))
const tab = ref(props.initialPersonaId === 'default' ? 'default' : 'library'),
  defaultsOpened = ref(props.initialPersonaId === 'default'),
  selectedId = ref(
    props.initial.personas.find((item) => item.id === props.initialPersonaId)?.id ||
      props.initial.personas[0]?.id ||
      ''
  )
const assignments = ref<StandaloneAssignmentView | null>(null)
const agentDraft = ref<{ agentId: string; personaId: string }[]>([])
const error = ref<{ cause?: unknown; kind: 'assignmentLoadFailed' | 'reloadFailed' | 'saveFailed' | 'uncertain' }>(),
  saved = ref<'assignmentSaved' | 'assignmentUnchanged' | 'templateSaved' | 'templateUnchanged'>(),
  saving = ref(false),
  loadingAssignments = ref(false)
const controllers = new Set<AbortController>()
const selected = computed(() => draft.value.find((item) => item.id === selectedId.value))
const affectedRobots = computed(
  () => workspace.data.value?.agents.filter((agent) => agent.personaId === selectedId.value) ?? []
)
const robotName = (id: string) => {
  const agents = workspace.data.value?.agents ?? [],
    agent = agents.find((agent) => agent.id === id)
  if (!agent) return copy.value.agent
  if (!isEn.value) return robotLabel(agent, agents)
  return agents.some(item => item.id !== id && item.name === agent.name) ? `${agent.name} (${id})` : agent.name
}
const targetKinds: Record<string, readonly [string, string]> = {
  group: ['群聊', 'Group'], private: ['私聊', 'Direct message'], channel: ['频道', 'Channel'], thread: ['话题', 'Thread'],
}
function targetName(target: WorkspaceTarget) {
  const name = conversationAddressLabel(target)
  if (!isEn.value || !Object.hasOwn(targetKinds, target.kind)) return name
  const [chinese, english] = targetKinds[target.kind]!
  const suffix = `${chinese} ${target.id}`
  const translated = `${english} ${target.id}`
  if (name === suffix) return translated
  if (name.endsWith(`（${suffix}）`)) return `${name.slice(0, -suffix.length - 2)} (${translated})`
  return name
}
const errorText = computed(() => {
  if (!error.value) return ''
  const { cause, kind } = error.value
  if (kind === 'uncertain' || cause === undefined) return copy.value[kind]
  if (isEn.value) return `${copy.value[kind]}. ${publicError(locale.value, cause)}`
  return cause instanceof Error && cause.message ? cause.message : copy.value[kind]
})
const templateDirty = computed(() => (equal(draft.value, view.value.personas) ? 0 : 1))
const assignmentRows = (value: StandaloneAssignmentView) =>
  value.agents.map(({ agentId, personaId }) => ({ agentId, personaId }))
const assignmentDirty = computed(() =>
  assignments.value && !equal(agentDraft.value, assignmentRows(assignments.value)) ? 1 : 0
)
const dirty = computed(() =>
  tab.value === 'assignments' ? assignmentDirty.value : templateDirty.value
)
const fields = computed<SchemaFieldDefinition[]>(() => [
  { field: 'identity', label: copy.value.identity, component: 'InputTextArea' },
  { field: 'tone', label: copy.value.tone, component: 'InputTextArea' },
  { field: 'speechStyle', label: copy.value.style, component: 'GTags' },
  { field: 'preferences', label: copy.value.interests, component: 'GTags' },
  { field: 'boundaries', label: copy.value.boundaries, component: 'GTags' },
  { field: 'notes', label: copy.value.notes, component: 'InputTextArea' },
  {
    field: 'moods',
    label: copy.value.moods,
    component: 'GSubForm',
    subFields: [
      { field: 'name', label: copy.value.moodName, component: 'Input', required: true },
      { field: 'hint', label: copy.value.moodHint, component: 'InputTextArea', required: true },
      {
        field: 'probability',
        label: copy.value.probability,
        component: 'InputNumber',
        props: { min: 0, max: 1, step: 0.01 }
      }
    ]
  },
  { field: 'reactions', label: copy.value.reactions, component: 'InputTextArea' },
  { field: 'samples', label: copy.value.samples, component: 'InputTextArea' },
  { field: 'blacklist', label: copy.value.blacklist, component: 'InputTextArea' }
])
const validation = computed(() => {
  if (tab.value === 'assignments') return ''
  const names = new Set<string>()
  for (const item of draft.value) {
    const name = item.name.trim().toLowerCase()
    if (!name || names.has(name)) return copy.value.invalidName
    names.add(name)
    for (const field of fields.value) {
      if (item[field.field] !== undefined) {
        const failures = validateField(field, item[field.field])
        if (failures.length) return isEn.value
          ? fmt(copy.value.invalidField, { field: field.label, persona: item.name })
          : failures[0]
      }
    }
  }
  return ''
})
useUnsavedGuard(() => !!templateDirty.value || !!assignmentDirty.value || saving.value)
function add() {
  if (consoleRestart.blocked.value) return
  const id = `persona-${clientId()}`
  draft.value.push({ id, name: copy.value.newName })
  selectedId.value = id
}
function remove() {
  if (consoleRestart.blocked.value || !selected.value) return
  draft.value = draft.value.filter((item) => item.id !== selectedId.value)
  selectedId.value = draft.value[0]?.id || ''
}
function editField(field: string, value: unknown) {
  if (selected.value && !consoleRestart.blocked.value) selected.value[field] = value
}
function inheritField(field: string) {
  if (selected.value && !consoleRestart.blocked.value) delete selected.value[field]
}
function assignAgent(agentId: string, value: string) {
  const row = agentDraft.value.find((item) => item.agentId === agentId)
  if (row && !consoleRestart.blocked.value) row.personaId = value
}
function rebaseTemplates(next: LibraryView) {
  const local = draft.value,
    old = view.value.personas
  const merged = next.personas
    .map((item) => {
      const previous = old.find((row) => row.id === item.id),
        edited = local.find((row) => row.id === item.id)
      if (!previous || !edited) return clone(item)
      const result = clone(item)
      for (const key of new Set([...Object.keys(previous), ...Object.keys(edited)])) {
        if (equal(previous[key], edited[key])) continue
        if (key in edited) result[key] = clone(edited[key])
        else delete result[key]
      }
      return result
    })
    .filter(
      (item) => !old.some((row) => row.id === item.id) || local.some((row) => row.id === item.id)
    )
  local
    .filter(
      (item) =>
        !next.personas.some((row) => row.id === item.id) &&
        (!old.some((row) => row.id === item.id) ||
          !equal(
            item,
            old.find((row) => row.id === item.id)
          ))
    )
    .forEach((item) => merged.push(clone(item)))
  draft.value = merged
  view.value = clone(next)
}
async function loadAssignments(preserve = false) {
  if (consoleRestart.blocked.value || loadingAssignments.value) return
  loadingAssignments.value = true
  error.value = undefined
  try {
    const next = await api<StandaloneAssignmentView>('/api/persona/assignments')
    const old = assignments.value
    agentDraft.value = assignmentRows(next).map((row) => {
      const local = agentDraft.value.find((item) => item.agentId === row.agentId)
      const previous = old?.agents.find((item) => item.agentId === row.agentId)
      return preserve && local && previous && local.personaId !== previous.personaId
        ? clone(local)
        : row
    })
    assignments.value = next
  } catch (cause: any) {
    if (cause.name !== 'AbortError') error.value = { cause, kind: 'assignmentLoadFailed' }
  } finally {
    loadingAssignments.value = false
  }
}
function switchTab(value: string) {
  tab.value = value
  if (value === 'default') defaultsOpened.value = true
  if (value === 'assignments' && !assignments.value) void loadAssignments()
}
async function save() {
  if (!dirty.value || saving.value || consoleRestart.blocked.value || validation.value) return
  const assignment = tab.value === 'assignments'
  const controller = new AbortController()
  controllers.add(controller)
  saving.value = true
  error.value = undefined
  try {
    if (assignment && assignments.value) {
      const result = await api<ConfigSaveResult<StandaloneAssignmentView>>(
        '/api/persona/assignments',
        {
          method: 'PUT',
          signal: controller.signal,
          body: JSON.stringify({
            revision: assignments.value.revision,
            agents: clone(agentDraft.value)
          })
        }
      )
      assignments.value = result.view
      agentDraft.value = assignmentRows(result.view)
      saved.value = result.requiresRestart ? 'assignmentSaved' : 'assignmentUnchanged'
    } else {
      const result = await api<ConfigSaveResult<LibraryView>>('/api/persona/library', {
        method: 'PUT',
        signal: controller.signal,
        body: JSON.stringify({ revision: view.value.revision, personas: clone(draft.value) })
      })
      view.value = result.view
      draft.value = clone(result.view.personas)
      saved.value = result.requiresRestart ? 'templateSaved' : 'templateUnchanged'
    }
  } catch (cause: any) {
    error.value = { cause, kind: consoleRestart.state.phase === 'uncertain' ? 'uncertain' : 'saveFailed' }
  } finally {
    saving.value = false
    controllers.delete(controller)
  }
}
function discard() {
  if (tab.value === 'assignments' && assignments.value)
    agentDraft.value = assignmentRows(assignments.value)
  else draft.value = clone(view.value.personas)
}
watch(
  () => consoleRestart.state.reloadGeneration,
  async () => {
    try {
      rebaseTemplates(await api<LibraryView>('/api/persona/library'))
      if (assignments.value) await loadAssignments(true)
    } catch (cause: any) {
      error.value = { cause, kind: 'reloadFailed' }
    }
  }
)
onBeforeUnmount(() => controllers.forEach((controller) => controller.abort()))
</script>
<template>
  <div class="page-stack standalone-persona-config" :inert="restartBlocked">
    <NAlert type="info" :show-icon="false">{{ copy.restartNote }}</NAlert>
    <NTabs :value="tab" type="line" size="small" @update:value="switchTab"
      ><NTab name="library">{{ copy.templates }}</NTab><NTab name="assignments">{{ copy.assignments }}</NTab
      ><NTab name="default">{{ copy.default }}</NTab></NTabs
    >
    <NAlert v-if="errorText" type="error" :show-icon="false">{{ errorText }}</NAlert>
    <div v-show="tab === 'library'" class="page-stack">
      <div class="template-actions">
        <NButton :disabled="restartBlocked" @click="add">{{ copy.add }}</NButton
        ><NSelect
          v-model:value="selectedId"
          :options="draft.map((item) => ({ label: item.name, value: item.id }))"
          :disabled="restartBlocked"
          :aria-label="copy.pick"
        />
      </div>
      <section v-if="selected" class="panel template-editor">
        <div class="panel-heading">
          <h2>{{ selected.name }}</h2>
          <NButton type="error" :disabled="restartBlocked" @click="remove">{{ copy.remove }}</NButton>
        </div>
        <details class="technical-details">
          <summary>{{ copy.templateId }}</summary>
          <code>{{ selected.id }}</code>
        </details>
        <div class="template-impact">
          <strong>{{ copy.usedBy }}</strong>
          <div class="tag-list">
            <RouterLink
              v-for="agent in affectedRobots"
              :key="agent.id"
              :to="robotLocation(agent)"
              >{{ robotName(agent.id) }}</RouterLink
            ><span v-if="!affectedRobots.length" class="muted">{{
              workspace.data.value
                ? copy.unused
                : copy.inspectReferences
            }}</span>
          </div>
          <p class="field-help">
            {{ copy.impact }}
          </p>
        </div>
        <p class="field-help">{{ copy.inheritHelp }}</p>
        <div class="form-field">
          <label for="template-name">{{ copy.name }}</label
          ><NInput id="template-name" v-model:value="selected.name" :disabled="restartBlocked" />
        </div>
        <div class="field-grid">
          <div v-for="field in fields" :key="field.field" class="template-field">
            <div class="inherit-control">
              <span>{{ selected[field.field] === undefined ? copy.inherited : copy.customized }}</span>
              <NButton
                v-if="selected[field.field] !== undefined"
                text
                size="tiny"
                :disabled="restartBlocked"
                @click="inheritField(field.field)"
                >{{ copy.inherit }}</NButton
              >
            </div>
            <SchemaField
              :field="field"
              :model-value="selected[field.field]"
              :apply-hint="copy.applyHint"
              @update:model-value="(value) => editField(field.field, value)"
            />
          </div>
        </div>
      </section>
      <p v-else class="muted">{{ copy.empty }}</p>
    </div>
    <div v-show="tab === 'assignments'" class="page-stack">
      <p v-if="loadingAssignments" role="status">{{ copy.loadingAssignments }}</p>
      <section
        v-for="agent in assignments?.agents || []"
        :key="agent.agentId"
        class="panel agent-assignment"
      >
        <h2>{{ robotName(agent.agentId) }}</h2>
        <details class="technical-details">
          <summary>{{ s.common.technicalDetails }}</summary>
          <code>agentId · {{ agent.agentId }}</code>
        </details>
        <div v-for="target in agent.targets" :key="target.scopeKey" class="assignment-target">
          <span>{{ target.connectionId }} · {{ accountLabel(target.target.account) }}</span>
          <strong>{{ targetName(target.target) }}</strong>
        </div>
        <NSelect
          :value="agentDraft.find((item) => item.agentId === agent.agentId)?.personaId"
          :options="assignments?.personas.map((item) => ({ label: item.name, value: item.id }))"
          :disabled="restartBlocked"
          :aria-label="fmt(copy.selectAssignment, { agent: robotName(agent.agentId) })"
          @update:value="(value) => assignAgent(agent.agentId, value)"
        />
      </section>
    </div>
    <div v-show="tab === 'default'">
      <SchemaPage v-if="defaultsOpened" kind="persona" embedded />
    </div>
    <p v-if="dirty && validation" role="status">{{ validation }}</p>
    <SaveBar
      v-if="tab !== 'default'"
      :dirty="dirty"
      :saving="saving"
      :saved="saved ? copy[saved] : undefined"
      :disabled="restartBlocked || !!validation || loadingAssignments"
      @save="save"
      @discard="discard"
    />
  </div>
</template>
<style scoped>
.template-actions {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}
.template-actions .n-select {
  width: min(100%, 360px);
}
.template-editor,
.agent-assignment {
  padding: 22px;
}
.assignment-target {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 0;
  font-size: 12px;
}
.assignment-target span {
  color: var(--c-muted);
}
.template-field {
  grid-column: 1 / -1;
}
.inherit-control {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--c-muted);
  font-size: 11px;
}
</style>
