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
  NTag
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
import { useSafeMessage, useShilohText } from '../lib/shilohI18n'

const { s, fmt, formatDateTime, formatCount } = useShilohText()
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
const kindOptions = computed(() => [
  { value: '', label: s.value.common.all },
  ...filterKinds.map((value) => ({ value, label: s.value.memory.kinds[value] }))
])
const trustDomainOptions = computed(() => [
  { value: 'owner', label: s.value.memory.domains.owner },
  { value: 'public', label: s.value.memory.domains.public }
])

interface MemoryEditor {
  id: string
  content: string
  tags: string
  importancePercent: number | null
}

const toast = useSafeMessage()
const route = useRoute()
const router = useRouter()
const focusedId = computed(() =>
  typeof route.query.id === 'string' && route.query.id.trim() ? route.query.id.trim() : undefined
)
const sessionId = ref('')
const status = ref<MemoryStatus>('active')
const statusOptions = computed(() => [
  { value: 'active', label: s.value.memory.statuses.active },
  { value: 'archived', label: s.value.memory.statuses.archived },
  { value: 'superseded', label: s.value.memory.statuses.superseded }
])
const offset = ref(0)
const confirmBackfill = ref(false)
const customSessionOptions = ref<{ value: string; label: string }[]>([])
const sessionOptions = computed(() => {
  const base = [
    { value: '', label: s.value.memory.allSessions },
    { value: 'default', label: s.value.memory.defaultWebSession }
  ]
  const seen = new Set(base.map((item) => item.value))
  for (const item of customSessionOptions.value) {
    if (!seen.has(item.value)) {
      base.push(item)
      seen.add(item.value)
    }
  }
  return base
})
const sessionCursor = ref<string | null>()
let workspaceLoaded = false
const sessionsLoading = ref(false)
const sessionController = new AbortController()
let backfillController: AbortController | undefined

function addSession(value: string, label: string) {
  if (
    value !== '' &&
    value !== 'default' &&
    !customSessionOptions.value.some((option) => option.value === value)
  ) {
    customSessionOptions.value.push({ value, label })
  }
}

async function loadSessions() {
  if (sessionsLoading.value || (sessionCursor.value === null && workspaceLoaded)) return
  sessionsLoading.value = true
  const signal = sessionController.signal
  try {
    await Promise.allSettled([
      sessionCursor.value === null
        ? undefined
        : fetchJarvisSessions({ signal, cursor: sessionCursor.value }).then((page) => {
            for (const session of page.sessions) {
              addSession(session.sessionId, session.title || session.sessionId)
            }
            sessionCursor.value = page.nextCursor ?? null
          }),
      workspaceLoaded
        ? undefined
        : fetchMemoryWorkspaceSessions({ signal })
            .then((workspace) => {
              for (const session of workspace.sessions) {
                const role = workspace.roles?.find((item) => item.personaId === session.personaId)?.name
                addSession(
                  session.sessionId,
                  role ? `${role} · ${session.title}` : session.title || session.sessionId
                )
              }
              workspaceLoaded = true
            })
            .catch((cause) => {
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
const pendingIds = ref<Record<string, 'save' | 'forget' | 'status'>>({})
const consolidating = ref(false)
const backfilling = ref(false)
const globalBusy = computed(() => consolidating.value || backfilling.value)
let submittedQuery = ''
let submittedGroupScopeId = ''
let leaving = false

function itemPending(id: string) {
  return pendingIds.value[id]
}
function isItemBusy(id: string) {
  return globalBusy.value || Boolean(pendingIds.value[id])
}
function setItemPending(id: string, action?: 'save' | 'forget' | 'status') {
  const next = { ...pendingIds.value }
  if (action) next[id] = action
  else delete next[id]
  pendingIds.value = next
}

const { data, loading, error, reset } = useOpsResource((signal) =>
  fetchJarvisMemories(
    focusedId.value
      ? { id: focusedId.value }
      : {
          q: submittedQuery,
          kind: kind.value,
          trustDomain: trustDomain.value,
          status: status.value === 'active' ? undefined : status.value,
          offset: offset.value || undefined,
          scopeId: trustDomain.value === 'public' ? submittedGroupScopeId : undefined,
          sessionId: trustDomain.value === 'owner' ? sessionId.value || undefined : undefined
        },
    { signal }
  )
)

const retrievalLabel = computed(() => {
  if (!data.value?.embeddingConfigured) return s.value.memory.keywordOnlyMode
  const model = data.value.embeddingModel
  return model
    ? fmt(s.value.memory.smartMatchModeWithModel, { model })
    : s.value.memory.smartMatchMode
})

const focusedMissing = computed(
  () => Boolean(focusedId.value) && !loading.value && !error.value && data.value !== null && !data.value.memories.length
)

function search() {
  if (globalBusy.value) return
  offset.value = 0
  confirmBackfill.value = false
  submittedQuery = query.value.trim()
  submittedGroupScopeId = groupScopeId.value.trim()
  editor.value = undefined
  confirmingId.value = undefined
  reset()
}

function turnPage(step: number) {
  if (globalBusy.value || loading.value) return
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
    importancePercent: Math.round(item.importance * 100)
  }
}

function confirmForget(id: string) {
  editor.value = undefined
  confirmingId.value = id
}

function isExpired(item: JarvisMemoryDto) {
  return item.expiresAt != null && item.expiresAt <= Date.now()
}

function scopeLabel(scopeKind: JarvisMemoryDto['scopeKind'], scopeId: string): string {
  if (scopeId === 'web:default') return s.value.memory.defaultWebSession
  if (scopeId.startsWith('web:')) return fmt(s.value.memory.scopeWeb, { id: scopeId.slice(4) })
  if (scopeKind === 'group') return fmt(s.value.memory.scopeGroup, { id: scopeId })
  if (scopeKind === 'private') return fmt(s.value.memory.scopePrivate, { id: scopeId })
  if (scopeKind === 'device') return fmt(s.value.memory.scopeDevice, { id: scopeId })
  return scopeId
}

function sourceLabel(item: JarvisMemoryDto): string {
  const stored = scopeLabel(item.scopeKind, item.scopeId)
  if (!item.sourceScopeKey || item.sourceScopeKey === item.scopeKey) return stored
  const [, , kindPart, id] = item.sourceScopeKey.split(':')
  const kinds = ['group', 'private', 'device', 'owner', 'channel'] as const
  const scopeKind = kinds.find((candidate) => candidate === kindPart)
  if (!scopeKind || !id) return s.value.memory.sourceUnknown
  try {
    return scopeLabel(scopeKind, decodeURIComponent(id))
  } catch {
    return s.value.memory.sourceUnknown
  }
}

function effectLabel(
  item: Pick<JarvisMemoryDto, 'trustDomain' | 'scopeKind' | 'scopeId' | 'portable'>
): string {
  if (item.trustDomain === 'owner') return s.value.memory.effectOwner
  const scope = scopeLabel(item.scopeKind, item.scopeId)
  return item.portable
    ? fmt(s.value.memory.effectPublicPortable, { scope })
    : fmt(s.value.memory.effectPublicScoped, { scope })
}

async function saveEdit(item: JarvisMemoryDto) {
  const form = editor.value
  if (
    isItemBusy(item.id) ||
    form?.id !== item.id ||
    !form.content.trim() ||
    form.importancePercent === null
  ) {
    return
  }
  setItemPending(item.id, 'save')
  try {
    const tags =
      form.tags === item.tags.join(', ')
        ? undefined
        : form.tags
            .split(/[,，]/u)
            .map((tag) => tag.trim())
            .filter(Boolean)
    const importance = Math.max(0, Math.min(1, Math.round(form.importancePercent) / 100))
    const { memory } = await updateJarvisMemory(form.id, {
      content: form.content,
      tags,
      importance
    })
    if (leaving) return
    editor.value = undefined
    toast.success(fmt(s.value.memory.updateSuccess, { scope: effectLabel(memory) }))
    reset()
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    setItemPending(item.id)
  }
}

async function forget(item: JarvisMemoryDto) {
  if (isItemBusy(item.id) || confirmingId.value !== item.id) return
  setItemPending(item.id, 'forget')
  try {
    const { scope } = await deleteJarvisMemory(item.id)
    if (leaving) return
    confirmingId.value = undefined
    toast.success(fmt(s.value.memory.forgetSuccess, { scope: effectLabel(scope ?? item) }))
    resetAfterRemoval()
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    setItemPending(item.id)
  }
}

async function consolidate() {
  if (trustDomain.value !== 'owner' || globalBusy.value || editor.value || confirmingId.value) return
  consolidating.value = true
  consolidation.value = undefined
  try {
    const selected = sessionId.value || 'default'
    const label = sessionOptions.value.find((option) => option.value === selected)?.label ?? selected
    const { results } = await consolidateJarvisMemories({ sessionId: selected, force: true })
    if (leaving) return
    const result = results[0]
    if (!result) {
      consolidation.value = { type: 'info', text: fmt(s.value.memory.consolidateNone, { label }) }
    } else if (result.skippedReason) {
      const reason =
        result.skippedReason === 'no_session'
          ? s.value.memory.consolidateNoSession
          : s.value.memory.consolidateNoUpdate
      consolidation.value = {
        type: 'info',
        text: fmt(s.value.memory.consolidateSkipped, { label, reason })
      }
    } else {
      const summary = result.summaryUpdated
        ? s.value.memory.consolidateSummaryUpdated
        : s.value.memory.consolidateSummaryKept
      const text = fmt(s.value.memory.consolidateDone, {
        label,
        processed: result.processedMessages,
        extracted: result.extractedMemories,
        summary
      })
      consolidation.value = { type: 'success', text }
      toast.success(text)
    }
    reset()
  } catch (cause) {
    if (!leaving) {
      const detail =
        cause instanceof ApiError && cause.status === 503
          ? s.value.memory.consolidateUnavailable
          : s.value.memory.consolidateRetry
      consolidation.value = {
        type: 'error',
        text: fmt(s.value.memory.consolidateFailed, { detail })
      }
    }
  } finally {
    consolidating.value = false
  }
}

async function changeStatus(item: JarvisMemoryDto) {
  if (isItemBusy(item.id) || isExpired(item) || (item.status !== 'active' && item.status !== 'archived')) {
    return
  }
  setItemPending(item.id, 'status')
  try {
    const nextStatus = item.status === 'active' ? 'archived' : 'active'
    await changeJarvisMemoryStatus(item.id, { status: nextStatus, expectedVersion: item.version })
    if (!leaving) {
      toast.success(
        nextStatus === 'archived' ? s.value.memory.archiveSuccess : s.value.memory.restoreSuccess
      )
      resetAfterRemoval()
    }
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    setItemPending(item.id)
  }
}

async function backfill() {
  if (!confirmBackfill.value || globalBusy.value || !data.value?.health?.canBackfill) return
  backfilling.value = true
  backfillController = new AbortController()
  try {
    const result = await backfillJarvisMemoryEmbeddings(
      { confirmed: true, sessionId: sessionId.value || undefined },
      { signal: backfillController.signal }
    )
    if (!leaving) {
      toast.success(
        fmt(s.value.memory.backfillSuccess, {
          embedded: result.embedded,
          attempted: result.attempted
        })
      )
      reset()
    }
  } catch (cause) {
    if (!leaving) toast.error(errorText(cause))
  } finally {
    confirmBackfill.value = false
    backfilling.value = false
    backfillController = undefined
  }
}
</script>

<template>
  <div class="memory-panel">
    <div v-if="focusedId" class="memory-toolbar">
      <NButton size="small" secondary @click="clearFocusedId">{{ s.memory.viewAll }}</NButton>
    </div>
    <div v-else class="memory-controls">
      <form class="memory-search" role="search" @submit.prevent="search">
        <NInput
          v-model:value="query"
          :placeholder="s.memory.searchPlaceholder"
          :input-props="{ 'aria-label': s.memory.searchAria }"
          :disabled="globalBusy"
          clearable
        >
          <template #prefix><Search :size="15" aria-hidden="true" /></template>
        </NInput>
        <NButton attr-type="submit" type="primary" secondary :loading="loading" :disabled="globalBusy">
          {{ s.memory.searchBtn }}
        </NButton>
      </form>

      <div class="memory-filters">
        <NSelect
          v-model:value="trustDomain"
          :options="trustDomainOptions"
          :disabled="globalBusy"
          :aria-label="s.memory.domainFilterAria"
        />
        <NSelect
          v-model:value="kind"
          :options="kindOptions"
          :disabled="globalBusy"
          :aria-label="s.memory.kindFilterAria"
        />
        <NSelect
          v-model:value="status"
          :options="statusOptions"
          :disabled="globalBusy"
          :aria-label="s.memory.statusFilterAria"
        />
        <NSelect
          v-if="trustDomain === 'owner'"
          v-model:value="sessionId"
          :options="sessionOptions"
          :loading="sessionsLoading"
          :disabled="globalBusy"
          :aria-label="s.memory.sessionFilterAria"
          @update:show="(show) => show && loadSessions()"
        />
      </div>
      <NButton
        v-if="trustDomain === 'owner' && sessionCursor"
        size="small"
        secondary
        :loading="sessionsLoading"
        :disabled="globalBusy"
        @click="loadSessions"
      >
        {{ s.memory.loadMoreSessions }}
      </NButton>
      <form v-if="trustDomain === 'public'" class="memory-search" @submit.prevent="search">
        <NInput
          v-model:value="groupScopeId"
          :placeholder="s.memory.groupFilterPlaceholder"
          :input-props="{ 'aria-label': s.memory.groupFilterAria, maxlength: 160 }"
          :disabled="globalBusy"
          clearable
        />
        <NButton attr-type="submit" :disabled="globalBusy">{{ s.memory.groupFilterBtn }}</NButton>
      </form>
    </div>

    <div v-if="!focusedId" class="memory-toolbar">
      <div class="memory-retrieval">
        <NTag
          v-if="data"
          class="retrieval-status"
          size="small"
          :type="data.embeddingConfigured ? 'success' : 'info'"
        >
          {{ retrievalLabel }}
        </NTag>
        <details v-if="data" class="retrieval-details">
          <summary>{{ s.memory.techRetrievalTitle }}</summary>
          <small class="muted">
            {{
              data.embeddingConfigured
                ? data.embeddingModel
                  ? `${s.memory.techHybridDetail} (${data.embeddingModel})`
                  : s.memory.techHybridDetail
                : s.memory.techKeywordDetail
            }}
          </small>
        </details>
      </div>
      <NButton
        v-if="trustDomain === 'owner'"
        size="small"
        secondary
        :loading="consolidating"
        :disabled="globalBusy || Boolean(editor || confirmingId)"
        @click="consolidate"
      >
        {{ sessionId ? s.memory.consolidateSelected : s.memory.consolidateDefault }}
      </NButton>
      <small v-else class="muted">{{ s.memory.consolidateHint }}</small>
    </div>

    <div v-if="data?.health && !focusedId" class="memory-toolbar">
      <small class="muted">
        {{
          fmt(s.memory.healthSummary, {
            active: formatCount(data.health.active),
            missing: formatCount(data.health.missingEmbeddings)
          })
        }}
        <span v-if="data.health.peakScopeEntries != null" class="memory-quota">
          <meter
            :value="data.health.peakScopeEntries"
            :max="data.health.softQuota"
            :high="data.health.softQuota * 0.9"
            :optimum="0"
            :aria-label="s.memory.peakQuotaAria"
          />
          {{
            fmt(s.memory.peakQuotaLabel, {
              peak: formatCount(data.health.peakScopeEntries),
              quota: formatCount(data.health.softQuota)
            })
          }}
        </span>
      </small>
      <NButton
        v-if="data.health.canBackfill && data.health.missingEmbeddings && !confirmBackfill"
        size="small"
        secondary
        :disabled="globalBusy"
        @click="confirmBackfill = true"
      >
        {{ s.memory.backfillBtn }}
      </NButton>
    </div>

    <NAlert v-if="confirmBackfill" type="warning" :title="s.memory.backfillTitle">
      {{ s.memory.backfillDesc }}
      <div class="memory-actions">
        <NButton size="small" type="primary" :loading="backfilling" :disabled="backfilling" @click="backfill">
          {{ s.memory.backfillConfirm }}
        </NButton>
        <NButton size="small" secondary :disabled="backfilling" @click="confirmBackfill = false">
          {{ s.common.cancel }}
        </NButton>
      </div>
    </NAlert>

    <NAlert v-if="consolidation && trustDomain === 'owner'" :type="consolidation.type" role="status">
      {{ consolidation.text }}
    </NAlert>

    <NSpin v-if="loading" class="memory-state" size="small" :aria-label="s.memory.loadingAria" />
    <NAlert v-else-if="error" type="error">
      <div class="memory-error-row">
        <span>{{ error }}</span>
        <NButton size="tiny" secondary @click="reset">{{ s.common.retry }}</NButton>
      </div>
    </NAlert>
    <NAlert v-else-if="focusedMissing" type="warning" :title="s.memory.focusedNotFoundTitle">
      <div class="memory-actions">
        <span>{{ s.memory.focusedNotFoundDesc }}</span>
        <NButton size="small" type="primary" secondary @click="clearFocusedId">
          {{ s.memory.viewAll }}
        </NButton>
      </div>
    </NAlert>
    <NEmpty v-else-if="!data?.memories.length" class="memory-state" :description="s.memory.empty" />

    <div v-if="data?.memories.length" class="memory-list">
      <article
        v-for="item in data.memories"
        :key="item.id"
        class="memory-card"
        :aria-current="focusedId === item.id || undefined"
      >
        <header class="memory-meta">
          <NTag size="small" :bordered="false">{{ s.memory.kinds[item.kind] }}</NTag>
          <NTag size="small" :type="item.trustDomain === 'owner' ? 'info' : 'default'">
            {{
              item.trustDomain === 'owner'
                ? s.memory.domains.ownerBadge
                : s.memory.domains.publicBadge
            }}
          </NTag>
          <NTag v-if="item.status !== 'active'" size="small">
            {{ statusOptions.find((option) => option.value === item.status)?.label }}
          </NTag>
          <NTag v-if="isExpired(item)" size="small" type="warning">
            {{ s.memory.expiredBadge }}
          </NTag>
          <NTag v-if="item.hasEmbedding" size="small" type="success">
            {{ s.memory.indexedBadge }}
          </NTag>
          <small class="muted">
            {{ fmt(s.memory.importanceLabel, { value: Math.round(item.importance * 100) }) }}
          </small>
          <small class="muted">
            {{ fmt(s.memory.updatedAt, { time: formatDateTime(item.updatedAt) }) }}
          </small>
          <small v-if="item.expiresAt != null" class="muted">
            {{ fmt(s.memory.expiresAt, { time: formatDateTime(item.expiresAt) }) }}
          </small>
        </header>
        <dl class="memory-scope muted">
          <div>
            <dt>{{ s.memory.sourceLabel }}</dt>
            <dd>{{ sourceLabel(item) }}</dd>
          </div>
          <div>
            <dt>{{ s.memory.effectScopeLabel }}</dt>
            <dd>{{ effectLabel(item) }}</dd>
          </div>
        </dl>

        <form v-if="editor?.id === item.id" class="memory-editor" @submit.prevent="saveEdit(item)">
          <NFormItem :label="s.memory.editorContent" :show-feedback="false">
            <NInput
              v-model:value="editor.content"
              type="textarea"
              :autosize="{ minRows: 2, maxRows: 6 }"
              :input-props="{ 'aria-label': s.memory.editorContent }"
              :disabled="isItemBusy(item.id)"
            />
          </NFormItem>
          <NFormItem :label="s.memory.editorTags" :show-feedback="false">
            <NInput
              v-model:value="editor.tags"
              :input-props="{ 'aria-label': s.memory.editorTags }"
              :disabled="isItemBusy(item.id)"
            />
          </NFormItem>
          <NFormItem :label="s.memory.editorImportance" :show-feedback="false">
            <NInputNumber
              v-model:value="editor.importancePercent"
              :min="0"
              :max="100"
              :step="5"
              :precision="0"
              :input-props="{ 'aria-label': s.memory.editorImportanceAria }"
              :disabled="isItemBusy(item.id)"
            >
              <template #suffix>%</template>
            </NInputNumber>
          </NFormItem>
          <div class="memory-actions">
            <NButton
              size="small"
              type="primary"
              attr-type="submit"
              :loading="itemPending(item.id) === 'save'"
              :disabled="isItemBusy(item.id) || !editor.content.trim() || editor.importancePercent === null"
            >
              {{ s.common.save }}
            </NButton>
            <NButton
              size="small"
              secondary
              :disabled="isItemBusy(item.id)"
              @click="editor = undefined"
            >
              {{ s.common.cancel }}
            </NButton>
          </div>
        </form>
        <template v-else>
          <p class="memory-text">{{ item.content }}</p>
          <div v-if="item.tags.length" class="memory-tags">
            <NTag v-for="(tag, index) in item.tags" :key="index" size="small" round>{{ tag }}</NTag>
          </div>
          <div v-if="item.status === 'active' || item.status === 'archived'" class="memory-actions">
            <template v-if="confirmingId === item.id">
              <small>{{ fmt(s.memory.forgetWarning, { scope: effectLabel(item) }) }}</small>
              <NButton
                size="small"
                type="error"
                :loading="itemPending(item.id) === 'forget'"
                :disabled="isItemBusy(item.id)"
                @click="forget(item)"
              >
                {{ s.memory.confirmForget }}
              </NButton>
              <NButton
                size="small"
                secondary
                :disabled="isItemBusy(item.id)"
                @click="confirmingId = undefined"
              >
                {{ s.common.cancel }}
              </NButton>
            </template>
            <template v-else>
              <NButton
                v-if="item.status === 'active'"
                size="small"
                secondary
                :disabled="isItemBusy(item.id)"
                @click="edit(item)"
              >
                {{ s.common.edit }}
              </NButton>
              <NButton
                size="small"
                secondary
                :loading="itemPending(item.id) === 'status'"
                :disabled="isItemBusy(item.id) || isExpired(item)"
                :title="isExpired(item) ? s.memory.expiredCannotArchive : undefined"
                @click="changeStatus(item)"
              >
                {{ item.status === 'active' ? s.memory.archiveBtn : s.memory.restoreBtn }}
              </NButton>
              <NButton
                size="small"
                type="error"
                quaternary
                :disabled="isItemBusy(item.id)"
                @click="confirmForget(item.id)"
              >
                {{ s.memory.forgetBtn }}
              </NButton>
            </template>
          </div>
        </template>
      </article>
    </div>

    <div v-if="data?.total && !focusedId" class="memory-toolbar" :aria-label="s.pages.memoryTitle">
      <small class="muted">{{ fmt(s.memory.totalCount, { total: formatCount(data.total) }) }}</small>
      <div class="memory-actions">
        <NButton size="small" :disabled="globalBusy || loading || offset === 0" @click="turnPage(-1)">
          {{ s.memory.prevPage }}
        </NButton>
        <NButton
          size="small"
          :disabled="globalBusy || loading || offset + (data.limit ?? 50) >= data.total"
          @click="turnPage(1)"
        >
          {{ s.memory.nextPage }}
        </NButton>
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
.memory-actions,
.memory-retrieval,
.memory-error-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
}
.memory-toolbar,
.memory-error-row {
  justify-content: space-between;
}
.retrieval-details summary {
  cursor: pointer;
  color: var(--c-muted);
  font-size: 12px;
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
  grid-template-columns: 5.5em minmax(0, 1fr);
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
