<script setup lang="ts" generic="Group extends SchemaGroup">
import { computed } from 'vue'
import { NSwitch, NTag } from 'naive-ui'
import type { SchemaFieldDefinition, SchemaGroup } from '../lib/schemaState'

const props = defineProps<{
  module?: { id: string; label: string; description?: string }
  enableField?: Pick<SchemaFieldDefinition, 'label' | 'help'>
  enabled: boolean
  status: string
  switchLabel?: string
  groups: Group[]
  groupDirty: (group: Group) => number
}>()
const emit = defineEmits<{ 'update:enabled': [value: boolean] }>()
const selectedGroup = defineModel<string>('selectedGroup', { required: true })
defineSlots<{ default(props: { group: Group }): unknown }>()
const visibleGroup = computed(
  () => props.groups.find((group) => group.label === selectedGroup.value) || props.groups[0]
)
</script>

<template>
  <section v-if="module" class="panel module-header-panel" :data-module="module.id">
    <div class="module-header-top">
      <div>
        <h2>{{ module.label }}</h2>
        <p>{{ module.description }}</p>
      </div>
      <NTag :type="enabled ? 'success' : 'default'" size="small" :bordered="false">
        {{ status }}
      </NTag>
    </div>
    <div v-if="enableField" class="module-enable-row" :class="{ 'module-enabled': enabled }">
      <div class="module-enable-copy">
        <strong>{{ enableField.label }}</strong>
        <span v-if="enableField.help">{{ enableField.help }}</span>
      </div>
      <NSwitch
        size="large"
        :value="enabled"
        :aria-label="switchLabel ?? enableField.label"
        @update:value="emit('update:enabled', $event)"
      />
    </div>
  </section>
  <div class="module-settings" :class="{ 'module-off': !enabled }">
    <div v-if="groups.length > 1" class="group-tabs" role="tablist">
      <button
        v-for="group in groups"
        :key="group.label"
        type="button"
        role="tab"
        class="group-tab"
        :class="{ active: group.label === visibleGroup?.label }"
        @click="selectedGroup = group.label"
      >
        {{ group.label
        }}<span v-if="groupDirty(group)"> · {{ groupDirty(group) }}</span>
      </button>
    </div>
    <slot v-if="visibleGroup" :group="visibleGroup" />
  </div>
</template>

<style scoped>
.module-header-panel {
  padding: 18px 24px 20px;
}
.module-header-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}
.module-header-top h2 {
  font-size: 16px;
}
.module-header-top p {
  color: var(--c-muted);
  font-size: 12px;
  margin-top: 4px;
}
.module-enable-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 16px;
  padding: 12px 16px;
  border: 1px solid var(--c-border);
  border-radius: 10px;
  background: var(--c-soft);
}
.module-enable-row.module-enabled {
  border-color: color-mix(in srgb, var(--c-green) 45%, var(--c-border));
}
.module-enable-copy {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.module-enable-copy strong {
  font-size: 13px;
  font-weight: 550;
}
.module-enable-copy span {
  font-size: 12px;
  color: var(--c-muted);
  line-height: 1.5;
}
.module-settings {
  display: grid;
  gap: 18px;
  transition: opacity 0.2s ease;
}
.module-settings.module-off {
  opacity: 0.55;
}
.group-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 5px;
  background: var(--c-soft);
  border: 1px solid var(--c-border);
  border-radius: 10px;
  width: fit-content;
}
.group-tab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--c-muted);
  font-size: 13px;
  padding: 7px 18px;
  border-radius: 7px;
  cursor: pointer;
  white-space: nowrap;
}
.group-tab.active {
  background: var(--c-panel);
  color: var(--c-text);
  box-shadow: 0 1px 4px #0001;
}
</style>
