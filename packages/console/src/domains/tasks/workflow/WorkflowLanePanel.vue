<script setup lang="ts">
import { ArrowLeft, ArrowRight, GripVertical } from 'lucide-vue-next'
import type { ExecutionMode, WorkflowLane } from '../../../../../core/contracts/workflows.js'
import type { ProjectRepository } from '../../workspace/projects'
import LaneBindingFields from './LaneBindingFields.vue'

const props = defineProps<{ lane: WorkflowLane; index: number; total: number; count: number; en: boolean; repositories?: ProjectRepository[] }>()
const emit = defineEmits<{ change: [lane: WorkflowLane]; move: [offset: number]; remove: [] }>()
const say = (zh: string, en: string) => props.en ? en : zh
const value = (event: Event) => (event.currentTarget as HTMLInputElement).value
function mode(event: Event) {
  const { mode: _, ...lane } = props.lane
  const next = value(event) as ExecutionMode | ''
  emit('change', next ? { ...lane, mode:next } : lane)
}
</script>

<template>
  <aside class="sh-card domain-section lane-panel" data-testid="workflow-lane-panel">
    <header class="domain-header">
      <h2 class="domain-row"><GripVertical :size="16" />{{ say('泳道设置', 'Lane settings') }}</h2>
      <div class="domain-actions">
        <button type="button" class="domain-button" :aria-label="say('左移泳道','Move lane left')" :disabled="index===0" @click="emit('move', -1)"><ArrowLeft :size="15" /></button>
        <button type="button" class="domain-button" :aria-label="say('右移泳道','Move lane right')" :disabled="index===total-1" @click="emit('move', 1)"><ArrowRight :size="15" /></button>
      </div>
    </header>
    <label class="domain-field">{{ say('泳道名称', 'Lane name') }}<input :value="lane.label" class="domain-input" data-testid="lane-name" maxlength="96" required @change="emit('change',{...lane,label:value($event).trim() || lane.label})" /></label>
    <LaneBindingFields :binding="lane.binding" :en="en" :repositories="repositories ?? []" @change="emit('change',{...lane,binding:$event})" />
    <label class="domain-field">{{ say('执行权限', 'Execution mode') }}
      <select :value="lane.mode ?? ''" class="domain-input" @change="mode">
        <option value="">{{ say('继承运行设置', 'Inherit run mode') }}</option>
        <option value="review">{{ say('请求审阅', 'Request review') }}</option>
        <option value="auto">{{ say('自动判断', 'Automatic') }}</option>
        <option value="fast">{{ say('极速模式', 'Turbo') }}</option>
      </select>
    </label>
    <label v-if="lane.binding.kind==='cli' && lane.binding.target.tool!=='agy'"><input :checked="lane.continueSession" type="checkbox" @change="emit('change',{...lane,continueSession:($event.currentTarget as HTMLInputElement).checked})" /> {{ say('沿泳道续用会话', 'Continue sessions in this lane') }}</label>
    <p class="domain-muted">{{ count }} {{ say('个步骤继承此泳道的执行配置', 'steps inherit this lane’s execution settings') }}</p>
    <button type="button" class="domain-button" data-tone="err" :disabled="count>0 || total===1" @click="emit('remove')">{{ say('删除空泳道', 'Delete empty lane') }}</button>
  </aside>
</template>

<style scoped>
.lane-panel { align-content:start; }
.lane-panel h2 { font-size:15px; }
</style>
