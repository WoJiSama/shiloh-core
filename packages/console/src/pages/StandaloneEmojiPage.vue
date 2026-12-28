<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NInputNumber, NPopconfirm, NSelect } from 'naive-ui'
import { api } from '../lib/api'
import { capability, workspace } from '../lib/workspace'
import { conversationLabel } from '../lib/workspaceNames'

const groups = computed(() => workspace.data.value?.agents.flatMap(agent => agent.conversations)
  .filter(row => capability('emoji.live-read', row.scopeKey).status === 'available') ?? [])
const choices = computed(() => groups.value.map(row => ({ value: row.scopeKey, label: conversationLabel(row) })))
const selected = ref('')
const page = ref<number | null>(1)
const id = ref('')
const tags = ref('')
const catalog = ref('')
const notice = ref('')
const error = ref('')
const busy = ref(false)
const active = computed(() => groups.value.find(row => row.scopeKey === selected.value))
const canEdit = computed(() => !!active.value && capability('emoji.live-write', active.value.scopeKey).status === 'available')
const pathFor = (row: NonNullable<typeof active.value>) => '/api/groups/' + encodeURIComponent(row.binding.target.id) + '/emoji'
const binding = (row: NonNullable<typeof active.value>) => ({ scopeKey: row.scopeKey, bindingToken: row.bindingToken })

async function load() {
  const row = active.value
  if (!row) return
  const offset = String(page.value ?? 1)
  error.value = ''
  try {
    const query = new URLSearchParams({ ...binding(row), page: offset })
    const result = await api<{ text: string }>(pathFor(row) + '?' + query)
    if (selected.value === row.scopeKey && String(page.value ?? 1) === offset) catalog.value = result.text
  } catch (cause) { error.value = (cause as Error).message }
}

async function edit(kind: 'tag' | 'ban' | 'unban' | 'delete') {
  const row = active.value
  if (!row || !canEdit.value || busy.value) return
  error.value = ''
  notice.value = ''
  busy.value = true
  try {
    const result = await api<{ text: string }>(pathFor(row), {
      method: 'POST',
      body: JSON.stringify({ ...binding(row), kind, id: id.value.trim().toLowerCase(),
        ...(kind === 'tag' ? { tags: tags.value.trim().split(/[\s，、,]+/u).filter(Boolean) } : {}) }),
    })
    if (selected.value === row.scopeKey) {
      notice.value = result.text
      await load()
    }
  } catch (cause) { error.value = (cause as Error).message }
  finally { busy.value = false }
}

watch(choices, rows => { if (!rows.some(row => row.value === selected.value)) selected.value = rows[0]?.value ?? '' }, { immediate: true })
watch(selected, () => { notice.value = ''; id.value = ''; page.value = 1; catalog.value = ''; void load() }, { immediate: true })
</script>

<template>
  <div class="page-stack">
    <NAlert v-if="error" type="error">{{ error }}</NAlert>
    <NAlert v-if="notice" type="success">{{ notice }}</NAlert>
    <NSelect v-model:value="selected" :options="choices" placeholder="选择该角色的已绑定 QQ 群" aria-label="表情库所属角色" />
    <template v-if="active">
      <div class="emoji-actions">
        <NInputNumber v-model:value="page" :min="1" :max="667" aria-label="页码" @update:value="load" />
        <NButton @click="load">刷新</NButton>
      </div>
      <pre class="catalog">{{ catalog }}</pre>
      <div v-if="canEdit" class="emoji-actions">
        <NInput v-model:value="id" placeholder="表情编号" aria-label="表情编号" />
        <NInput v-model:value="tags" placeholder="标签用空格分隔" aria-label="表情标签" />
        <NButton :disabled="!id || !tags || busy" @click="edit('tag')">打标</NButton>
        <NButton :disabled="!id || busy" @click="edit('ban')">封禁</NButton>
        <NButton :disabled="!id || busy" @click="edit('unban')">解封</NButton>
        <NPopconfirm @positive-click="edit('delete')">
          <template #trigger><NButton type="error" :disabled="!id || busy">删除</NButton></template>
          删除当前角色库中所选的表情？
        </NPopconfirm>
      </div>
    </template>
  </div>
</template>

<style scoped>
.emoji-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.emoji-actions :deep(.n-input) { max-width: 260px; }
.catalog { white-space: pre-wrap; line-height: 1.6; margin: 0; }
</style>
