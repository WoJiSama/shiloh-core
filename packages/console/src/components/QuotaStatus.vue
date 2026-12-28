<script setup lang="ts">
import { NCard, NEmpty, NTag } from 'naive-ui'
import type { QuotaSummary } from '../lib/taskCenterApi'

defineProps<{summary:QuotaSummary}>()
const labels:Record<string,string> = {
  supported:'已验证',unsupported:'不支持',temporarily_unavailable:'暂不可用',unknown:'未知',
  idle:'空闲',running:'运行中',managed:'已管理',drifted:'配置已变化',uninitialized:'待初始化',
  weekly:'每周','5h':'五小时',minute:'每分钟'
}
function format(at:number|null) {return at===null?'未知':new Date(at).toLocaleString('zh-CN')}
</script>
<template>
  <section class="usage" aria-label="额度与档案">
    <p>按共享主体分别统计请求或作业次数。官方数据已覆盖的用量不再计入观测与估算。</p>
    <p v-if="summary.suggestion">当前可选档案 {{ summary.suggestion.profileId }} · {{ summary.suggestion.deviceId }}，切换档案需重新审批。</p>
    <NEmpty v-if="!summary.windows.length" description="尚未记录已核验的额度窗口" />
    <NCard v-for="w of summary.windows" :key="JSON.stringify([w.provider,w.quotaSubjectId,w.modelGroup,w.windowKind,w.windowIdentity])" size="small">
      <h3>{{ w.provider }} · {{ w.quotaSubjectId }} · {{ w.modelGroup }} · {{ labels[w.windowKind] || w.windowKind }}</h3>
      <dl>
        <div><dt>官方已用</dt><dd>{{ w.officialUsed ?? '未知' }}</dd></div>
        <div><dt>本地观测</dt><dd>{{ w.observedUsed }}</dd></div>
        <div><dt>本地估算</dt><dd>{{ w.estimatedUsed }}</dd></div>
        <div><dt>在途预留</dt><dd>{{ w.inFlight }}</dd></div>
        <div><dt>可调度 / 上限</dt><dd>{{ w.remaining }} / {{ w.limit ?? '未知' }}</dd></div>
      </dl>
      <small>窗口截止 {{ format(w.resetAt) }} <span v-if="w.cooldownUntil"> · 冷却至 {{ format(w.cooldownUntil) }}</span></small>
    </NCard>
    <h3>按版本核验的设备能力</h3>
    <p v-if="!summary.capabilities.length">暂无实测记录，隔离能力未知。</p>
    <div v-for="c of summary.capabilities" :key="[c.deviceId,c.provider,c.version,c.capability].join('/')">
      <NTag size="small">{{ labels[c.support] || '未知' }}</NTag>
      {{ c.deviceId }} · {{ c.provider }} {{ c.version }} · {{ c.capability }} · {{ format(c.verifiedAt) }}
    </div>
    <div v-for="d of summary.devices" :key="d.deviceId">
      {{ d.deviceId }} · agy {{ d.version }} · {{ labels[d.processState] }} · {{ labels[d.configState] }} · 设备上报于 {{ format(d.receivedAt) }}
    </div>
  </section>
</template>
<style scoped>
.usage {display:grid;gap:12px;overflow-wrap:anywhere;min-width:0}
h3,p,dd {margin:0}
h3 {font-size:15px}
dl {display:grid;grid-template-columns:repeat(auto-fit,minmax(95px,1fr));gap:10px}
dd {font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
dt,small {font-size:12px;opacity:.8}
</style>
