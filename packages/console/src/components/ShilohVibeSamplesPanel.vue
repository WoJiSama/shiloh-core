<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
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
import {
  deleteJarvisVibeSample,
  fetchJarvisVibeSamples,
  saveJarvisVibeSample,
  type VibeScopeKind,
  type VibeFeedbackSample
} from '../lib/vibeSamplesApi'
import { errorText, useOpsResource } from '../lib/operations'

const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisVibeSamples({ signal, limit: 200 })
)
const scopes: { value: VibeScopeKind; label: string }[] = [
  { value: 'any', label: '所有场景' },
  { value: 'owner', label: '主人私域' },
  { value: 'private', label: '私聊' },
  { value: 'group', label: '群聊' },
  { value: 'device', label: '设备' }
]
const scopeLabel = (scope: VibeScopeKind) => scopes.find(option => option.value === scope)?.label
const blankForm = () => ({
  preferredExample: '', badExample: '', scenarioTag: '', note: '', personaId: 'default',
  scopeKind: 'any' as VibeScopeKind,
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
  return mutate(async () => {
    await saveJarvisVibeSample({ ...form, id: editing.value?.id })
    clearForm()
    await refresh()
  })
}

function toggleSample(sample: VibeFeedbackSample, enabled: boolean) {
  return mutate(async () => {
    const { id, personaId, scopeKind, scenarioTag, badExample, preferredExample, note } = sample
    const result = await saveJarvisVibeSample({
      id, personaId, scopeKind, scenarioTag, badExample, preferredExample, note, enabled
    })
    if (data.value) {
      data.value = {
        samples: data.value.samples.map((item) => (item.id === sample.id ? result.sample : item))
      }
    }
  })
}

function removeSample(id: string) {
  return mutate(async () => {
    await deleteJarvisVibeSample(id)
    if (editing.value?.id === id) clearForm()
    if (data.value) data.value = { samples: data.value.samples.filter((item) => item.id !== id) }
  })
}
</script>

<template>
  <section class="panel vibe-panel" aria-label="口吻样例">
    <header class="panel-heading">
      <h2>口吻样例</h2>
      <NButton size="small" secondary :loading="loading" :disabled="saving" @click="refresh"
        >刷新</NButton
      >
    </header>
    <NForm
      class="vibe-form"
      size="small"
      :disabled="busy"
      :show-feedback="false"
      @submit.prevent="submitSample"
    >
      <NFormItem label="偏好的说法">
        <NInput
          v-model:value="form.preferredExample"
          type="textarea"
          :maxlength="300"
          :autosize="{ minRows: 2 }"
          :input-props="{ 'aria-label': '偏好的说法' }"
          placeholder="输入希望希洛采用的表达"
        />
      </NFormItem>
      <NFormItem label="需要避免的说法">
        <NInput
          v-model:value="form.badExample"
          type="textarea"
          :maxlength="300"
          :autosize="{ minRows: 2 }"
          :input-props="{ 'aria-label': '需要避免的说法' }"
          placeholder="选填"
        />
      </NFormItem>
      <NFormItem label="场景标签">
        <NInput
          v-model:value="form.scenarioTag"
          :maxlength="64"
          :input-props="{ 'aria-label': '场景标签' }"
          placeholder="匹配时优先使用"
        />
      </NFormItem>
      <NFormItem label="适用范围">
        <NSelect v-model:value="form.scopeKind" :options="scopes" :disabled="busy || Boolean(editing?.sourceMessageId)" />
      </NFormItem>
      <NFormItem label="人设 ID">
        <NInput v-model:value="form.personaId" :maxlength="160" />
      </NFormItem>
      <NFormItem label="备注">
        <NInput v-model:value="form.note" :maxlength="200" />
      </NFormItem>
      <NButton v-if="editing" size="small" :disabled="busy" @click="clearForm">取消编辑</NButton>
      <NButton
        size="small"
        attr-type="submit"
        type="primary"
        :disabled="busy || !form.preferredExample.trim()"
      >
        {{ editing ? '保存样例' : '添加样例' }}
      </NButton>
    </NForm>
    <NAlert v-if="error || actionError" type="error">{{ actionError || error }}</NAlert>
    <NSpin v-if="loading && !data" size="small" aria-label="正在加载口吻样例" />
    <NEmpty v-else-if="!error && !data?.samples.length" description="暂无口吻样例" />
    <article v-for="sample in data?.samples" :key="sample.id" class="vibe-sample">
      <div class="sample-copy">
        <NTag v-if="sample.scenarioTag" size="small" :bordered="false">{{
          sample.scenarioTag
        }}</NTag>
        <p class="muted">{{ scopeLabel(sample.scopeKind) }} · {{ sample.personaId }} · {{ sample.sourceMessageId ? '自动提取' : '手动添加' }}</p>
        <p v-if="sample.sourceMessageId" class="muted">来源消息 {{ sample.sourceMessageId }}</p>
        <p v-if="sample.note" class="muted"><strong>备注</strong> {{ sample.note }}</p>
        <p><strong>偏好</strong> {{ sample.preferredExample }}</p>
        <p v-if="sample.badExample" class="muted"><strong>避免</strong> {{ sample.badExample }}</p>
      </div>
      <div class="sample-actions">
        <NSwitch
          size="small"
          :value="sample.enabled"
          :disabled="busy"
          :aria-label="`启用样例 ${sample.preferredExample}`"
          @update:value="toggleSample(sample, $event)"
        />
        <NButton size="tiny" quaternary :disabled="busy" @click="startEdit(sample)">编辑</NButton>
        <NPopconfirm
          positive-text="确认删除"
          negative-text="取消"
          @positive-click="removeSample(sample.id)"
        >
          <template #trigger>
            <NButton size="tiny" quaternary type="error" :disabled="busy">删除</NButton>
          </template>
          确定删除这条口吻样例？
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
.vibe-form > button {
  justify-self: end;
}
.vibe-sample {
  display: flex;
  justify-content: space-between;
  align-items: start;
  gap: var(--sp-3);
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
}
.sample-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
@media (max-width: 600px) {
  .vibe-form {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
