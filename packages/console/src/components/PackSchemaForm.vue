<script setup lang="ts">
import { computed, reactive, ref, useId, watch } from 'vue'
import { NAlert, NButton } from 'naive-ui'
import { usePluginLabels } from '../lib/pluginLabels'
import { useUiPreferences } from '../shared-ui'
import { parsePackSchema, type PackInput } from '../lib/packSchema'

const props = defineProps<{
  schema: unknown
  busy?: boolean
  submitLabel?: string
}>()
const emit = defineEmits<{ submit: [input: PackInput] }>()

const { t } = useUiPreferences()
const { publicLabel } = usePluginLabels()
const fieldLabel = (text: string) => publicLabel(text, t('plugins.field'))
const schema = computed(() => parsePackSchema(props.schema))
const id = useId()
const values = reactive(new Map<string, string | boolean>())
const error = ref('')

watch(
  () => JSON.stringify(schema.value),
  () => {
    values.clear()
    error.value = ''
  }
)

function update(key: string, event: Event) {
  const target = event.target as HTMLInputElement
  values.set(key, target.type === 'checkbox' ? target.checked : target.value)
  error.value = ''
}

function submit() {
  if (!schema.value || props.busy) return
  const input: PackInput = Object.create(null)
  for (const field of schema.value.fields) {
    const value = values.get(field.key)
    if (field.component === 'toggle') {
      input[field.key] = value === true
      continue
    }
    if (typeof value !== 'string' || value === '' || (field.required && !value.trim())) {
      if (!field.required) continue
      error.value = `请填写「${fieldLabel(field.label)}」。`
      return
    }
    if (field.component === 'number') {
      const number = Number(value)
      if (!Number.isFinite(number)) {
        error.value = `请输入有效的「${fieldLabel(field.label)}」。`
        return
      }
      input[field.key] = number
    } else {
      if (field.component === 'select' && !field.options?.includes(value)) {
        error.value = `请选择有效的「${fieldLabel(field.label)}」。`
        return
      }
      input[field.key] = value
    }
  }
  error.value = ''
  emit('submit', input)
}
</script>

<template>
  <NAlert v-if="!schema" type="warning" title="表单不可用"> 此 Pack 的表单定义无效。 </NAlert>
  <form v-else class="pack-schema-form" :aria-labelledby="`${id}-title`" @submit.prevent="submit">
    <h3 :id="`${id}-title`">{{ publicLabel(schema.title, t('plugins.unknownAction')) }}</h3>
    <fieldset :disabled="busy">
      <div v-for="(field, index) in schema.fields" :key="field.key" class="pack-schema-field">
        <label :for="`${id}-field-${index}`">
          {{ fieldLabel(field.label)
          }}<span v-if="field.required && field.component !== 'toggle'" aria-hidden="true"> *</span>
        </label>
        <textarea
          v-if="field.component === 'textarea'"
          :id="`${id}-field-${index}`"
          :value="String(values.get(field.key) ?? '')"
          :required="field.required"
          rows="4"
          @input="update(field.key, $event)"
        />
        <select
          v-else-if="field.component === 'select'"
          :id="`${id}-field-${index}`"
          :value="String(values.get(field.key) ?? '')"
          :required="field.required"
          @change="update(field.key, $event)"
        >
          <option value="">请选择</option>
          <option v-for="option in field.options" :key="option" :value="option">
            {{ publicLabel(option, t('plugins.option')) }}
          </option>
        </select>
        <input
          v-else-if="field.component === 'toggle'"
          :id="`${id}-field-${index}`"
          type="checkbox"
          :checked="values.get(field.key) === true"
          @change="update(field.key, $event)"
        />
        <input
          v-else
          :id="`${id}-field-${index}`"
          :type="field.component === 'number' ? 'number' : 'text'"
          :step="field.component === 'number' ? 'any' : undefined"
          :value="String(values.get(field.key) ?? '')"
          :required="field.required"
          @input="update(field.key, $event)"
        />
      </div>
    </fieldset>
    <NAlert v-if="error" type="warning" role="alert">{{ error }}</NAlert>
    <NButton attr-type="submit" type="primary" :loading="busy" :disabled="busy">
      {{ submitLabel ?? '运行能力' }}
    </NButton>
  </form>
</template>

<style scoped>
.pack-schema-form {
  display: grid;
  justify-items: start;
  gap: 16px;
}
.pack-schema-form h3 {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: 1rem;
}
.pack-schema-form fieldset {
  display: grid;
  gap: 14px;
  width: 100%;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.pack-schema-field {
  display: grid;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.pack-schema-field label {
  font-weight: 600;
}
.pack-schema-field label span {
  color: var(--c-danger);
}
.pack-schema-field :is(input:not([type='checkbox']), select, textarea) {
  box-sizing: border-box;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--c-border-hover);
  border-radius: var(--radius-sm);
  background: var(--c-surface);
  color: var(--c-text);
  font: inherit;
}
.pack-schema-field :is(input, select, textarea):focus-visible {
  outline: 2px solid var(--c-accent);
  outline-offset: 1px;
}
.pack-schema-field textarea {
  resize: vertical;
}
.pack-schema-field input[type='checkbox'] {
  width: 18px;
  height: 18px;
  margin: 2px 0;
  accent-color: var(--c-accent);
}
</style>
