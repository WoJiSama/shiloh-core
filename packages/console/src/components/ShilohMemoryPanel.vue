<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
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
  consolidateJarvisMemories,
  deleteJarvisMemory,
  fetchJarvisMemories,
  updateJarvisMemory,
  type JarvisMemoryDto
} from '../lib/jarvisPhase8Api'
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
const query = ref('')
const kind = ref('')
const trustDomain = ref<JarvisMemoryDto['trustDomain']>('owner')
const groupScopeId = ref('')
const editor = ref<MemoryEditor>()
const confirmingId = ref<string>()
const consolidation = ref<{ type: 'success' | 'info' | 'error'; text: string }>()
const pending = ref<'save' | 'forget' | 'consolidate'>()
const busy = computed(() => pending.value !== undefined)
let submittedQuery = ''
let submittedGroupScopeId = ''
let leaving = false

const { data, loading, error, reset } = useOpsResource((signal) =>
  fetchJarvisMemories(
    { q: submittedQuery, kind: kind.value, trustDomain: trustDomain.value,
      scopeId: trustDomain.value === 'public' ? submittedGroupScopeId : undefined },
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
  submittedQuery = query.value.trim()
  submittedGroupScopeId = groupScopeId.value.trim()
  editor.value = undefined
  confirmingId.value = undefined
  reset()
}

watch([kind, trustDomain], search)
onBeforeUnmount(() => {
  leaving = true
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
    reset()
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
    const { results } = await consolidateJarvisMemories({ sessionId: 'default', force: true })
    if (leaving) return
    const result = results[0]
    if (!result) {
      consolidation.value = { type: 'info', text: 'Web 默认会话暂无可整理的消息。' }
    } else if (result.skippedReason) {
      const reason = result.skippedReason === 'no_session' ? '暂无会话消息' : '暂无需要更新的消息'
      consolidation.value = { type: 'info', text: `Web 默认会话${reason}，本次处理 0 条消息。` }
    } else {
      const summary = result.summaryUpdated ? '摘要已更新' : '摘要维持现状'
      consolidation.value = { type: 'success',
        text: `Web 默认会话已处理 ${result.processedMessages} 条消息，提取 ${result.extractedMemories} 条记忆，${summary}。` }
    }
    reset()
  } catch (cause) {
    if (!leaving) {
      const detail = cause instanceof ApiError && cause.status === 503
        ? '记忆整理服务当前不可用。' : '请稍后重试。'
      consolidation.value = { type: 'error', text: `Web 默认会话整理失败。${detail}` }
    }
  } finally {
    pending.value = undefined
  }
}
</script>

<template>
  <div class="memory-panel">
    <div class="memory-controls">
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
      </div>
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

    <div class="memory-toolbar">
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
        整理 Web 默认会话
      </NButton>
      <small v-else class="muted">记忆整理适用于 Web 默认会话。</small>
    </div>
    <NAlert v-if="consolidation && trustDomain === 'owner'" :type="consolidation.type" role="status">
      {{ consolidation.text }}
    </NAlert>

    <NSpin v-if="loading" class="memory-state" size="small" aria-label="正在读取长期记忆" />
    <NAlert v-else-if="error" type="error">{{ error }}</NAlert>
    <NEmpty v-else-if="!data?.memories.length" class="memory-state" description="暂无长期记忆" />

    <div v-if="data?.memories.length" class="memory-list">
      <article v-for="item in data.memories" :key="item.id" class="memory-card">
        <header class="memory-meta">
          <NTag size="small" :bordered="false">{{ kindLabels[item.kind] }}</NTag>
          <NTag size="small" :type="item.trustDomain === 'owner' ? 'info' : 'default'">
            {{ item.trustDomain === 'owner' ? '本人私域' : '群聊' }}
          </NTag>
          <NTag v-if="item.hasEmbedding" size="small" type="success">已向量化</NTag>
          <small class="muted">重要度 {{ Math.round(item.importance * 100) }}%</small>
          <small class="muted">更新于 {{ timeFormat.format(item.updatedAt) }}</small>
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
          <div class="memory-actions">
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
              <NButton size="small" secondary :disabled="busy" @click="edit(item)">编辑</NButton>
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
