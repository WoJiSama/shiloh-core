<script setup lang="ts">
import {ref} from 'vue'
import {NButton,NCard,NEmpty,NAlert,useDialog} from 'naive-ui'
import {api} from '../lib/api'
import {useOpsResource} from '../lib/operations'
type Rule={id:string;repositoryId:string;targetRef:string;workspaceId:string;version:string;approved:boolean;needsReapproval?:boolean;
 source:{kind:string;events?:string[];hosts?:string[];trustedProxies?:string[];expression?:string;timezone?:string;missed?:string;retrigger?:string}}
type Report={rules:Rule[];records:{receivedAt:number;result:string;metadata:{ruleId:string;event:string;taskId:string;sha?:string}}[]}
const path='/api/automation'
const dialog=useDialog()
const {data,error,loading,refresh}=useOpsResource((signal?:AbortSignal)=>api<Report>(path,{signal,cache:'no-store'}))
const failed=ref(false)
function change(rule:Rule){
 dialog.warning({title:rule.approved?'停用规则':'授权隔离分析',
 content:[rule.id,rule.repositoryId,rule.targetRef,rule.workspaceId,JSON.stringify(rule.source),'仅核对事件元数据。不会授予文件、模型或发布权限。'].join(' · '),
 positiveText:rule.approved?'确认停用':'确认授权',negativeText:'返回',
 async onPositiveClick(){
  failed.value=false
  try{await api(path,{method:'POST',body:JSON.stringify({ruleId:rule.id,version:rule.version,approve:!rule.approved})})}
  catch {failed.value=true}
  finally{await refresh()}
 }})
}
</script>
<template>
<section class="rules" aria-label="事件规则">
 <div><NButton :loading="loading" @click="refresh">刷新投递记录</NButton></div>
 <NAlert v-if="error||failed" type="warning">请核实当前规则版本和主人权限。</NAlert>
 <NEmpty v-if="!loading&&!data?.rules.length" description="主机未配置自动化规则" />
 <NCard v-for="rule in data?.rules" :key="rule.id" size="small" :title="rule.id+' · '+rule.source.kind">
 <p>仓库 {{rule.repositoryId}} · {{rule.targetRef}} · {{rule.workspaceId}}</p>
 <p v-if="rule.source.kind==='cron'">{{rule.source.expression}} · {{rule.source.timezone}} · 错过 {{rule.source.missed}} · 重触发 {{rule.source.retrigger}} · 单实例</p>
 <p v-else>{{rule.source.hosts?.join('、')}} · /hooks/{{rule.id}} · {{rule.source.events?.join('、')}}</p>
 <p v-if="rule.needsReapproval">版本已变更，需重新确认</p>
 <NButton :disabled="loading" @click="change(rule)">{{rule.needsReapproval?'重新确认':rule.approved?'停用':'授权只读分析'}}</NButton>
 </NCard>
 <h3 v-if="data?.records.length">投递记录 · 验收另行核对</h3>
 <article v-for="(r,i) in data?.records" :key="i">
 {{new Date(r.receivedAt).toLocaleString()}} · {{r.metadata.ruleId}} · {{r.metadata.event}} · {{r.result}}
 <p>任务 {{r.metadata.taskId}} {{r.metadata.sha}}</p>
 </article>
</section>
</template>
<style scoped>.rules{display:grid;gap:12px;overflow-wrap:anywhere}p{margin:6px 0}</style>
