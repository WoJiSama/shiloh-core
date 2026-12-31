<script setup lang="ts">
import { computed } from 'vue'
import { NTag } from 'naive-ui'
import { ArrowUpRight } from 'lucide-vue-next'
import PageHeader from '../components/PageHeader.vue'
import HostRestartButton from '../components/HostRestartButton.vue'
import HostReadiness from '../components/HostReadiness.vue'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import WorkspaceTraffic from '../components/WorkspaceTraffic.vue'
import { workspace, capability, configurationLabel } from '../lib/workspace'
import { consoleRestart } from '../lib/consoleRestart'
import { useShilohText } from '../lib/shilohI18n'
const { s } = useShilohText()
import {
  workspaceFeatureEntries,
  workspaceFeaturePath,
  workspaceFeatures,
  type WorkspaceFeature
} from '../lib/navigation'
import { statusLabel } from '../lib/workspaceModel'
const props = defineProps<{ section: 'features' | 'resources' | 'runtime' | 'system' }>()
const data = workspace.data
const titles = {
  features: ['功能'],
  resources: ['资源库', '管理可复用的人设、模型与创作资源。'],
  runtime: ['运行观测', '查看请求轨迹、调用统计与 Token 用量。'],
  system: ['系统设置', '查看服务配置、运行状态与授权边界。']
}
const compatibilityFeatures = {
  features: ['commands', 'games'],
  resources: ['persona', 'ai', 'draw']
} satisfies Record<'features' | 'resources', WorkspaceFeature[]>
const entries = computed(() => {
  if (props.section === 'features' || props.section === 'resources')
    return compatibilityFeatures[props.section].map(
      (feature) => [feature, workspaceFeatures[feature]] as const
    )
  return workspaceFeatureEntries('/' + props.section)
})
</script>
<template>
  <div class="page-stack">
    <PageHeader :title="titles[section][0]" :description="titles[section][1]" />
    <section v-if="section === 'system'" class="panel" aria-labelledby="runtime-policy-title">
      <h2 id="runtime-policy-title">全局运行策略</h2>
      <JarvisSettingsPanel section="runtime" layout="categorized" />
    </section>
    <section v-if="section === 'system' && data" class="panel">
      <div class="panel-heading">
        <h2>配置与执行</h2>
        <NTag :type="data.configState.requiresRestart ? 'warning' : 'success'">{{
          configurationLabel()
        }}</NTag>
      </div>
      <p class="field-help">各设置页会说明修改何时生效。仅在提示需要重启时重启服务。保存结果待核对时请保留草稿，避免重复提交。</p>
      <HostRestartButton v-if="!consoleRestart.blocked.value && !data.configState.requiresRestart" />
      <HostReadiness />
      <details class="technical-details">
        <summary>{{ s.common.technicalDetails }}</summary>
        <dl>
          <dt>{{ s.pages.hubProcessVersion }}</dt>
          <dd>{{ data.configState.processEpoch }}</dd>
          <dt>{{ s.pages.hubLoadedRevision }}</dt>
          <dd>{{ data.configState.loadedRevision }}</dd>
          <dt>{{ s.pages.hubStoredRevision }}</dt>
          <dd>{{ data.configState.storedRevision || s.pages.hubStoredUnknown }}</dd>
        </dl>
      </details>
    </section>
    <div v-if="entries.length" class="resource-grid">
      <RouterLink
        v-for="[feature, item] in entries"
        :key="feature"
        :to="workspaceFeaturePath(feature)"
        class="panel resource-card"
        ><div class="panel-heading">
          <h2>{{ item.label }}</h2>
          <ArrowUpRight :size="18" />
        </div>
        <p>{{ item.hint }}</p>
        <NTag
          size="small"
          :type="capability(item.operation).status === 'available' ? 'success' : 'default'"
          >{{ statusLabel(capability(item.operation).status) }}</NTag
        ><small v-if="capability(item.operation).status !== 'available'">{{
          capability(item.operation).reason
        }}</small></RouterLink
      >
    </div>
    <WorkspaceTraffic v-if="section === 'runtime'" />
    <section v-if="section === 'system'" class="panel">
      <h2>能力与授权</h2>
      <p class="field-help">
        能力可见性与实际操作授权分别校验。会话操作始终绑定完整会话地址与当前版本。
      </p>
      <div v-for="item in data?.capabilities" :key="item.operation" class="capability-row">
        <span class="row-main"
          ><code>{{ item.operation }}</code
          ><small
            >{{ item.scope === 'conversation' ? '会话范围' : '实例范围' }} ·
            {{ item.effect === 'write' ? '修改' : '读取'
            }}<template v-if="item.reason">
              · {{ capability(item.operation).reason }}</template
            ></small
          ></span
        ><NTag size="small">{{ statusLabel(capability(item.operation).status) }}</NTag>
      </div>
    </section>
    <RouterLink v-if="section === 'system'" to="/robots" class="panel workspace-list-row">
      <span class="row-main">
        <strong>机器人列表</strong>
        <small>本人档案、会话与自主工作</small>
      </span>
      <ArrowUpRight :size="16" aria-hidden="true" />
    </RouterLink>
  </div>
</template>
