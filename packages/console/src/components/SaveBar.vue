<script setup lang="ts">
import { computed } from 'vue'
import { NButton } from 'naive-ui'
import { Check, Save } from 'lucide-vue-next'
import { useShilohText } from '../lib/shilohI18n'
defineProps<{ dirty: number; saving?: boolean; disabled?: boolean; saved?: string }>()
defineEmits<{ save: []; discard: [] }>()
const { s, isEn, fmt, formatCount } = useShilohText()
const copy = computed(() => isEn.value ? {
  dirty: 'Unsaved changes · {count}', clean: 'All changes saved', hint: 'Save to update the configuration',
  save: 'Save changes',
} : {
  dirty: '{count} 项未保存修改', clean: '无未保存修改', hint: '修改仅在保存后写入配置',
  save: '保存修改',
})
</script>
<template>
  <footer v-if="dirty || saving || saved" class="save-bar">
    <div class="save-bar-status" aria-live="polite">
      <span v-if="dirty" class="draft-dot" /><Check v-else :size="15" aria-hidden="true" />
      <div>
        <strong>{{ dirty ? fmt(copy.dirty, { count: formatCount(dirty) }) : copy.clean }}</strong
        ><small v-if="saved">{{ saved }}</small
        ><small v-else>{{ copy.hint }}</small>
      </div>
    </div>
    <div class="save-bar-actions">
      <NButton :disabled="!dirty || saving" @click="$emit('discard')">{{ s.common.discard }}</NButton
      ><NButton
        type="primary"
        :loading="saving"
        :disabled="!dirty || disabled"
        @click="$emit('save')"
        ><template #icon><Save :size="16" /></template>{{ copy.save }}</NButton
      >
    </div>
  </footer>
</template>
