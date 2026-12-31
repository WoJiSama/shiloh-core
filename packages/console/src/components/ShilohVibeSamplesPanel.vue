<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue'
import {
  NAlert,
  NButton,
  NEmpty,
  NForm,
  NFormItem,
  NInput,
  NPopconfirm,
  NSelect,
  NSpin,
  NSwitch,
  NTag
} from 'naive-ui'
import { Search } from 'lucide-vue-next'
import { fetchJarvisPersonas, type JarvisPersonaOption } from '../lib/preferencesApi'
import {
  deleteJarvisVibeSample,
  fetchJarvisVibeSamples,
  saveJarvisVibeSample,
  type VibeScopeKind,
  type VibeFeedbackSample
} from '../lib/vibeSamplesApi'
import { errorText, useOpsResource } from '../lib/operations'
import { useSafeMessage, useShilohText } from '../lib/shilohI18n'

const { s, fmt } = useShilohText()
const toast = useSafeMessage()

const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisVibeSamples({ signal, limit: 200 })
)

const personas = shallowRef<JarvisPersonaOption[]>([{ id: 'default', name: 'Hespera' }])
const personaController = new AbortController()
onMounted(async () => {
  try {
    const result = await fetchJarvisPersonas({ signal: personaController.signal })
    if (!personaController.signal.aborted && result.available && result.personas.length) {
      personas.value = result.personas
    }
  } catch {
    // Keep fallback default option when persona catalog is unavailable.
  }
})
onBeforeUnmount(() => personaController.abort())

const scopeKeys: readonly VibeScopeKind[] = ['any', 'owner', 'private', 'group', 'device']
const scopes = computed(() =>
  scopeKeys.map((value) => ({ value, label: s.value.vibe.scopes[value] }))
)
const scopeFilterOptions = computed(() => [
  { value: 'all', label: s.value.vibe.allScopes },
  ...scopes.value
])
const personaNameMap = computed(() => {
  const map = new Map<string, string>()
  map.set('default', s.value.common.brand)
  for (const item of personas.value) map.set(item.id, item.name)
  return map
})
function personaLabel(id: string) {
  return personaNameMap.value.get(id) ?? id
}
const personaOptions = computed(() => {
  const map = new Map<string, string>()
  map.set('default', `${s.value.common.brand} (default)`)
  for (const item of personas.value) map.set(item.id, item.name)
  if (form.personaId && !map.has(form.personaId)) map.set(form.personaId, form.personaId)
  return Array.from(map, ([value, label]) => ({ value, label }))
})
const personaFilterOptions = computed(() => {
  const ids = new Set<string>()
  for (const item of personas.value) ids.add(item.id)
  for (const sample of data.value?.samples ?? []) ids.add(sample.personaId)
  return [
    { value: 'all', label: s.value.vibe.allPersonas },
    ...Array.from(ids, (value) => ({ value, label: personaLabel(value) }))
  ]
})

const scopeLabel = (scope: VibeScopeKind) => s.value.vibe.scopes[scope] ?? scope

const searchQuery = ref('')
const scopeFilter = ref<'all' | VibeScopeKind>('all')
const personaFilter = ref('all')

const filteredSamples = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return (data.value?.samples ?? []).filter((sample) => {
    if (scopeFilter.value !== 'all' && sample.scopeKind !== scopeFilter.value) return false
    if (personaFilter.value !== 'all' && sample.personaId !== personaFilter.value) return false
    if (!q) return true
    return [sample.preferredExample, sample.badExample, sample.scenarioTag, sample.note, personaLabel(sample.personaId)]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(q))
  })
})

const blankForm = () => ({
  preferredExample: '',
  badExample: '',
  scenarioTag: '',
  note: '',
  personaId: 'default',
  scopeKind: 'any' as VibeScopeKind
})
const form = reactive(blankForm())
const editing = ref<VibeFeedbackSample | null>(null)
function startEdit(sample: VibeFeedbackSample) {
  const { preferredExample, badExample, scenarioTag, note, personaId, scopeKind } = sample
  Object.assign(form, { preferredExample, badExample, scenarioTag, note, personaId, scopeKind })
  editing.value = sample
}
function clearForm() {
  Object.assign(form, blankForm())
  editing.value = null
}

function shortSwitchLabel(text: string) {
  const trimmed = text.trim()
  const label = trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed
  return fmt(s.value.vibe.switchAria, { label })
}

const saving = ref(false)
const actionError = ref('')
const busy = computed(() => saving.value || loading.value)

async function mutate(action: () => Promise<void>) {
  if (busy.value) return
  saving.value = true
  actionError.value = ''
  try {
    await action()
  } catch (cause) {
    actionError.value = errorText(cause)
  } finally {
    saving.value = false
  }
}

function submitSample() {
  if (!form.preferredExample.trim()) return
  const isEdit = Boolean(editing.value)
  return mutate(async () => {
    await saveJarvisVibeSample({ ...form, id: editing.value?.id })
    clearForm()
    await refresh()
    toast.success(isEdit ? s.value.vibe.saveSuccess : s.value.vibe.addSuccess)
  })
}

function toggleSample(sample: VibeFeedbackSample, enabled: boolean) {
  return mutate(async () => {
    const { id, personaId, scopeKind, scenarioTag, badExample, preferredExample, note } = sample
    const result = await saveJarvisVibeSample({
      id,
      personaId,
      scopeKind,
      scenarioTag,
      badExample,
      preferredExample,
      note,
      enabled
    })
    if (data.value) {
      data.value = {
        samples: data.value.samples.map((item) => (item.id === sample.id ? result.sample : item))
      }
    }
    toast.success(enabled ? s.value.vibe.enableSuccess : s.value.vibe.disableSuccess)
  })
}

function removeSample(id: string) {
  return mutate(async () => {
    await deleteJarvisVibeSample(id)
    if (editing.value?.id === id) clearForm()
    if (data.value) data.value = { samples: data.value.samples.filter((item) => item.id !== id) }
    toast.success(s.value.vibe.deleteSuccess)
  })
}
</script>

<template>
  <section class="panel vibe-panel" :aria-label="s.vibe.title">
    <header class="panel-heading">
      <h2>{{ s.vibe.title }}</h2>
      <NButton size="small" secondary :loading="loading" :disabled="saving" @click="refresh">
        {{ s.common.refresh }}
      </NButton>
    </header>
    <NForm
      class="vibe-form"
      size="small"
      :disabled="busy"
      :show-feedback="false"
      @submit.prevent="submitSample"
    >
      <NFormItem :label="s.vibe.preferredLabel">
        <NInput
          v-model:value="form.preferredExample"
          type="textarea"
          :maxlength="300"
          :autosize="{ minRows: 2 }"
          :input-props="{ 'aria-label': s.vibe.preferredLabel }"
          :placeholder="s.vibe.preferredPlaceholder"
        />
      </NFormItem>
      <NFormItem :label="s.vibe.badLabel">
        <NInput
          v-model:value="form.badExample"
          type="textarea"
          :maxlength="300"
          :autosize="{ minRows: 2 }"
          :input-props="{ 'aria-label': s.vibe.badLabel }"
          :placeholder="s.vibe.badPlaceholder"
        />
      </NFormItem>
      <NFormItem :label="s.vibe.scenarioLabel">
        <NInput
          v-model:value="form.scenarioTag"
          :maxlength="64"
          :input-props="{ 'aria-label': s.vibe.scenarioLabel }"
          :placeholder="s.vibe.scenarioPlaceholder"
        />
      </NFormItem>
      <NFormItem :label="s.vibe.scopeLabel">
        <NSelect
          v-model:value="form.scopeKind"
          :options="scopes"
          :disabled="busy || Boolean(editing?.sourceMessageId)"
          :aria-label="s.vibe.scopeLabel"
        />
      </NFormItem>
      <NFormItem :label="s.vibe.personaLabel">
        <NSelect
          v-model:value="form.personaId"
          filterable
          tag
          :options="personaOptions"
          :placeholder="s.vibe.personaPlaceholder"
          :aria-label="s.vibe.personaLabel"
        />
      </NFormItem>
      <NFormItem :label="s.vibe.noteLabel">
        <NInput v-model:value="form.note" :maxlength="200" :input-props="{ 'aria-label': s.vibe.noteLabel }" />
      </NFormItem>
      <div class="vibe-form-actions">
        <NButton v-if="editing" size="small" :disabled="busy" @click="clearForm">
          {{ s.vibe.cancelEdit }}
        </NButton>
        <NButton
          size="small"
          attr-type="submit"
          type="primary"
          :loading="saving"
          :disabled="busy || !form.preferredExample.trim()"
        >
          {{ editing ? s.vibe.saveSample : s.vibe.addSample }}
        </NButton>
      </div>
    </NForm>

    <div v-if="data?.samples.length" class="vibe-filters">
      <NInput
        v-model:value="searchQuery"
        clearable
        size="small"
        :placeholder="s.vibe.searchPlaceholder"
        :input-props="{ 'aria-label': s.vibe.searchAria }"
      >
        <template #prefix><Search :size="14" aria-hidden="true" /></template>
      </NInput>
      <NSelect
        v-model:value="scopeFilter"
        size="small"
        :options="scopeFilterOptions"
        :aria-label="s.vibe.filterScopeAria"
      />
      <NSelect
        v-model:value="personaFilter"
        size="small"
        :options="personaFilterOptions"
        :aria-label="s.vibe.filterPersonaAria"
      />
    </div>

    <NAlert v-if="error || actionError" type="error">{{ actionError || error }}</NAlert>
    <NSpin v-if="loading && !data" size="small" :aria-label="s.vibe.loadingAria" />
    <NEmpty v-else-if="!error && !data?.samples.length" :description="s.vibe.empty" />
    <NEmpty v-else-if="!error && !filteredSamples.length" :description="s.vibe.emptyFiltered" />
    <article v-for="sample in filteredSamples" :key="sample.id" class="vibe-sample">
      <div class="sample-copy">
        <NTag v-if="sample.scenarioTag" size="small" :bordered="false">{{
          sample.scenarioTag
        }}</NTag>
        <p class="muted">
          {{ scopeLabel(sample.scopeKind) }} · {{ personaLabel(sample.personaId) }} ·
          {{ sample.sourceMessageId ? s.vibe.autoExtracted : s.vibe.manualAdded }}
        </p>
        <p v-if="sample.sourceMessageId" class="muted">
          {{ fmt(s.vibe.sourceMessage, { id: sample.sourceMessageId }) }}
        </p>
        <p v-if="sample.note" class="muted">
          <strong>{{ s.vibe.notePrefix }}</strong> {{ sample.note }}
        </p>
        <p>
          <strong>{{ s.vibe.preferredPrefix }}</strong> {{ sample.preferredExample }}
        </p>
        <p v-if="sample.badExample" class="muted">
          <strong>{{ s.vibe.badPrefix }}</strong> {{ sample.badExample }}
        </p>
      </div>
      <div class="sample-actions">
        <NSwitch
          size="small"
          :value="sample.enabled"
          :disabled="busy"
          :aria-label="shortSwitchLabel(sample.preferredExample)"
          @update:value="toggleSample(sample, $event)"
        />
        <NButton size="tiny" quaternary :disabled="busy" @click="startEdit(sample)">
          {{ s.common.edit }}
        </NButton>
        <NPopconfirm
          :positive-text="s.common.deleteConfirmTitle"
          :negative-text="s.common.cancel"
          @positive-click="removeSample(sample.id)"
        >
          <template #trigger>
            <NButton size="tiny" quaternary type="error" :disabled="busy">
              {{ s.common.delete }}
            </NButton>
          </template>
          {{ s.vibe.deleteConfirmMessage }}
        </NPopconfirm>
      </div>
    </article>
  </section>
</template>

<style scoped>
.vibe-panel,
.sample-copy {
  display: grid;
  gap: var(--sp-3);
}
.sample-copy {
  flex: 1 1 260px;
  justify-items: start;
  min-width: 0;
  overflow-wrap: anywhere;
}
.sample-copy p {
  margin: 0;
  white-space: pre-wrap;
}
.sample-copy strong {
  margin-inline-end: var(--sp-1);
}
.vibe-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
  align-items: end;
}
.vibe-form-actions {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--sp-2);
}
.vibe-filters {
  display: grid;
  grid-template-columns: minmax(180px, 2fr) repeat(2, minmax(130px, 1fr));
  gap: var(--sp-2);
}
.vibe-sample {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: start;
  gap: var(--sp-3);
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
}
.sample-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  flex-shrink: 0;
}
@media (max-width: 640px) {
  .vibe-form,
  .vibe-filters {
    grid-template-columns: minmax(0, 1fr);
  }
  .sample-actions {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>
