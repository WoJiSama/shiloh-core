<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { fetchJarvisSessions } from '../lib/jarvisApi'
import {
  NAlert,
  NButton,
  NEmpty,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpin,
  NTag,
  useMessage
} from 'naive-ui'
import { Search } from 'lucide-vue-next'
import {
  backfillJarvisMemoryEmbeddings,
  changeJarvisMemoryStatus,
  consolidateJarvisMemories,
  deleteJarvisMemory,
  fetchJarvisMemories,
  fetchMemoryWorkspaceSessions,
  updateJarvisMemory,
  type MemoryStatus,
  type JarvisMemoryDto
} from '../lib/memoryApi'
import { ApiError } from '../lib/api'
import { errorText, useOpsResource } from '../lib/operations'

const kindLabels: Record<JarvisMemoryDto['kind'], string> = {
  person_fact: '人物事实',
  preference: '偏好',
  relationship: '关系',
  episode: '经历',
  knowledge: '知识',
  self_note: '自我笔记',
  cognition_node: '认知节点',
  semantic_chunk: '语义片段'
}
const filterKinds = [
  'person_fact',
  'preference',
  'relationship',
  'episode',
  'knowledge',
  'self_note',
  'cognition_node',
  'semantic_chunk'
] as const
const kindOptions = [
  { value: '', label: '全部' },
  ...filterKinds.map((value) => ({ value, label: kindLabels[value] }))
]
const trustDomainOptions = [
  { value: 'owner', label: '本人私域记忆' },
  { value: 'public', label: '公开群聊' }
]
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

interface MemoryEditor {
  id: string
  content: string
  tags: string
  importance: number | null
}

const toast = useMessage()
const route = useRoute()
const router = useRouter()
const focusedId = computed(() => typeof route.query.id === 'string' && route.query.id.trim() ? route.query.id : undefined)
const sessionId = ref('')
const status = ref<MemoryStatus>('active')
const statusOptions = [
  { value: 'active', label: '活跃' },
  { value: 'archived', label: '已归档' },
  { value: 'superseded', label: '已替换' }
]
const offset = ref(0)
const confirmBackfill = ref(false)
const sessionOptions = ref([{ value: '', label: '全部会话' }, { value: 'default', label: 'Web 默认会话' }])
const sessionCursor = ref<string | null>()
let workspaceLoaded = false
const sessionsLoading = ref(false)
const sessionController = new AbortController()
let backfillController: AbortController | undefined

function addSession(value: string, label: string) {
  if (!sessionOptions.value.some(option => option.value === value)) sessionOptions.value.push({ value, label })
}

async function loadSessions() {
  if (sessionsLoading.value || (sessionCursor.value === null && workspaceLoaded)) return
  sessionsLoading.value = true
  const signal = sessionController.signal
  try {
    await Promise.allSettled([
      sessionCursor.value === null ? undefined : fetchJarvisSessions({ signal, cursor: sessionCursor.value }).then(page => {
        for (const session of page.sessions) addSession(session.sessionId, session.title || session.sessionId)
        sessionCursor.value = page.nextCursor ?? null
      }),
      workspaceLoaded ? undefined : fetchMemoryWorkspaceSessions({ signal }).then(workspace => {
        for (const session of workspace.sessions) {
          const role = workspace.roles?.find(item => item.personaId === session.personaId)?.name
          addSession(session.sessionId, role ? `${role} · ${session.title}` : session.title || session.sessionId)
        }
        workspaceLoaded = true
      }).catch(cause => {
        if (cause instanceof ApiError && cause.status === 404) workspaceLoaded = true
      })
    ])
  } finally {
    sessionsLoading.value = false
  }
}
const query = ref('')
const kind = ref('')
const trustDomain = ref<JarvisMemoryDto['trustDomain']>('owner')
const groupScopeId = ref('')
const editor = ref<MemoryEditor>()
const confirmingId = ref<string>()
const consolidation = ref<{ type: 'success' | 'info' | 'error'; text: string }>()
const pending = ref<'save' | 'forget' | 'consolidate' | 'status' | 'backfill'>()
const busy = computed(() => pending.value !== undefined)
let submittedQuery = ''
let submittedGroupScopeId = ''
let leaving = false

const { data, loading, error, reset } = useOpsResource((signal) =>
  fetchJarvisMemories(
    focusedId.value ? { id: focusedId.value } : {
      q: submittedQuery, kind: kind.value, trustDomain: trustDomain.value, status: status.value === 'active' ? undefined : status.value,
      offset: offset.value || undefined,
      scopeId: trustDomain.value === 'public' ? submittedGroupScopeId : undefined,
      sessionId: trustDomain.value === 'owner' ? sessionId.value || undefined : undefined
    },
    { signal }
  )
)
const retrievalLabel = computed(() => {
  if (!data.value?.embeddingConfigured) return 'BM25 关键词检索'
  const model = data.value.embeddingModel
  return model ? `向量混合召回已启用 (${model})` : '向量混合召回已启用'
})

function search() {
  if (busy.value) return
  offset.value = 0
  confirmBackfill.value = false
  submittedQuery = query.value.trim()
  submittedGroupScopeId = groupScopeId.value.trim()
  editor.value = undefined
  confirmingId.value = undefined
  reset()
}

function turnPage(step: number) {
  if (busy.value || loading.value) return
  offset.value = Math.max(0, offset.value + step * (data.value?.limit ?? 50))
  editor.value = undefined
  confirmingId.value = undefined
  reset()
}

function resetAfterRemoval() {
  if (offset.value > 0 && (data.value?.memories.length ?? 0) === 1) {
    offset.value = Math.max(0, offset.value - (data.value?.limit ?? 50))
  }
  reset()
}

function clearFocusedId() {
  const { id: _id, ...rest } = route.query
  void router.replace({ query: rest })
}

watch([kind, trustDomain, status, sessionId, focusedId], search)
onBeforeUnmount(() => {
  leaving = true
  sessionController.abort()
  backfillController?.abort()
})

function edit(item: JarvisMemoryDto) {
  confirmingId.value = undefined
  editor.value = {
    id: item.id,
    content: item.content,
    tags: item.tags.join(', '),
    importance: item.importance
  }
}

function confirmForget(id: string) {
  editor.value = undefined
  confirmingId.value = id
}

function scopeLabel(scopeKind: JarvisMemoryDto['scopeKind'], scopeId: string): string {
  if (scopeId === 'web:default') return 'Web 默认会话'
  if (scopeId.startsWith('web:')) return `Web 会话 ${scopeId.slice(4)}`
  if (scopeKind === 'group') return `群聊 ${scopeId}`
  if (scopeKind === 'private') return `私聊 ${scopeId}`
  if (scopeKind === 'device') return `设备 ${scopeId}`
  return scopeId
}

function sourceLabel(item: JarvisMemoryDto): string {
  const stored = scopeLabel(item.scopeKind, item.scopeId)
  if (!item.sourceScopeKey || item.sourceScopeKey === item.scopeKey) return stored
  const [, , kind, id] = item.sourceScopeKey.split(':')
  const kinds = ['group', 'private', 'device', 'owner', 'channel'] as const
  const scopeKind = kinds.find(candidate => candidate === kind)
  if (!scopeKind || !id) return '来源范围未记录'
  try {
    return scopeLabel(scopeKind, decodeURIComponent(id))
  } catch {
    return '来源范围未记录'
  }
}

function effectLabel(item: Pick<JarvisMemoryDto, 'trustDomain' | 'scopeKind' | 'scopeId' | 'portable'>): string {
  if (item.trustDomain === 'owner') return '主人对话'
  const scope = scopeLabel(item.scopeKind, item.scopeId)
  return item.portable ? `${scope}、主人对话及允许跨群召回的公开会话` : `${scope}及主人对话`
}

async function saveEdit(item: JarvisMemoryDto) {
  const form = editor.value
  if (busy.value || form?.id !== item.id || !form.content.trim() || form.importance === null) return
  pending.value = 'save'
  try {
    const tags =
      form.tags === item.tags.join(', ')
        ? undefined
        : form.tags
            .split(/[,，]/u)
            .map((tag) => tag.trim())
            .filter(Boolean)
    const { memory } = await updateJarvisMemory(form.id, {
      content: form.content,
      tags,
      importance: form.importance
    })
    if (leaving) return
    editor.value = undefined
    toast.success(`记忆已更新。${effectLabel(memory)}后续召回时将使用新内容。`)
    reset()
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    pending.value = undefined
  }
}

async function forget(item: JarvisMemoryDto) {
  if (busy.value || confirmingId.value !== item.id) return
  pending.value = 'forget'
  try {
    const { scope } = await deleteJarvisMemory(item.id)
    if (leaving) return
    confirmingId.value = undefined
    toast.success(`记忆已遗忘。${effectLabel(scope ?? item)}后续召回时将跳过此条记忆。`)
    resetAfterRemoval()
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    pending.value = undefined
  }
}

async function consolidate() {
  if (trustDomain.value !== 'owner' || busy.value || editor.value || confirmingId.value) return
  pending.value = 'consolidate'
  consolidation.value = undefined
  try {
    const selected = sessionId.value || 'default'
    const label = sessionOptions.value.find(option => option.value === selected)?.label ?? selected
    const { results } = await consolidateJarvisMemories({ sessionId: selected, force: true })
    if (leaving) return
    const result = results[0]
    if (!result) {
      consolidation.value = { type: 'info', text: `${label}暂无可整理的消息。` }
    } else if (result.skippedReason) {
      const reason = result.skippedReason === 'no_session' ? '暂无会话消息' : '暂无需要更新的消息'
      consolidation.value = { type: 'info', text: `${label}${reason}，本次处理 0 条消息。` }
    } else {
      const summary = result.summaryUpdated ? '摘要已更新' : '摘要维持现状'
      consolidation.value = { type: 'success',
        text: `${label}已处理 ${result.processedMessages} 条消息，提取 ${result.extractedMemories} 条记忆，${summary}。` }
    }
    reset()
  } catch (cause) {
    if (!leaving) {
      const detail = cause instanceof ApiError && cause.status === 503
        ? '记忆整理服务当前不可用。' : '请稍后重试。'
      consolidation.value = { type: 'error', text: `会话整理失败。${detail}` }
    }
  } finally {
    pending.value = undefined
  }
}
async function changeStatus(item: JarvisMemoryDto) {
  if (busy.value || (item.status !== 'active' && item.status !== 'archived')) return
  pending.value = 'status'
  try {
    const status = item.status === 'active' ? 'archived' : 'active'
    await changeJarvisMemoryStatus(item.id, { status, expectedVersion: item.version })
    if (!leaving) {
      toast.success(status === 'archived' ? '记忆已归档。' : '记忆已恢复。')
      resetAfterRemoval()
    }
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    pending.value = undefined
  }
}

async function backfill() {
  if (!confirmBackfill.value || busy.value || !data.value?.health?.canBackfill) return
  pending.value = 'backfill'
  backfillController = new AbortController()
  try {
    const result = await backfillJarvisMemoryEmbeddings(
      { confirmed: true, sessionId: sessionId.value || undefined },
      { signal: backfillController.signal }
    )
    if (!leaving) {
      toast.success(`已为 ${result.embedded} / ${result.attempted} 条记忆补齐向量。`)
      reset()
    }
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    confirmBackfill.value = false
    pending.value = undefined
    backfillController = undefined
  }
}
</script>

<template>
  <div class="memory-panel">
    <div v-if="focusedId" class="memory-toolbar">
      <NButton size="small" secondary @click="clearFocusedId">查看全部记忆</NButton>
    </div>
    <div v-else class="memory-controls">
      <form class="memory-search" role="search" @submit.prevent="search">
        <NInput
          v-model:value="query"
          placeholder="搜索长期记忆（支持关键词/语义向量）"
          :input-props="{ 'aria-label': '搜索长期记忆' }"
          :disabled="busy"
          clearable
        >
          <template #prefix><Search :size="15" aria-hidden="true" /></template>
        </NInput>
        <NButton attr-type="submit" type="primary" secondary :loading="loading" :disabled="busy"
          >搜索</NButton
        >
      </form>

      <div class="memory-filters">
        <NSelect
          v-model:value="trustDomain"
          :options="trustDomainOptions"
          :disabled="busy"
          aria-label="记忆信任域"
        />
        <NSelect
          v-model:value="kind"
          :options="kindOptions"
          :disabled="busy"
          aria-label="记忆类型"
        />
        <NSelect v-model:value="status" :options="statusOptions" :disabled="busy" aria-label="记忆状态" />
        <NSelect v-if="trustDomain === 'owner'" v-model:value="sessionId" :options="sessionOptions"
          :loading="sessionsLoading" :disabled="busy" aria-label="Web 会话" @update:show="(show) => show && loadSessions()" />
      </div>
      <NButton v-if="trustDomain === 'owner' && sessionCursor" size="small" secondary
        :loading="sessionsLoading" :disabled="busy" @click="loadSessions">加载更多会话</NButton>
      <form v-if="trustDomain === 'public'" class="memory-search" @submit.prevent="search">
        <NInput
          v-model:value="groupScopeId"
          placeholder="全部公开群聊"
          :input-props="{ 'aria-label': '群聊范围标识', maxlength: 160 }"
          :disabled="busy"
          clearable
        />
        <NButton attr-type="submit" :disabled="busy">按群聊范围筛选</NButton>
      </form>
    </div>

    <div v-if="!focusedId" class="memory-toolbar">
      <NTag
        v-if="data"
        class="retrieval-status"
        size="small"
        :type="data.embeddingConfigured ? 'success' : 'info'"
      >
        {{ retrievalLabel }}
      </NTag>
      <NButton
        v-if="trustDomain === 'owner'"
        size="small"
        secondary
        :loading="pending === 'consolidate'"
        :disabled="busy || Boolean(editor || confirmingId)"
        @click="consolidate"
      >
        {{ sessionId ? '整理所选 Web 会话' : '整理 Web 默认会话' }}
      </NButton>
      <small v-else class="muted">记忆整理适用于 Web 默认会话及其他 Web 会话。</small>
    </div>
    <div v-if="data?.health && !focusedId" class="memory-toolbar">
      <small class="muted">
        {{ data.health.active }} 条活跃记忆 · {{ data.health.missingEmbeddings }} 条缺向量
        <span v-if="data.health.peakScopeEntries != null" class="memory-quota">
          <meter :value="data.health.peakScopeEntries" :max="data.health.softQuota"
            :high="data.health.softQuota * 0.9" :optimum="0" aria-label="单个范围最高使用量" />
          单个范围最高 {{ data.health.peakScopeEntries }} / {{ data.health.softQuota }} 条
        </span>
      </small>
      <NButton v-if="data.health.canBackfill && data.health.missingEmbeddings && !confirmBackfill" size="small" secondary
        :disabled="busy" @click="confirmBackfill = true">补齐向量</NButton>
    </div>
    <NAlert v-if="confirmBackfill" type="warning" title="确认补齐向量">
      本次最多向已配置的向量服务发送 20 条缺少向量的记忆正文。
      <div class="memory-actions">
        <NButton size="small" type="primary" :loading="pending === 'backfill'" :disabled="busy" @click="backfill">确认补齐</NButton>
        <NButton size="small" secondary :disabled="busy" @click="confirmBackfill = false">取消</NButton>
      </div>
    </NAlert>
    <NAlert v-if="consolidation && trustDomain === 'owner'" :type="consolidation.type" role="status">
      {{ consolidation.text }}
    </NAlert>

    <NSpin v-if="loading" class="memory-state" size="small" aria-label="正在读取长期记忆" />
    <NAlert v-else-if="error" type="error">{{ error }}</NAlert>
    <NEmpty v-else-if="!data?.memories.length" class="memory-state" description="暂无长期记忆" />

    <div v-if="data?.memories.length" class="memory-list">
      <article v-for="item in data.memories" :key="item.id" class="memory-card" :aria-current="focusedId === item.id || undefined">
        <header class="memory-meta">
          <NTag size="small" :bordered="false">{{ kindLabels[item.kind] }}</NTag>
          <NTag size="small" :type="item.trustDomain === 'owner' ? 'info' : 'default'">
            {{ item.trustDomain === 'owner' ? '本人私域' : '群聊' }}
          </NTag>
          <NTag v-if="item.status !== 'active'" size="small">{{ statusOptions.find(option => option.value === item.status)?.label }}</NTag>
          <NTag v-if="item.hasEmbedding" size="small" type="success">已向量化</NTag>
          <small class="muted">重要度 {{ Math.round(item.importance * 100) }}%</small>
          <small class="muted">更新于 {{ timeFormat.format(item.updatedAt) }}</small>
          <small v-if="item.expiresAt != null" class="muted">有效期至 {{ timeFormat.format(item.expiresAt) }}</small>
        </header>
        <dl class="memory-scope muted">
          <div><dt>来源</dt><dd>{{ sourceLabel(item) }}</dd></div>
          <div><dt>生效范围</dt><dd>{{ effectLabel(item) }}</dd></div>
        </dl>

        <form v-if="editor?.id === item.id" class="memory-editor" @submit.prevent="saveEdit(item)">
          <NFormItem label="记忆内容" :show-feedback="false">
            <NInput
              v-model:value="editor.content"
              type="textarea"
              :autosize="{ minRows: 2, maxRows: 6 }"
              :input-props="{ 'aria-label': '记忆内容' }"
              :disabled="busy"
            />
          </NFormItem>
          <NFormItem label="标签（逗号分隔）" :show-feedback="false">
            <NInput
              v-model:value="editor.tags"
              :input-props="{ 'aria-label': '标签（逗号分隔）' }"
              :disabled="busy"
            />
          </NFormItem>
          <NFormItem label="重要度" :show-feedback="false">
            <NInputNumber
              v-model:value="editor.importance"
              :min="0"
              :max="1"
              :step="0.05"
              :input-props="{ 'aria-label': '重要度' }"
              :disabled="busy"
            />
          </NFormItem>
          <div class="memory-actions">
            <NButton
              size="small"
              type="primary"
              attr-type="submit"
              :loading="pending === 'save'"
              :disabled="busy || !editor.content.trim() || editor.importance === null"
              >保存</NButton
            >
            <NButton size="small" secondary :disabled="busy" @click="editor = undefined"
              >取消</NButton
            >
          </div>
        </form>
        <template v-else>
          <p class="memory-text">{{ item.content }}</p>
          <div v-if="item.tags.length" class="memory-tags">
            <NTag v-for="(tag, index) in item.tags" :key="index" size="small" round>{{ tag }}</NTag>
          </div>
          <div v-if="item.status === 'active' || item.status === 'archived'" class="memory-actions">
            <template v-if="confirmingId === item.id">
              <small>遗忘后，{{ effectLabel(item) }}将停止召回这条长期记忆。历史消息仍可查阅。</small>
              <NButton
                size="small"
                type="error"
                :loading="pending === 'forget'"
                :disabled="busy"
                @click="forget(item)"
                >确认遗忘</NButton
              >
              <NButton size="small" secondary :disabled="busy" @click="confirmingId = undefined"
                >取消</NButton
              >
            </template>
            <template v-else>
              <NButton v-if="item.status === 'active'" size="small" secondary :disabled="busy" @click="edit(item)">编辑</NButton>
              <NButton size="small" secondary :loading="pending === 'status'" :disabled="busy || (item.expiresAt != null && item.expiresAt <= Date.now())" @click="changeStatus(item)">
                {{ item.status === 'active' ? '归档' : '恢复' }}
              </NButton>
              <NButton
                size="small"
                type="error"
                quaternary
                :disabled="busy"
                @click="confirmForget(item.id)"
                >遗忘</NButton
              >
            </template>
          </div>
        </template>
      </article>
    </div>
    <div v-if="data?.total && !focusedId" class="memory-toolbar" aria-label="记忆分页">
      <small class="muted">共 {{ data.total }} 条</small>
      <div class="memory-actions">
        <NButton size="small" :disabled="busy || loading || offset === 0" @click="turnPage(-1)">上一页</NButton>
        <NButton size="small" :disabled="busy || loading || offset + (data.limit ?? 50) >= data.total" @click="turnPage(1)">下一页</NButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.memory-panel,
.memory-card,
.memory-editor,
.memory-controls,
.memory-search,
.memory-filters,
.memory-list {
  display: grid;
  min-width: 0;
  gap: var(--sp-3);
}
.memory-panel {
  gap: var(--sp-4);
}
.memory-controls {
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
}
.memory-search {
  grid-template-columns: minmax(0, 1fr) auto;
}
.memory-filters {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.memory-meta,
.memory-tags,
.memory-toolbar,
.memory-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.memory-toolbar {
  justify-content: space-between;
}
.memory-quota {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  margin-inline-start: var(--sp-2);
}
.memory-state {
  justify-self: center;
  margin-block: var(--sp-4);
}
.memory-list {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  align-items: start;
  gap: var(--sp-4);
}
.memory-card {
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-panel);
  overflow-wrap: anywhere;
}
.memory-text {
  margin: 0;
  white-space: pre-wrap;
}
.memory-scope {
  display: grid;
  gap: var(--sp-1);
  margin: 0;
  font-size: 0.8rem;
}
.memory-scope div {
  display: grid;
  grid-template-columns: 5em minmax(0, 1fr);
}
.memory-scope dd {
  margin: 0;
}
.memory-tags .n-tag,
.retrieval-status {
  max-width: 100%;
  height: auto;
  min-height: var(--n-height);
  white-space: normal;
  overflow-wrap: anywhere;
}
@media (max-width: 1024px) {
  .memory-controls {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
