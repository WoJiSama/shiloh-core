<script setup lang="ts">
import { clientId as newClientId } from '../lib/clientId'

import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Plus, Trash2, UserRound } from 'lucide-vue-next'
import {
  NAlert,
  NButton,
  NCollapse,
  NCollapseItem,
  NInput,
  NSelect,
  NSkeleton,
  NTab,
  NTabs,
  NTag,
  useDialog,
  useMessage
} from 'naive-ui'
import IdentityLabel from '../components/IdentityLabel.vue'
import { entityName } from '../lib/identities'
import { api } from '../lib/api'
import { publicError } from '../domains/resource'
import { useShilohText } from '../lib/shilohI18n'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import PageHeader from '../components/PageHeader.vue'
import PageState from '../components/PageState.vue'
import SaveBar from '../components/SaveBar.vue'
import SchemaField from '../components/SchemaField.vue'
import SchemaPage from './SchemaPage.vue'
import {
  clone,
  defaultValue,
  equal,
  validateField,
  type SchemaFieldDefinition
} from '../lib/schemaState'
import { useSchemaSaveShortcut } from '../lib/schemaKeyboard'
import StandalonePersonaConfig from '../components/StandalonePersonaConfig.vue'
import type { StandaloneLibraryView } from '../lib/standaloneConfig'

interface Persona {
  id: string
  name: string
  _clientId: string
  [key: string]: any
}
interface LibraryState {
  personas: Persona[]
  groupBindings: Record<string, string>
  accountBindings: Record<string, string>
  privateBinding: string
}
interface LibraryView {
  mode?: 'standalone'
  personas: Record<string, any>[]
  groupBindings: Record<string, string>
  accountBindings: Record<string, string>
  privateBinding: string
  revision?: string
  basePersona?: { name?: string; identity?: string; tone?: string }
}
interface Account {
  qq: string
  nickname?: string
  container?: string
  running?: boolean
}
const props = defineProps<{ initialPersonaId?: string }>()
const { s, isEn, locale, fmt, formatCount } = useShilohText()
const pageCopy = computed(() => isEn.value ? {
  title: 'Personas',
  standaloneDescription: 'Manage reusable persona templates and assign them to existing agents. Changes take effect after a service restart.',
  legacyDescription: 'Maintain personas and assign them to accounts, groups, and direct messages.',
  category: 'Agent settings', refresh: 'Refresh persona library', add: 'New persona',
  loadFailed: 'Unable to load the persona library',
  refreshTitle: 'Refresh the persona library?', refreshHelp: 'Your drafts stay in place while the latest server version loads.',
  refreshDraft: 'Refresh and keep drafts', continue: 'Continue editing',
  newName: 'New persona', untitled: 'Untitled persona', useDefault: 'Use global default',
  deleteTitle: 'Delete “{name}”?', removePersona: 'Delete persona', deleteA11y: 'Delete persona {name}',
  deleteUsed: 'Saving removes this persona and its {count} bindings. The remaining bindings determine which persona is used.',
  deleteUnused: 'Saving removes this persona. It has no bindings.',
  invalidBinding: 'Enter a valid numeric account or group number.', choosePersona: 'Choose a persona to add a binding.',
  saved: 'Persona library and bindings saved. Changes are active.', savedToast: 'Persona library and bindings saved',
  savedWithDraft: 'Saved. Later edits remain in your draft.', saveFailed: 'Unable to save. Your draft is still available.',
  saveConflict: 'The persona library changed on the server. Refresh and keep your draft before saving again.',
  discardTitle: 'Discard changes to personas and bindings?', discardHelp: 'Drafts in the default configuration are saved separately.',
  count: '{count} personas', accountCount: '{count} account bindings', groupCount: '{count} group bindings',
  bindingCount: '{count} bindings', pending: 'Unsaved changes', synced: 'Synced', draft: ' · Draft',
  library: 'Library', bindings: 'Account & conversation bindings', defaultTab: 'Default persona & profiles',
  list: 'Persona list', search: 'Search personas', defaultHint: 'Provides the default fields for other personas',
  noMatches: 'No matching personas', noPersonas: 'No additional personas',
  inheritHelp: 'Fields inherit from the global default. A customized empty value overrides the default.',
  name: 'Persona name', nameHint: 'Enter a name for this persona', inherit: 'Use inherited value',
  inherited: 'Inherits the global default', customize: 'Customize', id: 'Persona ID', uniqueId: 'Unique ID',
  idHelp: 'Changing the ID updates bindings on this page. Use a unique ID other than default.',
  emptyTitle: 'Create a persona', emptyHint: 'Give it a name. The other fields can inherit from the global default.',
  priority: 'Binding order', conversation: 'Group or direct message', accountDefault: 'Account default', globalDefault: 'Global default',
  priorityHint: 'Conversations use the account persona unless they have an explicit binding. Choose Use global default to clear the binding at that level.',
  accountsFailed: 'Unable to load accounts. You can add an account binding manually.',
  accounts: 'Agent accounts', accountHint: 'Default persona for each account', manualAccount: 'Manually configured account',
  running: 'Running', stopped: 'Stopped', unbind: 'Remove binding', noAccounts: 'No accounts found. Add one below.',
  accountBinding: 'Persona for account {id}', newAccount: 'Agent QQ number', addAccount: 'QQ number for new account binding',
  newAccountPersona: 'Persona for new account binding', addBinding: 'Add binding',
  groups: 'Group bindings', groupHint: 'The selected persona takes priority in this group', group: 'Group',
  groupBinding: 'Persona for group {id}', noGroups: 'Groups use the account default until assigned a persona.',
  groupNumber: 'Group number', addGroup: 'Group number for new binding', newGroupPersona: 'Persona for new group binding',
  direct: 'Direct message binding', directHint: 'Applies to all direct messages', directPreferred: 'Preferred persona for direct messages',
  directPersona: 'Persona for all direct messages', directFallback: 'A direct message binding takes priority over each account’s default persona.',
  unknownAccount: 'Name unavailable', unknownGroup: 'Group name unavailable',
  nameRequired: 'Give persona {number} a name.', idRequired: '{name} needs a unique ID other than default.',
  duplicateId: 'Persona ID {id} is already in use.', duplicateName: 'Persona name {name} is already in use.',
  invalidField: '{persona} · Check {field}.',
  identity: 'Identity', identityHint: 'Describe the persona’s role and relationships', tone: 'Tone', toneHint: 'For example, casual and chatty',
  style: 'Speech style', interests: 'Interests and topics', boundaries: 'Boundaries', notes: 'Notes',
  moods: 'Playful moods', moodHelp: 'A mood can affect a reply at random. A probability of 0.05–0.2 is typical, with a 10-minute cooldown per group.',
  moodName: 'Mood name', moodPrompt: 'Mood prompt', probability: 'Probability',
} : {
  title: '人设',
  standaloneDescription: '维护人设模板，为现有 agent 分配人设，保存后重启服务生效。',
  legacyDescription: '维护角色身份，按机器人账号、群聊与私聊建立绑定。',
  category: '机器人能力', refresh: '刷新人设库', add: '新建人设', loadFailed: '人设库加载失败',
  refreshTitle: '刷新人设库？', refreshHelp: '草稿会保留，服务器版本将重新载入。默认配置页的草稿也会继续保留。',
  refreshDraft: '刷新并保留草稿', continue: '继续编辑',
  newName: '新人设', untitled: '未命名人设', useDefault: '使用全局默认',
  deleteTitle: '删除人设「{name}」？', removePersona: '删除人设', deleteA11y: '删除人设{name}',
  deleteUsed: '保存后生效。关联的 {count} 个绑定将解除，按剩余绑定优先级回退。',
  deleteUnused: '保存后生效。此人设目前没有关联绑定。',
  invalidBinding: '请输入有效的数字账号或群号', choosePersona: '默认无需额外绑定，请选择一个人设',
  saved: '人设库与绑定已保存，立即热生效', savedToast: '人设库与绑定已保存',
  savedWithDraft: '已保存本次提交，后续编辑仍留在草稿中', saveFailed: '保存失败，草稿已保留',
  saveConflict: '人设库已变更，请刷新并保留草稿后再保存。',
  discardTitle: '放弃人设库和绑定修改？', discardHelp: '默认配置页有独立草稿，不会被这次操作清除。',
  count: '{count} 套人设', accountCount: '{count} 个账号绑定', groupCount: '{count} 个群绑定',
  bindingCount: '{count} 个绑定', pending: '有待保存修改', synced: '已同步', draft: ' · 草稿',
  library: '人设库', bindings: '账号与会话绑定', defaultTab: '默认人设与画像',
  list: '人设列表', search: '搜索人设', defaultHint: '所有人设的字段回退来源',
  noMatches: '没有匹配的人设', noPersonas: '还没有额外人设',
  inheritHelp: '未自定义的字段会继承全局默认。自定义空值会覆盖默认内容。',
  name: '人设名字', nameHint: '给这个角色起个名字', inherit: '恢复继承',
  inherited: '继承全局默认', customize: '自定义', id: '人设标识', uniqueId: '唯一标识',
  idHelp: '修改标识会同步调整本页已有绑定。标识不可为空、重复或使用 default。',
  emptyTitle: '创建一个有自己身份的人设', emptyHint: '只需要填写名字，其余字段可以继承全局默认。',
  priority: '绑定生效顺序', conversation: '群绑定 / 私聊绑定', accountDefault: '账号默认', globalDefault: '全局默认',
  priorityHint: '没有显式会话绑定时使用账号人设。选择“使用全局默认”会解除该级绑定，再按剩余优先级回退。',
  accountsFailed: '账号列表暂时无法加载，可以手动添加账号绑定。',
  accounts: '机器人账号', accountHint: '账号的默认身份', manualAccount: '手动配置的账号',
  running: '运行中', stopped: '已停止', unbind: '解除绑定', noAccounts: '尚未发现账号，可在下面手动添加。',
  accountBinding: '账号{id}绑定人设', newAccount: '机器人 QQ 号', addAccount: '新增绑定的机器人 QQ 号',
  newAccountPersona: '新增账号绑定的人设', addBinding: '添加绑定',
  groups: '群聊绑定', groupHint: '群内优先使用指定人设', group: '群聊',
  groupBinding: '群{id}绑定人设', noGroups: '还没有群绑定，群聊将使用账号默认人设。',
  groupNumber: '群号', addGroup: '新增绑定的群号', newGroupPersona: '新增群绑定的人设',
  direct: '私聊绑定', directHint: '适用于所有私聊', directPreferred: '所有私聊的优先人设',
  directPersona: '所有私聊的人设', directFallback: '显式私聊绑定优先于账号默认；未绑定时每个账号使用自己的默认人设。',
  unknownAccount: '昵称未获取', unknownGroup: '群名未获取',
  nameRequired: '第 {number} 个人设需要填写名字', idRequired: '{name}需要一个非 default 的标识',
  duplicateId: '人设标识 {id} 重复', duplicateName: '人设名字 {name} 重复',
  invalidField: '{persona} · 请检查{field}',
  identity: '身份定位', identityHint: '在聊天中的身份、关系和角色', tone: '语气', toneHint: '例如：熟人、随意、会碎碎念',
  style: '说话风格', interests: '偏好与话题', boundaries: '固定边界', notes: '其他备注',
  moods: '调皮心情时刻', moodHelp: '每条回复按概率着色一次心情；建议概率 0.05～0.2，同群 10 分钟冷却。',
  moodName: '心情名', moodPrompt: '心情提示', probability: '触发概率',
})
const fields = computed<SchemaFieldDefinition[]>(() => [
  {
    field: 'identity',
    label: pageCopy.value.identity,
    component: 'InputTextArea',
    props: { placeholder: pageCopy.value.identityHint }
  },
  {
    field: 'tone',
    label: pageCopy.value.tone,
    component: 'InputTextArea',
    props: { placeholder: pageCopy.value.toneHint }
  },
  { field: 'speechStyle', label: pageCopy.value.style, component: 'GTags' },
  { field: 'preferences', label: pageCopy.value.interests, component: 'GTags' },
  { field: 'boundaries', label: pageCopy.value.boundaries, component: 'GTags' },
  { field: 'notes', label: pageCopy.value.notes, component: 'InputTextArea' },
  {
    field: 'moods',
    label: pageCopy.value.moods,
    component: 'GSubForm',
    help: pageCopy.value.moodHelp,
    subFields: [
      { field: 'name', label: pageCopy.value.moodName, component: 'Input', required: true },
      { field: 'hint', label: pageCopy.value.moodPrompt, component: 'InputTextArea', required: true },
      {
        field: 'probability',
        label: pageCopy.value.probability,
        component: 'InputNumber',
        props: { min: 0.01, max: 1, step: 0.01 }
      }
    ]
  }
])
const blank = (): LibraryState => ({
  personas: [],
  groupBindings: {},
  accountBindings: {},
  privateBinding: ''
})
const draft = ref<LibraryState>(blank()),
  baseline = ref<LibraryState>(blank())
const view = ref<LibraryView | null>(null),
  accounts = ref<Account[]>([])
const loading = ref(true),
  saving = ref(false),
  error = ref(''),
  accountError = ref(false),
  saved = ref(false),
  conflict = ref(false)
const loadFailure = ref<unknown>()
const tab = ref('library'),
  defaultsOpened = ref(false),
  selectedId = ref(''),
  search = ref('')
const accountId = ref(''),
  accountPersona = ref('default'),
  groupId = ref(''),
  groupPersona = ref('default')
const message = useMessage(),
  dialog = useDialog()
const root = ref<HTMLElement | null>(null)
let request: AbortController | undefined,
  saveRequest: AbortController | undefined,
  generation = 0
function payload(state: LibraryState) {
  return { ...state, personas: state.personas.map(({ _clientId, ...persona }) => persona) }
}
function hydrate(next: LibraryView, comparison = baseline.value): LibraryState {
  return {
    personas: next.personas.map(
      (persona) =>
        ({
          ...persona,
          _clientId:
            comparison.personas.find((item) => item.id === persona.id)?._clientId ||
            persona.id ||
            newClientId()
        }) as Persona
    ),
    groupBindings: next.groupBindings || {},
    accountBindings: next.accountBindings || {},
    privateBinding: next.privateBinding || ''
  }
}
const dirty = computed(() => {
  const changedPeople = draft.value.personas.filter(
    (persona) =>
      !equal(
        persona,
        baseline.value.personas.find((item) => item._clientId === persona._clientId)
      )
  ).length
  const removed = baseline.value.personas.filter(
    (persona) => !draft.value.personas.some((item) => item._clientId === persona._clientId)
  ).length
  const changedBindings = ['accountBindings', 'groupBindings'].reduce((count, key) => {
    const a = draft.value[key as 'accountBindings'],
      b = baseline.value[key as 'accountBindings']
    return (
      count +
      [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((id) => a[id] !== b[id]).length
    )
  }, 0)
  return (
    changedPeople +
    removed +
    changedBindings +
    (draft.value.privateBinding !== baseline.value.privateBinding ? 1 : 0)
  )
})
const selected = computed(() =>
  draft.value.personas.find((persona) => persona._clientId === selectedId.value)
)
const filtered = computed(() =>
  draft.value.personas.filter((persona) =>
    `${persona.name} ${persona.identity || ''}`.toLowerCase().includes(search.value.toLowerCase())
  )
)
const options = computed(() => [
  { label: pageCopy.value.useDefault, value: 'default' },
  ...draft.value.personas.map((persona) => ({
    label: persona.name || pageCopy.value.untitled,
    value: persona.id
  }))
])
const accountRows = computed(() =>
  [
    ...new Set([
      ...accounts.value.map((account) => account.qq).filter(Boolean),
      ...Object.keys(draft.value.accountBindings)
    ])
  ].map((qq) => ({ qq, ...accounts.value.find((account) => account.qq === qq) }))
)
const validation = computed(() => {
  const failures: string[] = [],
    ids = new Set<string>(),
    names = new Set<string>()
  draft.value.personas.forEach((persona, index) => {
    if (!persona.name.trim()) failures.push(fmt(pageCopy.value.nameRequired, { number: index + 1 }))
    if (!persona.id.trim() || persona.id === 'default')
      failures.push(fmt(pageCopy.value.idRequired, { name: persona.name || pageCopy.value.title }))
    if (ids.has(persona.id)) failures.push(fmt(pageCopy.value.duplicateId, { id: persona.id }))
    if (names.has(persona.name.trim().toLowerCase())) failures.push(fmt(pageCopy.value.duplicateName, { name: persona.name }))
    ids.add(persona.id)
    names.add(persona.name.trim().toLowerCase())
    for (const field of fields.value) {
      if (persona[field.field] === undefined) continue
      for (const failure of validateField(field, persona[field.field])) {
        failures.push(isEn.value
          ? fmt(pageCopy.value.invalidField, { persona: persona.name, field: field.label })
          : `${persona.name} · ${failure}`)
      }
    }
  })
  return failures
})
useUnsavedGuard(() => dirty.value > 0)
useSchemaSaveShortcut(
  root,
  () =>
    Boolean(
      dirty.value && !saving.value && !loading.value && !conflict.value && !validation.value.length
    ),
  save,
  () => tab.value !== 'default'
)
function ensureSelection() {
  if (!draft.value.personas.some((persona) => persona._clientId === selectedId.value))
    selectedId.value = draft.value.personas[0]?._clientId || ''
}
function mergeRecord(
  fresh: Record<string, any>,
  current: Record<string, any>,
  comparison: Record<string, any>
) {
  const result = clone(fresh)
  for (const key of new Set([...Object.keys(current), ...Object.keys(comparison)])) {
    if (equal(current[key], comparison[key])) continue
    if (key in current) result[key] = clone(current[key])
    else delete result[key]
  }
  return result
}
function applyView(next: LibraryView, preserve: boolean, comparison = baseline.value) {
  const fresh = hydrate(next, comparison)
  if (preserve) {
    const current = draft.value
    const people = current.personas.flatMap((persona) => {
      const previous = comparison.personas.find((item) => item._clientId === persona._clientId)
      const server = fresh.personas.find((item) => item._clientId === persona._clientId)
      if (!previous) return [clone(persona)]
      if (!server) return equal(persona, previous) ? [] : [clone(persona)]
      return [mergeRecord(server, persona, previous) as Persona]
    })
    // Retain server-added entries unless the local draft explicitly deleted them.
    fresh.personas.forEach((persona) => {
      if (
        !comparison.personas.some((item) => item._clientId === persona._clientId) &&
        !people.some((item) => item._clientId === persona._clientId)
      )
        people.push(clone(persona))
    })
    draft.value = {
      personas: people,
      groupBindings: mergeRecord(
        fresh.groupBindings,
        current.groupBindings,
        comparison.groupBindings
      ),
      accountBindings: mergeRecord(
        fresh.accountBindings,
        current.accountBindings,
        comparison.accountBindings
      ),
      privateBinding:
        current.privateBinding !== comparison.privateBinding
          ? current.privateBinding
          : fresh.privateBinding
    }
  } else draft.value = clone(fresh)
  baseline.value = clone(fresh)
  view.value = next
  ensureSelection()
}
async function load(preserve = false) {
  const seq = ++generation
  request?.abort()
  request = new AbortController()
  loading.value = true
  error.value = ''
  loadFailure.value = undefined
  try {
    const next = await api<LibraryView>('/api/persona/library', { signal: request.signal })
    if (seq !== generation) return
    if (next.mode === 'standalone') { view.value = next; return }
    applyView(next, preserve)
    conflict.value = false
    try {
      const nextAccounts = await api<{ accounts: Account[] }>('/api/persona/accounts', { signal: request.signal })
      if (seq !== generation) return
      accounts.value = nextAccounts.accounts || []
      accountError.value = false
    } catch (cause: any) {
      if (cause.name !== 'AbortError' && seq === generation) accountError.value = true
    }
  } catch (cause: any) {
    if (cause.name !== 'AbortError' && seq === generation) {
      loadFailure.value = cause
      error.value = cause.message || pageCopy.value.loadFailed
    }
  } finally { if (seq === generation) loading.value = false }
}
function refresh() {
  if (!dirty.value) {
    void load()
    return
  }
  dialog.warning({
    title: pageCopy.value.refreshTitle,
    content: pageCopy.value.refreshHelp,
    positiveText: pageCopy.value.refreshDraft,
    negativeText: pageCopy.value.continue,
    onPositiveClick: () => load(true)
  })
}
function switchTab(value: string) {
  tab.value = value
  if (value === 'default') defaultsOpened.value = true
}
function addPersona() {
  const id = `persona-${newClientId()}`
  draft.value.personas.push({ id, _clientId: id, name: pageCopy.value.newName })
  selectedId.value = id
  search.value = ''
  tab.value = 'library'
}
function bindingCount(id: string) {
  return (
    Object.values(draft.value.groupBindings).filter((value) => value === id).length +
    Object.values(draft.value.accountBindings).filter((value) => value === id).length +
    (draft.value.privateBinding === id ? 1 : 0)
  )
}
function deletePersona(persona: Persona) {
  const count = bindingCount(persona.id)
  dialog.warning({
    title: fmt(pageCopy.value.deleteTitle, { name: persona.name }),
    content: count ? fmt(pageCopy.value.deleteUsed, { count: formatCount(count) }) : pageCopy.value.deleteUnused,
    positiveText: pageCopy.value.removePersona,
    negativeText: s.value.common.cancel,
    onPositiveClick: () => {
      draft.value.personas = draft.value.personas.filter(
        (item) => item._clientId !== persona._clientId
      )
      for (const bindings of [draft.value.groupBindings, draft.value.accountBindings])
        for (const key of Object.keys(bindings))
          if (bindings[key] === persona.id) delete bindings[key]
      if (draft.value.privateBinding === persona.id) draft.value.privateBinding = ''
      ensureSelection()
    }
  })
}
function renameId(persona: Persona, value: string) {
  const previous = persona.id
  persona.id = value
  for (const bindings of [draft.value.groupBindings, draft.value.accountBindings])
    for (const key of Object.keys(bindings)) if (bindings[key] === previous) bindings[key] = value
  if (draft.value.privateBinding === previous) draft.value.privateBinding = value
}
function inherit(persona: Persona, field: string) {
  delete persona[field]
}
function customize(persona: Persona, field: SchemaFieldDefinition) {
  persona[field.field] = defaultValue(field.component)
}
function setBinding(kind: 'accountBindings' | 'groupBindings', id: string, value: string | null) {
  if (!value || value === 'default') delete draft.value[kind][id]
  else draft.value[kind][id] = value
}
function identityName(kind: 'bot' | 'group', id: string, name?: string) {
  const resolved = entityName(kind, id, name)
  if (isEn.value) {
    if (resolved === '昵称未获取') return pageCopy.value.unknownAccount
    if (resolved === '群名未获取') return pageCopy.value.unknownGroup
  }
  return resolved
}
function addBinding(kind: 'accountBindings' | 'groupBindings') {
  const id = (kind === 'accountBindings' ? accountId.value : groupId.value).trim()
  const value = kind === 'accountBindings' ? accountPersona.value : groupPersona.value
  if (!/^\d+$/.test(id)) {
    message.warning(pageCopy.value.invalidBinding)
    return
  }
  if (value === 'default') {
    message.warning(pageCopy.value.choosePersona)
    return
  }
  setBinding(kind, id, value)
  if (kind === 'accountBindings') accountId.value = ''
  else groupId.value = ''
}
async function save() {
  if (!dirty.value || saving.value || conflict.value || loading.value) return
  if (validation.value.length) {
    message.error(validation.value[0])
    return
  }
  const snapshot = clone(draft.value)
  saving.value = true
  error.value = ''
  loadFailure.value = undefined
  saveRequest = new AbortController()
  try {
    await api('/api/persona/library', {
      method: 'PUT',
      body: JSON.stringify({ ...payload(snapshot), revision: view.value?.revision }),
      signal: saveRequest.signal
    })
    const next = await api<LibraryView>('/api/persona/library', { signal: saveRequest.signal })
    applyView(next, true, snapshot)
    conflict.value = false
    saved.value = true
    message.success(dirty.value ? pageCopy.value.savedWithDraft : pageCopy.value.savedToast)
  } catch (cause: any) {
    if (cause.name !== 'AbortError') {
      conflict.value = cause.status === 409
      loadFailure.value = cause
      error.value = cause.message || pageCopy.value.saveFailed
    }
  } finally {
    saving.value = false
  }
}
function discard() {
  dialog.warning({
    title: pageCopy.value.discardTitle,
    content: pageCopy.value.discardHelp,
    positiveText: s.value.common.discard,
    negativeText: pageCopy.value.continue,
    onPositiveClick: () => {
      draft.value = clone(baseline.value)
      error.value = ''
      loadFailure.value = undefined
      saved.value = false
      ensureSelection()
    }
  })
}
onMounted(() => load())
onBeforeUnmount(() => {
  generation++
  request?.abort()
  saveRequest?.abort()
})
</script>

<template>
  <div ref="root" class="page-stack persona-page">
    <PageHeader
      :title="pageCopy.title"
      :description="view?.mode === 'standalone' ? pageCopy.standaloneDescription : pageCopy.legacyDescription"
      :eyebrow="pageCopy.category"
      ><template #actions
        ><NButton v-if="view && view.mode !== 'standalone'" secondary :disabled="loading || saving" @click="refresh">{{ pageCopy.refresh }}</NButton
        ><NButton v-if="view && view.mode !== 'standalone'" type="primary" @click="addPersona"
          ><template #icon><Plus :size="16" /></template>{{ pageCopy.add }}</NButton
        ></template
      ></PageHeader
    >
    <StandalonePersonaConfig v-if="view?.mode === 'standalone'" :initial="view as unknown as StandaloneLibraryView" :initial-persona-id="props.initialPersonaId" />
    <div v-else-if="isEn && !view && loading" class="page-loading" aria-busy="true" :aria-label="s.common.loading">
      <NSkeleton text :repeat="2" /><NSkeleton height="160px" :sharp="false" />
    </div>
    <NAlert v-else-if="isEn && !view && loadFailure" type="error" :title="pageCopy.loadFailed">
      <p>{{ publicError(locale, loadFailure) }}</p>
      <NButton size="small" @click="load()">{{ s.common.retry }}</NButton>
    </NAlert>
    <PageState v-else :loading="loading && !view" :error="!view ? error : ''" @retry="load()">
      <template v-if="view">
        <div class="panel persona-summary">
          <div>
            <strong>{{ fmt(pageCopy.count, { count: formatCount(draft.personas.length) }) }}</strong
            ><span
              >{{ fmt(pageCopy.accountCount, { count: formatCount(Object.keys(draft.accountBindings).length) }) }} ·
              {{ fmt(pageCopy.groupCount, { count: formatCount(Object.keys(draft.groupBindings).length) }) }}</span
            >
          </div>
          <NTag :type="dirty ? 'warning' : 'success'" size="small" :bordered="false">{{
            dirty ? pageCopy.pending : pageCopy.synced
          }}</NTag>
        </div>
        <NTabs :value="tab" type="line" size="small" @update:value="switchTab"
          ><NTab name="library">{{ pageCopy.library }}</NTab><NTab name="bindings">{{ pageCopy.bindings }}</NTab
          ><NTab name="default">{{ pageCopy.defaultTab }}</NTab></NTabs
        >
        <NAlert v-if="error" :type="conflict ? 'warning' : 'error'" :show-icon="false"
          >{{ isEn ? conflict ? pageCopy.saveConflict : publicError(locale, loadFailure) : error }}
          <div v-if="conflict" class="conflict-actions">
            <NButton size="small" @click="load(true)">{{ pageCopy.refreshDraft }}</NButton>
          </div></NAlert
        >
        <div v-show="tab === 'library'" class="persona-workspace">
          <aside class="persona-list panel" :aria-label="pageCopy.list">
            <NInput
              v-model:value="search"
              :placeholder="pageCopy.search"
              clearable
              :input-props="{ 'aria-label': pageCopy.search }"
            /><button
              class="persona-option default-persona"
              type="button"
              @click="switchTab('default')"
            >
              <span class="persona-avatar"><UserRound :size="18" /></span
              ><span
                ><strong>{{ view.basePersona?.name || s.settings.globalDefaultPersona }}</strong
                ><small>{{ pageCopy.defaultHint }}</small></span
              ></button
            ><button
              v-for="persona in filtered"
              :key="persona._clientId"
              class="persona-option"
              :class="{ selected: selectedId === persona._clientId }"
              type="button"
              :aria-pressed="selectedId === persona._clientId"
              @click="selectedId = persona._clientId"
            >
              <span class="persona-avatar">{{ persona.name?.slice(0, 1) || '?' }}</span
              ><span
                ><strong>{{ persona.name || pageCopy.untitled }}</strong
                ><small
                  >{{ fmt(pageCopy.bindingCount, { count: formatCount(bindingCount(persona.id)) }) }}{{
                    !equal(
                      persona,
                      baseline.personas.find((item) => item._clientId === persona._clientId)
                    )
                      ? pageCopy.draft
                      : ''
                  }}</small
                ></span
              >
            </button>
            <p v-if="!filtered.length" class="list-empty">
              {{ draft.personas.length ? pageCopy.noMatches : pageCopy.noPersonas }}
            </p>
          </aside>
          <section v-if="selected" class="panel persona-editor">
            <div class="panel-heading">
              <div>
                <h2>{{ selected.name || pageCopy.untitled }}</h2>
                <p>{{ pageCopy.inheritHelp }}</p>
              </div>
              <NButton
                quaternary
                size="small"
                type="error"
                :aria-label="fmt(pageCopy.deleteA11y, { name: selected.name })"
                @click="deletePersona(selected)"
                ><template #icon><Trash2 :size="16" /></template>{{ s.common.delete }}</NButton
              >
            </div>
            <div class="form-field name-field">
              <label :for="`persona-${selected._clientId}-name`">{{ pageCopy.name }}</label
              ><NInput
                v-model:value="selected.name"
                :input-props="{ id: `persona-${selected._clientId}-name` }"
                :placeholder="pageCopy.nameHint"
              />
            </div>
            <div class="field-grid persona-fields">
              <div
                v-for="field in fields"
                :key="field.field"
                class="persona-field"
                :class="{ 'full-field': ['InputTextArea', 'GSubForm'].includes(field.component) }"
              >
                <div class="inherit-action">
                  <NButton
                    v-if="selected[field.field] !== undefined"
                    text
                    size="tiny"
                    @click="inherit(selected, field.field)"
                    >{{ pageCopy.inherit }}</NButton
                  >
                </div>
                <SchemaField
                  v-if="selected[field.field] !== undefined"
                  :field="{ ...field, field: `${selected._clientId}-${field.field}` }"
                  :model-value="selected[field.field]"
                  @update:model-value="
                    (value) => {
                      if (selected) selected[field.field] = value
                    }
                  "
                />
                <div v-else class="inherited-field">
                  <label>{{ field.label }}</label>
                  <div>
                    <span>{{ pageCopy.inherited }}</span
                    ><NButton text size="small" @click="customize(selected, field)">{{ pageCopy.customize }}</NButton>
                  </div>
                </div>
              </div>
            </div>
            <NCollapse class="id-settings"
              ><NCollapseItem :title="pageCopy.id" name="id"
                ><div class="form-field">
                  <label :for="`persona-${selected._clientId}-id`">{{ pageCopy.uniqueId }}</label
                  ><NInput
                    :value="selected.id"
                    :input-props="{ id: `persona-${selected._clientId}-id` }"
                    @update:value="
                      (value) => {
                        if (selected) renameId(selected, value)
                      }
                    "
                  /><span class="field-help"
                    >{{ pageCopy.idHelp }}</span
                  >
                </div></NCollapseItem
              ></NCollapse
            >
          </section>
          <section v-else class="panel persona-empty">
            <UserRound :size="30" />
            <h2>{{ pageCopy.emptyTitle }}</h2>
            <p>{{ pageCopy.emptyHint }}</p>
            <NButton secondary @click="addPersona">{{ pageCopy.add }}</NButton>
          </section>
        </div>
        <div v-show="tab === 'bindings'" class="page-stack bindings-page">
          <div class="binding-priority panel">
            <h2>{{ pageCopy.priority }}</h2>
            <div>
              <span>{{ pageCopy.conversation }}</span><span class="priority-arrow" aria-hidden="true">→</span
              ><span>{{ pageCopy.accountDefault }}</span><span class="priority-arrow" aria-hidden="true">→</span><span>{{ pageCopy.globalDefault }}</span>
            </div>
            <p>
              {{ pageCopy.priorityHint }}
            </p>
          </div>
          <NAlert v-if="accountError" type="warning" :show-icon="false">{{ pageCopy.accountsFailed }}</NAlert>
          <section class="panel binding-panel">
            <div class="panel-heading">
              <h2>{{ pageCopy.accounts }}</h2>
              <span class="muted">{{ pageCopy.accountHint }}</span>
            </div>
            <div v-for="account in accountRows" :key="account.qq" class="binding-row">
              <div>
                <strong
                  ><IdentityLabel kind="bot" :id="account.qq" :name="identityName('bot', account.qq, account.nickname)" /></strong
                ><small
                  >{{ account.container || pageCopy.manualAccount
                  }}<span v-if="account.running !== undefined">
                    · {{ account.running ? pageCopy.running : pageCopy.stopped }}</span
                  ></small
                >
              </div>
              <NSelect
                :value="draft.accountBindings[account.qq] || 'default'"
                :options="options"
                :aria-label="fmt(pageCopy.accountBinding, { id: `${account.qq} · ${identityName('bot', account.qq, account.nickname)}` })"
                @update:value="(value) => setBinding('accountBindings', account.qq, value)"
              /><NButton
                quaternary
                size="small"
                :disabled="!draft.accountBindings[account.qq]"
                @click="delete draft.accountBindings[account.qq]"
                >{{ pageCopy.unbind }}</NButton
              >
            </div>
            <p v-if="!accountRows.length" class="muted">{{ pageCopy.noAccounts }}</p>
            <div class="add-binding">
              <div class="binding-input">
                <NInput
                  v-model:value="accountId"
                  :placeholder="pageCopy.newAccount"
                  :input-props="{ 'aria-label': pageCopy.addAccount }"
                /><IdentityLabel v-if="accountId.trim()" kind="bot" :id="accountId.trim()" :name="identityName('bot', accountId.trim())" />
              </div>
              <NSelect
                v-model:value="accountPersona"
                :options="options"
                :aria-label="pageCopy.newAccountPersona"
              /><NButton secondary @click="addBinding('accountBindings')">{{ pageCopy.addBinding }}</NButton>
            </div>
          </section>
          <section class="panel binding-panel">
            <div class="panel-heading">
              <h2>{{ pageCopy.groups }}</h2>
              <span class="muted">{{ pageCopy.groupHint }}</span>
            </div>
            <div v-for="(value, id) in draft.groupBindings" :key="id" class="binding-row">
              <div>
                <strong><IdentityLabel kind="group" :id="String(id)" :name="identityName('group', String(id))" /></strong><small>{{ pageCopy.group }}</small>
              </div>
              <NSelect
                :value="value"
                :options="options"
                :aria-label="fmt(pageCopy.groupBinding, { id: `${id} · ${identityName('group', String(id))}` })"
                @update:value="(next) => setBinding('groupBindings', String(id), next)"
              /><NButton quaternary size="small" @click="delete draft.groupBindings[id]"
                >{{ pageCopy.unbind }}</NButton
              >
            </div>
            <p v-if="!Object.keys(draft.groupBindings).length" class="muted">
              {{ pageCopy.noGroups }}
            </p>
            <div class="add-binding">
              <div class="binding-input">
                <NInput
                  v-model:value="groupId"
                  :placeholder="pageCopy.groupNumber"
                  :input-props="{ 'aria-label': pageCopy.addGroup }"
                /><IdentityLabel v-if="groupId.trim()" kind="group" :id="groupId.trim()" :name="identityName('group', groupId.trim())" />
              </div>
              <NSelect
                v-model:value="groupPersona"
                :options="options"
                :aria-label="pageCopy.newGroupPersona"
              /><NButton secondary @click="addBinding('groupBindings')">{{ pageCopy.addBinding }}</NButton>
            </div>
          </section>
          <section class="panel binding-panel">
            <div class="panel-heading">
              <h2>{{ pageCopy.direct }}</h2>
              <span class="muted">{{ pageCopy.directHint }}</span>
            </div>
            <div class="form-field private-binding">
              <label>{{ pageCopy.directPreferred }}</label
              ><NSelect
                :value="draft.privateBinding || 'default'"
                :options="options"
                :aria-label="pageCopy.directPersona"
                @update:value="(value) => (draft.privateBinding = value === 'default' ? '' : value)"
              />
              <p class="field-help">
                {{ pageCopy.directFallback }}
              </p>
            </div>
          </section>
        </div>
        <div v-show="tab === 'default'">
          <SchemaPage v-if="defaultsOpened" kind="persona" embedded />
        </div>
        <p
          v-if="tab !== 'default' && dirty && validation.length"
          class="validation-note"
          role="status"
        >
          {{ validation[0] }}
        </p>
        <SaveBar
          v-if="tab !== 'default'"
          :dirty="dirty"
          :saving="saving"
          :disabled="!dirty || validation.length > 0 || conflict || loading"
          :saved="saved ? pageCopy.saved : undefined"
          @save="save"
          @discard="discard"
        />
      </template>
    </PageState>
  </div>
</template>

<style scoped>
.persona-page {
  max-width: 1180px;
}
.persona-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 22px;
}
.persona-summary > div {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.persona-summary strong {
  font-size: 14px;
}
.persona-summary span {
  color: var(--c-muted);
  font-size: 12px;
}
.persona-workspace {
  display: grid;
  grid-template-columns: 238px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.persona-list {
  padding: 14px;
  display: grid;
  gap: 8px;
}
.persona-option {
  width: 100%;
  border: 1px solid transparent;
  background: transparent;
  padding: 12px 9px;
  border-radius: 8px;
  color: inherit;
  display: flex;
  align-items: center;
  gap: 11px;
  cursor: pointer;
  text-align: left;
}
.persona-option:hover {
  background: rgba(100, 160, 220, 0.045);
}
.persona-option.selected {
  background: rgba(88, 150, 218, 0.09);
  border-color: rgba(95, 160, 229, 0.22);
}
.persona-option:focus-visible {
  outline: 2px solid var(--c-accent);
  outline-offset: 2px;
}
.persona-avatar {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  background: rgba(95, 160, 229, 0.08);
  color: var(--c-accent);
  border-radius: 9px;
  flex-shrink: 0;
  font-size: 13px;
}
.persona-option > span:last-child {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.persona-option strong {
  font-size: 12px;
  font-weight: 550;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.persona-option small {
  font-size: 10px;
  color: var(--c-muted);
}
.default-persona {
  border-bottom: 1px solid var(--c-border);
  margin-bottom: 2px;
}
.list-empty {
  text-align: center;
  font-size: 12px;
  color: var(--c-muted);
  padding: 8px 0;
}
.persona-editor {
  padding: 24px;
  min-width: 0;
}
.persona-editor .panel-heading {
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 23px;
}
.panel-heading h2 {
  font-size: 15px;
  margin: 0;
}
.persona-editor .panel-heading p {
  color: var(--c-muted);
  font-size: 11px;
  line-height: 1.7;
  max-width: 420px;
  margin: 8px 0 0;
}
.name-field {
  max-width: 400px;
  margin-bottom: 23px;
}
.persona-fields {
  gap: 24px;
}
.persona-field {
  position: relative;
  min-width: 0;
}
.full-field {
  grid-column: 1 / -1;
}
.inherit-action {
  text-align: right;
  position: absolute;
  right: 0;
  top: -2px;
  font-size: 11px;
  z-index: 1;
}
.persona-field :deep(.field-label) {
  padding-right: 74px;
}
.inherited-field {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.inherited-field label {
  font-size: 13px;
  font-weight: 550;
}
.inherited-field > div {
  background: rgba(255, 255, 255, 0.015);
  border: 1px dashed var(--c-border);
  border-radius: 8px;
  padding: 9px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.inherited-field span {
  font-size: 12px;
  color: var(--c-muted);
}
.id-settings {
  margin-top: 26px;
  border-top: 1px solid var(--c-border);
  padding-top: 17px;
}
.persona-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 60px 20px;
  gap: 12px;
  color: var(--c-accent);
}
.persona-empty h2 {
  font-size: 16px;
  color: var(--c-text);
  margin: 8px 0 0;
}
.persona-empty p {
  font-size: 12px;
  color: var(--c-muted);
  max-width: 300px;
  line-height: 1.8;
  margin: 0 0 10px;
}
.binding-priority {
  padding: 22px;
}
.binding-priority h2 {
  font-size: 14px;
  margin: 0 0 16px;
}
.binding-priority > div {
  display: flex;
  align-items: center;
  gap: 13px;
  flex-wrap: wrap;
  font-size: 13px;
}
.priority-arrow {
  color: var(--c-accent);
}
.binding-priority p {
  color: var(--c-muted);
  font-size: 12px;
  line-height: 1.8;
  margin: 14px 0 0;
}
.binding-panel {
  padding: 24px;
}
.binding-panel .panel-heading {
  margin-bottom: 20px;
}
.binding-panel .muted {
  font-size: 11px;
}
.binding-row {
  display: grid;
  grid-template-columns: minmax(140px, 1fr) minmax(160px, 1.3fr) auto;
  align-items: center;
  gap: 16px;
  padding: 13px 0;
  border-bottom: 1px solid var(--c-border);
}
.binding-row > div:first-child {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.binding-row strong {
  font-size: 13px;
}
.binding-row small {
  color: var(--c-muted);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.binding-input {
  display: grid;
  gap: 6px;
  min-width: 0;
  align-content: start;
}
.add-binding {
  display: grid;
  grid-template-columns: 1fr 1.3fr auto;
  gap: 12px;
  padding-top: 20px;
}
.private-binding {
  max-width: 480px;
}
.private-binding p {
  margin: 0;
}
.validation-note {
  font-size: 12px;
  color: var(--c-danger);
  margin: 0;
}
.conflict-actions {
  margin-top: 12px;
}
@media (max-width: 1024px) {
  .persona-workspace {
    grid-template-columns: 200px minmax(0, 1fr);
    gap: 15px;
  }
  .persona-editor {
    padding: 20px;
  }
}
@media (max-width: 736px) {
  .persona-workspace {
    grid-template-columns: 1fr;
  }
  .persona-list {
    display: flex;
    flex-wrap: wrap;
  }
  .persona-list :deep(.n-input) {
    flex-basis: 100%;
  }
  .persona-option {
    flex: 1 1 180px;
  }
  .default-persona {
    border-bottom: 0;
  }
  .persona-editor {
    padding: 18px 16px;
  }
  .persona-summary {
    padding: 16px;
  }
  .binding-panel,
  .binding-priority {
    padding: 18px 16px;
  }
  .binding-row {
    grid-template-columns: 1fr auto;
    gap: 12px;
  }
  .binding-row :deep(.n-select) {
    grid-row: 2;
    grid-column: 1 / -1;
  }
  .binding-input {
    display: grid;
    gap: 6px;
    min-width: 0;
    align-content: start;
  }
  .add-binding {
    grid-template-columns: 1fr;
  }
  .persona-empty {
    padding: 35px 16px;
  }
}
</style>
