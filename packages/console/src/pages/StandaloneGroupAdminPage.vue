<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NInputNumber, NSelect, NSwitch } from 'naive-ui'
import { useRoute } from 'vue-router'
import { api } from '../lib/api'
import { capability, workspace } from '../lib/workspace'
import { conversationLabel } from '../lib/workspaceNames'
import { confirmLeave, useUnsavedGuard } from '../composables/useUnsavedGuard'
import SchemaPage from './SchemaPage.vue'
import PageHeader from '../components/PageHeader.vue'

type BasePolicy = { enabled: boolean; foldLongMessages: boolean; forwardFolded: boolean; maxLength: number; maxLines: number }
type FieldValue = boolean | number | string | string[] | Record<string, unknown>[]
type Policy = BasePolicy & { rules: Record<string, FieldValue> }
type GroupView = { revision: string; values: Policy; defaults: Policy; overrides: Partial<Policy> }
type Sample = { id: string; source: string; addedAt: string }
const sections = [
  { title: '广告与刷屏', prefix: 'groupModeration.', fields: [
    ['enabled', '启用群管模块'], ['adScan.enabled', '检测广告'], ['floodEnabled', '检测刷屏'],
    ['floodMaxMessages', '刷屏条数'], ['floodWindowSeconds', '刷屏时间窗（秒）'], ['floodMaxLevel', '刷屏等级上限'],
    ['floodConfidence', '刷屏置信度'], ['inspectLowLevelOnly', '只审核低活跃成员'], ['minActiveLevel', '低活跃等级阈值'],
    ['actions.recallEnabled', '允许自动撤回'], ['actions.muteEnabled', '允许自动禁言'], ['actions.muteSeconds', '广告禁言（秒）'],
    ['thresholds.report', '提醒阈值'], ['thresholds.recall', '撤回阈值'], ['thresholds.mute', '禁言阈值'],
    ['modelReviewEnabled', '使用模型复核'], ['modelThreshold', '模型复核置信度'],
    ['adTemplateSimilarityThreshold', '样本相似度阈值'], ['adTemplateWeight', '样本权重'], ['adTemplates', '广告模板，每行一条'],
    ['adCorpusAutoCollect', '自动收集广告样本'], ['publicReportEnabled', '发送群内提醒'],
    ['mentionConfiguredAdminsInGroup', '群内提醒时提及指定管理员'], ['forwardEvidenceToAdmins', '向有好友绑定的管理员发送证据'],
    ['evidenceMaxChars', '证据字数上限'], ['reportTemplate', '审核提醒文案'], ['whitelist', '豁免名单，每行一个 QQ'],
    ['ignoredBotIds', '豁免机器人，每行一个 QQ'], ['admins', '本群群管负责人，每行一个 QQ'],
    ['globalAdmins', '全局群管负责人在本群的覆盖，每行一个 QQ']
  ] },
  { title: '连发与复合规则', prefix: 'groupModeration.', fields: [
    ['burstMessage.enabled', '连发折叠'], ['burstMessage.maxMessages', '连发条数'], ['burstMessage.windowSeconds', '窗口（秒）'],
    ['burstMessage.totalLength', '窗口总字数'], ['burstMessage.totalLines', '窗口总行数'], ['burstMessage.muteSeconds', '禁言时长（秒）'],
    ['burstMessage.forwardEnabled', '折叠后转发']
  ] },
  { title: '入群验证', prefix: 'groupGuard.', fields: [
    ['enabled', '开启验证'], ['verifyInviteJoin', '验证受邀请加入的成员'], ['timeoutSeconds', '答题时限（秒）'],
    ['questionMaxNumber', '题目数字上限'], ['questionOperators', '运算符，每行填写 add 或 sub'], ['maxWrongTimes', '可答错次数'],
    ['promptTemplate', '出题文案'], ['passMessage', '通过文案'], ['retryMessage', '重试文案'], ['failMessage', '失败文案'], ['timeoutMessage', '超时文案']
  ] },
  { title: '欢迎与退群', prefix: 'groupNotice.', fields: [
    ['enabled', '群通知'], ['welcomeEnabled', '欢迎新人'], ['leaveEnabled', '提示退群'],
    ['suppressWelcomeWhenGroupGuardEnabled', '答题验证时省略欢迎'], ['welcomeMessage', '欢迎语'], ['leaveMessage', '退群提示']
  ] },
] as const
const ruleFields = [
  ['burstCount', '条数'], ['windowSeconds', '窗口（秒）'], ['maxLength', '单条字数'], ['totalLength', '窗口总字数'],
  ['maxLines', '单条行数'], ['totalLines', '窗口总行数'], ['muteSeconds', '禁言时长（秒）'],
] as const
const groups = computed(() => workspace.data.value?.agents.flatMap(agent => agent.conversations)
  .filter(row => row.binding.target.kind === 'group' && row.binding.target.account.platform === 'qq' &&
    (capability('group-admin.live-read', row.scopeKey).status === 'available' || capability('group-admin.read', row.scopeKey).status === 'available')) ?? [])
const choices = computed(() => groups.value.map(row => ({ value: row.scopeKey,
  label: `${conversationLabel(row)} · ${row.binding.connectionId}` })))
const selected = ref('')
const active = computed(() => groups.value.find(row => row.scopeKey === selected.value))
const view = ref<GroupView>()
const draft = ref<Policy>()
const inherit = ref(false)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const samples = ref<{ total: number; samples: Sample[] }>()
const editingSample = ref<string>()
const lifecycle = new AbortController()
onBeforeUnmount(() => lifecycle.abort())
const dirty = computed(() => !!view.value && (inherit.value || JSON.stringify(view.value.values) !== JSON.stringify(draft.value)))
useUnsavedGuard(() => dirty.value)
const live = computed(() => !!active.value && capability('group-admin.live-read', active.value.scopeKey).status === 'available')
const editable = computed(() => !!active.value && capability(live.value ? 'group-admin.live-write' : 'group-admin.write', active.value.scopeKey).status === 'available')
const canListSamples = computed(() => !!active.value && capability('group-admin.samples-read', active.value.scopeKey).status === 'available')
const canRemoveSamples = computed(() => !!active.value && capability('group-admin.samples-delete', active.value.scopeKey).status === 'available')
const compound = computed(() => (draft.value?.rules['groupModeration.compoundRules'] ?? []) as Record<string, unknown>[])
const editableRules = computed(() => !live.value || !editable.value || inherit.value || saving.value)
const basePath = (row: NonNullable<typeof active.value>) => '/api/groups/' + encodeURIComponent(row.binding.target.id) + '/admin'
const selectors = (row: NonNullable<typeof active.value>) => ({ scopeKey: row.scopeKey, bindingToken: row.bindingToken })
function setField(field: string, value: FieldValue) {
  if (draft.value) draft.value.rules[field] = value
}
function applyView(data: GroupView) {
  view.value = { ...data, values: { ...data.values, rules: data.values.rules ?? {} } }
  draft.value = JSON.parse(JSON.stringify(view.value.values))
  inherit.value = false
}
function addRule() {
  setField('groupModeration.compoundRules', [...compound.value, { name: '复合规则',
    enabled: true, burstCount: 6, windowSeconds: 5, maxLength: 0, totalLength: 0,
    maxLines: 0, totalLines: 0, recall: true, forward: true, muteSeconds: 0 }])
}
async function loadSamples() {
  const row = active.value
  if (!row || !canListSamples.value) return
  try {
    const next = await api<typeof samples.value>(basePath(row) + '/samples?' + new URLSearchParams(selectors(row)), { signal: lifecycle.signal })
    if (row.scopeKey === selected.value) samples.value = next
  } catch (cause) { error.value = (cause as Error).message }
}
async function deleteSample(id: string) {
  const row = active.value
  if (!row || !canRemoveSamples.value || editingSample.value) return
  editingSample.value = id
  try {
    await api(basePath(row) + '/samples/' + encodeURIComponent(id), { method: 'DELETE', signal: lifecycle.signal, body: JSON.stringify(selectors(row)) })
    await loadSamples()
  } catch (cause) { error.value = (cause as Error).message }
  finally { editingSample.value = undefined }
}

async function select(key: string) {
  if (loading.value || saving.value || dirty.value && !await confirmLeave()) return
  selected.value = key
  const row = active.value
  if (!row) return
  view.value = undefined
  draft.value = undefined
  samples.value = undefined
  inherit.value = false
  error.value = ''
  loading.value = true
  try {
    const query = new URLSearchParams(selectors(row))
    const data = await api<GroupView>(basePath(row) + (live.value ? '/live' : '') + '?' + query, { signal: lifecycle.signal })
    applyView(data)
    await loadSamples()
  } catch (cause) { error.value = (cause as Error).message }
  finally { loading.value = false }
}

async function save() {
  const row = active.value, loaded = view.value, edited = draft.value
  if (!row || !loaded || !edited || !dirty.value || saving.value || !editable.value) return
  error.value = ''
  saving.value = true
  try {
    const changes = (old: object, current: object) => Object.fromEntries(Object.entries(current)
      .filter(([key, value]) => JSON.stringify(Reflect.get(old, key)) !== JSON.stringify(value)))
    const { rules, ...basic } = edited
    const values = changes(loaded.values, basic)
    const ruleChanges = changes(loaded.values.rules, Object.fromEntries(Object.entries(rules).map(([name, value]) =>
      [name, Array.isArray(value) && value.every(item => typeof item === 'string') ? value.map(item => item.trim()).filter(Boolean) : value])))
    if (live.value && Object.keys(ruleChanges).length) values.rules = ruleChanges
    const result = await api<{ view: GroupView }>(basePath(row) + (live.value ? '/live' : ''), {
      method: 'PUT', signal: lifecycle.signal, body: JSON.stringify({ revision: loaded.revision, ...selectors(row),
        ...(inherit.value ? (live.value ? { reset: true } : { resets: Object.keys(loaded.overrides) }) : { values }) })
    })
    applyView(result.view)
  } catch (cause) { error.value = (cause as Error).message }
  finally { saving.value = false }
}
const route = useRoute()
watch(() => groups.value.find(row => row.scopeKey === route.query.scopeKey)?.scopeKey, key => {
  if (key && key !== selected.value) void select(key)
}, { immediate: true })
</script>

<template>
  <div class="page-stack">
    <PageHeader title="群管理" description="设置默认审核规则，或按 QQ 连接和群聊调整。审核动作限提醒、撤回和短时禁言。" />
    <section class="panel page-stack">
      <h2>单群规则</h2>
      <NSelect :value="selected || null" :options="choices" :disabled="saving || loading" filterable
        placeholder="选择接入的群聊" aria-label="选择接入的群聊" @update:value="select" />
      <NAlert v-if="error" type="error">{{ error }}</NAlert>
      <div v-if="draft && view" class="page-stack">
        <label>审核明显广告与刷屏 <NSwitch v-model:value="draft.enabled" :disabled="inherit" /></label>
        <label>折叠超长纯文字消息 <NSwitch v-model:value="draft.foldLongMessages" :disabled="inherit" /></label>
        <template v-if="draft.foldLongMessages">
          <label>字数上限 <NInputNumber v-model:value="draft.maxLength" :min="100" :max="20000" :disabled="inherit" /></label>
          <label>行数上限（0 为关闭） <NInputNumber v-model:value="draft.maxLines" :min="0" :max="2000" :disabled="inherit" /></label>
          <label>撤回后发合并转发 <NSwitch v-model:value="draft.forwardFolded" :disabled="inherit" /></label>
        </template>
        <details v-for="section in live ? sections : []" :key="section.title">
          <summary>{{ section.title }}</summary>
          <div class="policy-fields">
            <label v-for="[id, label] in section.fields" :key="id">
              {{ label }}
              <NSwitch v-if="typeof draft.rules[section.prefix + id] === 'boolean'"
                :value="Boolean(draft.rules[section.prefix + id])" :disabled="editableRules"
                @update:value="setField(section.prefix + id, $event)" />
              <NInputNumber v-else-if="typeof draft.rules[section.prefix + id] === 'number'"
                :value="Number(draft.rules[section.prefix + id])" :disabled="editableRules"
                :step="/threshold|Confidence|Weight/i.test(id) ? 0.01 : 1"
                @update:value="$event !== null && setField(section.prefix + id, $event)" />
              <NInput v-else-if="Array.isArray(draft.rules[section.prefix + id])" type="textarea"
                :value="(draft.rules[section.prefix + id] as string[]).join('\n')" :disabled="editableRules"
                @update:value="setField(section.prefix + id, $event.split(/\r?\n/))" />
              <NInput v-else :value="String(draft.rules[section.prefix + id] || '')" :disabled="editableRules"
                @update:value="setField(section.prefix + id, $event)" />
            </label>
          </div>
          <div v-if="section.title === '连发与复合规则'" class="page-stack">
            <div v-for="(rule, index) in compound" :key="index" class="policy-fields">
              <label>名称 <NInput :value="String(rule.name)" :disabled="editableRules" @update:value="rule.name = $event" /></label>
              <label v-for="[id, label] in ruleFields" :key="id">
                {{ label }}
                <NInputNumber :value="Number(rule[id])" :min="0" :disabled="editableRules" @update:value="$event !== null && (rule[id] = $event)" />
              </label>
              <label>启用 <NSwitch :value="Boolean(rule.enabled)" :disabled="editableRules" @update:value="rule.enabled = $event" /></label>
              <label>撤回 <NSwitch :value="Boolean(rule.recall)" :disabled="editableRules" @update:value="rule.recall = $event" /></label>
              <label>合并转发 <NSwitch :value="Boolean(rule.forward)" :disabled="editableRules" @update:value="rule.forward = $event" /></label>
              <NButton :disabled="editableRules" @click="setField('groupModeration.compoundRules', compound.filter((_, i) => i !== index))">删除规则</NButton>
            </div>
            <NButton :disabled="editableRules || compound.length >= 5" @click="addRule">添加复合规则</NButton>
          </div>
        </details>
        <p v-if="inherit" class="field-help">保存后，这个群将继承宿主配置。</p>
        <div class="toolbar">
          <NButton type="primary" :loading="saving" :disabled="!dirty || !editable" @click="save">保存本群规则</NButton>
          <NButton v-if="Object.keys(view.overrides).length" :disabled="saving || inherit" @click="inherit = true">恢复默认</NButton>
        </div>
      </div>
    </section>
    <section v-if="samples && canListSamples" class="panel page-stack">
      <div class="toolbar"><h2>广告样本（{{ samples.total }}）</h2><NButton @click="loadSamples">刷新</NButton></div>
      <div v-for="sample in samples.samples" :key="sample.id" class="toolbar">
        <span>{{ sample.id }} · {{ sample.source === 'auto' ? '自动' : '手动' }}</span>
        <NButton v-if="canRemoveSamples" :loading="editingSample === sample.id" @click="deleteSample(sample.id)">删除样本</NButton>
      </div>
    </section>
    <SchemaPage kind="groupAdmin" embedded />
  </div>
</template>

<style scoped>
.policy-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; padding: 12px 0; }
.policy-fields label { display: grid; gap: 5px; align-items: start; }
</style>
