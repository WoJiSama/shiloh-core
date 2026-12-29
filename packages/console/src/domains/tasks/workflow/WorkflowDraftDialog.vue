<script setup lang="ts">
import { ref, shallowRef } from 'vue'
import { useRouter } from 'vue-router'
import { Sparkles } from 'lucide-vue-next'
import { useUiPreferences } from '../../../shared-ui'
import { post, publicError, useDomainResource } from '../../resource'
import { projectPath, projectTag, type ProjectInventory } from '../../workspace/projects'
import { workflowDraft, type DraftResult } from './workflowDraft'
import '../../domain.css'

const route = useRouter()
const { locale, t } = useUiPreferences()
const say = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const dialog = ref<HTMLDialogElement>()
const prompt = ref('')
const projectId = ref('')
const loading = ref(false)
const error = shallowRef<unknown>()
const projects = useDomainResource<ProjectInventory>(projectPath, projectTag)
let pending: { prompt: string; project: string; id: string } | undefined

function open(initialPrompt = '', project = '') {
  prompt.value = initialPrompt
  projectId.value = project
  error.value = undefined
  dialog.value?.showModal()
}

async function generate() {
  const text = prompt.value.trim()
  if (!text || loading.value) return
  loading.value = true
  error.value = undefined
  if (pending?.prompt !== text || pending.project !== projectId.value) {
    pending = { prompt: text, project: projectId.value, id: crypto.randomUUID() }
  }
  try {
    const result = await post<DraftResult>('/api/workflows/draft', {
      prompt: text, ...(projectId.value ? { projectId: projectId.value } : {}), requestId: pending.id,
    }, ['platform-inbox'])
    workflowDraft.value = result
    const query = result.run
      ? { view: 'workflows', runId: result.run.id }
      : { view: 'workflows', draftId: result.graph.id }
    await route.push({ path: '/tasks', query })
    dialog.value?.close()
    pending = undefined
  } catch (cause) { error.value = cause }
  finally { loading.value = false }
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="sh-card draft-dialog" data-testid="workflow-draft-dialog" :aria-label="say('生成工作流草稿', 'Generate workflow draft')"
    @cancel="loading && $event.preventDefault()">
    <form class="domain-section" @submit.prevent="generate">
      <h2 class="domain-row"><Sparkles :size="18" />{{ say('生成工作流草稿', 'Generate workflow draft') }}</h2>
      <p>{{ say('描述目标、需要检查的结果和参与的角色。', 'Describe the goal, expected checks, and roles involved.') }}</p>
      <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
      <label class="domain-field">{{ say('目标', 'Goal') }}
        <textarea v-model="prompt" class="domain-input" data-testid="workflow-draft-prompt" rows="5" maxlength="4000" required autofocus />
      </label>
      <label class="domain-field">{{ t('workbench.projects') }}
        <select v-model="projectId" class="domain-input"><option value="">{{ say('此草稿不绑定项目', 'No project for this draft') }}</option>
          <option v-for="project in projects.data.value?.workspaces" :key="project.projectId" :value="project.projectId">{{ project.projectId }}</option>
        </select>
      </label>
      <div class="domain-actions">
        <button class="domain-button" type="submit" data-tone="brand" data-testid="workflow-draft-submit" :disabled="loading || !prompt.trim()">{{ loading ? t('common.loading') : say('生成草稿', 'Generate draft') }}</button>
        <button class="domain-button" type="button" :disabled="loading" @click="dialog?.close()">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.draft-dialog { width:min(500px,calc(100vw - 30px)); padding:0; color:var(--sh-text); }
.draft-dialog::backdrop { background:rgb(15 23 42 / 55%); }
</style>
