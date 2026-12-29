<script setup lang="ts">
import { computed } from 'vue'
import type { WorkflowBinding, WorkflowTarget, WorkflowTool } from '../../../../../core/contracts/workflows.js'
import type { ProjectRepository } from '../../workspace/projects'

const props = defineProps<{ binding: WorkflowBinding; en: boolean; repositories?: ProjectRepository[] }>()
const emit = defineEmits<{ change: [binding: WorkflowBinding] }>()
const say = (zh: string, en: string) => props.en ? en : zh
const value = (event: Event) => (event.currentTarget as HTMLInputElement).value
const cli = computed(() => props.binding.kind === 'cli' ? props.binding : undefined)
function switchKind(event: Event) {
  switch (value(event)) {
    case 'cli': emit('change', { kind:'cli', target:{ deviceId:'', workspaceId:'', tool:'codex', permission:'read-only' } }); break
    case 'role': emit('change', { kind:'role', personaId:'' }); break
    case 'model': emit('change', { kind:'model', model:'' }); break
    case 'human': emit('change', { kind:'human' }); break
    default: emit('change', { kind:'system' })
  }
}
function target(patch: Partial<WorkflowTarget>) {
  if (!cli.value) return
  const next = { ...cli.value.target, ...patch }
  if (next.tool === 'agy') { next.permission = 'read-only'; delete next.continueSession }
  if (next.permission === 'read-only') delete next.allowNativeSubagents
  emit('change', { ...cli.value, target:next })
}
function repository(event: Event) {
  if (!cli.value) return
  const { repositoryId: _, ...binding } = cli.value
  const id = value(event)
  emit('change', id ? { ...binding, repositoryId:id } : binding)
}
</script>

<template>
  <div class="domain-stack">
    <label class="domain-field">{{ say('执行主体', 'Runs on') }}
      <select :value="binding.kind" class="domain-input" data-testid="lane-binding-kind" @change="switchKind">
        <option value="system">{{ say('系统', 'System') }}</option>
        <option value="cli">{{ say('设备 CLI', 'Device CLI') }}</option>
        <option value="role">{{ say('角色', 'Role') }}</option>
        <option value="model">{{ say('模型', 'Model') }}</option>
        <option value="human">{{ say('人工', 'Human') }}</option>
      </select>
    </label>
    <template v-if="cli">
      <label class="domain-field">{{ say('设备标识', 'Device ID') }}<input :value="cli.target.deviceId" class="domain-input" data-testid="lane-device" required @change="target({deviceId:value($event)})" /></label>
      <label class="domain-field">{{ say('设备工作空间', 'Device workspace') }}<input :value="cli.target.workspaceId" class="domain-input" data-testid="lane-workspace" required @change="target({workspaceId:value($event)})" /></label>
      <label v-if="repositories?.length" class="domain-field">{{ say('项目仓库', 'Project repository') }}
        <select :value="cli.repositoryId ?? ''" class="domain-input" @change="repository">
          <option value="">{{ say('使用设备工作空间', 'Use device workspace') }}</option>
          <option v-for="item in repositories" :key="item.repositoryId" :value="item.repositoryId">{{ item.repositoryId }}</option>
        </select>
      </label>
      <label class="domain-field">{{ say('工具', 'Tool') }}
        <select :value="cli.target.tool" class="domain-input" data-testid="lane-tool" @change="target({tool:value($event) as WorkflowTool})">
          <option value="codex">Codex</option><option value="agy">Antigravity</option><option value="deepseekHarness">DeepSeek</option>
        </select>
      </label>
      <label class="domain-field">{{ say('写入范围', 'Write scope') }}
        <select :value="cli.target.permission" :disabled="cli.target.tool === 'agy'" class="domain-input" @change="target({permission:value($event) as WorkflowTarget['permission']})">
          <option value="read-only">{{ say('只读', 'Read only') }}</option><option value="worktree">{{ say('工作树', 'Worktree') }}</option><option value="approve-write">{{ say('需批准的写入', 'Approve writes') }}</option>
        </select>
      </label>
      <label v-if="repositories?.length">
        <input type="checkbox" :checked="cli.target.includeExperience !== false" @change="target({includeExperience:($event.target as HTMLInputElement).checked})" />
        {{ say('装配适用的个人经验', 'Include relevant personal experience') }}
      </label>
    </template>
    <template v-if="binding.kind === 'role'">
      <label class="domain-field">{{ say('角色标识', 'Role ID') }}<input :value="binding.personaId" class="domain-input" required @change="emit('change', {kind:'role', personaId:value($event), ...(binding.kind==='role' && binding.deviceId ? {deviceId:binding.deviceId} : {})})" /></label>
      <label class="domain-field">{{ say('指定设备（可选）', 'Device ID (optional)') }}<input :value="binding.deviceId ?? ''" class="domain-input" @change="binding.kind==='role' && emit('change', {kind:'role',personaId:binding.personaId,...(value($event)?{deviceId:value($event)}:{})})" /></label>
    </template>
    <label v-if="binding.kind === 'model'" class="domain-field">{{ say('模型标识', 'Model ID') }}
      <input :value="binding.model" class="domain-input" required @change="emit('change',{kind:'model',model:value($event)})" />
    </label>
  </div>
</template>
