<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Play, Monitor, ShieldCheck, Save, Undo2, Redo2, Scan, Wand2, Upload, Download, Plus, Minus, GitBranch, UserRoundCheck, CircleCheck, Copy, Check } from 'lucide-vue-next'
import type { WorkflowDefinition, WorkflowGraph, WorkflowDecision, WorkflowBinding, WorkflowLane, WorkflowNode, WorkflowRun } from '../../../../../core/contracts/workflows.js'
import { useUiPreferences } from '../../../shared-ui'
import { api } from '../../../lib/api'
import { confirmAction } from '../../../lib/confirmDialog'
import { copyText } from '../../../lib/copyText'
import { post, publicError, useDomainResource } from '../../resource'
import WorkflowCanvas from './WorkflowCanvas.vue'
import WorkflowPanel from './WorkflowPanel.vue'
import WorkflowWatch from './WorkflowWatch.vue'
import { localizeWorkflowTemplate } from './templateLocale'
import WorkflowLanePanel from './WorkflowLanePanel.vue'
import WorkflowRunTree from './WorkflowRunTree.vue'
import LaneBindingFields from './LaneBindingFields.vue'
import { workflowDraft } from './workflowDraft'
import { projectPath, projectTag, type ProjectInventory } from '../../workspace/projects'
import { firstLaneY, layoutGraph, laneWidth } from './canvasGeometry'

const { locale, theme } = useUiPreferences()
const en = computed(()=>locale.value==='en-US')
const dark = computed(()=>theme.value==='dark')
const t = (zh:string, english:string) => en.value ? english : zh
const route=useRoute()
const router=useRouter()
const projects=useDomainResource<ProjectInventory>(projectPath,projectTag)
const base='/api/workflows'
const draft=shallowRef<WorkflowGraph>()
const definition=shallowRef<WorkflowDefinition>()
const definitions=shallowRef<WorkflowDefinition[]>([])
const templates=shallowRef<WorkflowGraph[]>([])
const selected=ref('')
const selectedLaneId=ref('')
const selectedLane=computed(()=>draft.value?.lanes?.find(lane=>lane.id===selectedLaneId.value))
const laneIndex=computed(()=>draft.value?.lanes?.findIndex(lane=>lane.id===selectedLaneId.value)??-1)
const projectRepositories=computed(()=>{
  const project=projects.data.value?.workspaces.find(item=>item.projectId===draft.value?.projectId)
  return projects.data.value?.repositories.filter(item=>project?.repositoryIds.includes(item.repositoryId))??[]
})
const runDialog=ref<HTMLDialogElement>()
const runMode=ref<''|'review'|'auto'|'fast'>('')
const runBindings=shallowRef<Record<string,WorkflowBinding>>({})
const expandedBinding=ref('')
let triggerRequestId:string|undefined
const running=ref(false)
const run=shallowRef<WorkflowRun>()
const runs=shallowRef<WorkflowRun[]>([])
const graph=computed(()=>{
  const source=running.value && run.value ? run.value.graph : draft.value
  if(!source)return undefined
  const plan=running.value?run.value?.plan:undefined
  const view=plan&&source.lanes?{...source,lanes:source.lanes.map(lane=>({...lane,binding:plan.bindings[lane.id]??lane.binding}))}:source
  return localizeWorkflowTemplate(view,en.value)
})
const watchId=ref('')
const canvas=ref<InstanceType<typeof WorkflowCanvas>>()
const input=ref<HTMLInputElement>()
const format=ref<'json'|'yaml'>('json')
const undo=shallowRef<WorkflowGraph[]>([])
const redo=shallowRef<WorkflowGraph[]>([])
const error=ref('')
const dirty=ref(false)
const copiedId=ref('')
const templateId=computed(()=>!definition.value && templates.value.some(g=>g.id===draft.value?.id)?draft.value?.id:'')
const busy=ref(false)
const toolbar=ref<HTMLElement>()
let interval:ReturnType<typeof setInterval>|undefined
let revoking:Promise<void>|undefined
let expired=false
const granted=computed(()=>!dirty.value && (definition.value?.grantExpiresMs ?? 0)>Date.now())
function display(g:WorkflowGraph) {return localizeWorkflowTemplate(g,en.value).title}
// Locale switches never edit an approved graph. Keep the original text for every unedited field.
function editView(next:WorkflowGraph) {
  const source=draft.value, view=graph.value
  if (!source || !view) return
  const nodes=next.nodes.map(n=>{
    const original=source.nodes.find(item=>item.id===n.id)
    const visible=view.nodes.find(item=>item.id===n.id)
    if(!original||!visible)return n
    const result={...n}
    if(n.label===visible.label)result.label=original.label
    if(n.goal===visible.goal && original.goal!==undefined)result.goal=original.goal
    if(JSON.stringify(n.condition)===JSON.stringify(visible.condition) && original.condition)result.condition=original.condition
    return result
  })
  edit({...next,nodes,title:next.title===view.title?source.title:next.title})
}
async function perform(action:()=>Promise<void>) {
  if(busy.value) return
  busy.value=true
  error.value=''
  try { await action() } catch(e){error.value=publicError(locale.value,e)} finally {busy.value=false}
}
function bind(item:WorkflowDefinition) {
  definition.value=item
  definitions.value=[item,...definitions.value.filter(d=>d.graph.id!==item.graph.id)]
}
async function load(g:WorkflowGraph, saved?:WorkflowDefinition) {
  await revoking
  draft.value=saved?.graph??g
  definition.value=saved
  dirty.value=!saved
  expired=false
  selected.value=g.nodes.find(n=>n.kind==='cli'||n.kind==='action')?.id??''
  selectedLaneId.value=''
  undo.value=[]
  redo.value=[]
  watchId.value=''
  running.value=false
  run.value=undefined
  runs.value=[]
  await nextTick()
  canvas.value?.fit()
  if(saved){
    const history=await api<{runs:WorkflowRun[]}>(base+'/runs?workflowId='+encodeURIComponent(g.id))
    if(draft.value?.id===g.id) { runs.value=history.runs;run.value=history.runs[0] }
  }
}
async function initialize(){
  const result=await api<{definitions:WorkflowDefinition[];templates:WorkflowGraph[]}>(base)
  templates.value=result.templates.map(g=>layoutGraph(localizeWorkflowTemplate(g,en.value)))
  definitions.value=result.definitions
  const draftId=route.query.draftId
  if(typeof draftId==='string'){
    const pending=workflowDraft.value
    if(pending?.graph.id===draftId){
      workflowDraft.value=undefined
      await load(pending.graph,pending.definition)
    }else{
      const external=await api<{graph:WorkflowGraph}>(base+'/draft?id='+encodeURIComponent(draftId))
      await load(external.graph,result.definitions.find(item=>item.graph.id===external.graph.id))
    }
    return
  }
  const requested=route.query.runId
  if(typeof requested==='string'){
    const current=await api<WorkflowRun>(base+'/run?runId='+encodeURIComponent(requested))
    await load(current.graph,result.definitions.find(item=>item.graph.id===current.workflowId))
    if(!runs.value.some(item=>item.id===current.id))runs.value=[current,...runs.value]
    run.value=current
    const step=current.steps.find(item=>item.id===route.query.stepId)
    if(step)selected.value=step.nodeId
    running.value=true
    await nextTick()
    canvas.value?.fit()
    return
  }
  const saved=result.definitions[0]
  if(saved)await load(saved.graph,saved)
  else if(route.query.editor==='classic' && templates.value[0])await load(templates.value[0])
  else await newLaneWorkflow()
}
function revoke() {
  const item=definition.value
  if (!item || expired || item.graph.version===2 || !item.grantExpiresMs && !revoking) return
  definition.value={...item,grantExpiresMs:0}
  revoking=(revoking ?? Promise.resolve()).then(async()=>{
    const current=definition.value
    if(expired || !current || current.graph.id!==item.graph.id)return
    const updated=await post<WorkflowDefinition>(base+'/revoke',{workflowId:item.graph.id,expectedGeneration:current.grantGeneration})
    if(definition.value?.graph.id===updated.graph.id)bind(updated)
  })
    .catch(e=>{expired=true;error.value=publicError(locale.value,e)})
}
function edit(next:WorkflowGraph,remember=true){
  if(!draft.value || running.value || busy.value || JSON.stringify(next)===JSON.stringify(draft.value)) return
  if(remember){undo.value=[...undo.value.slice(-79),draft.value];redo.value=[]}
  revoke()
  draft.value=next
  dirty.value=true
}
function history(back:boolean){
  if(!draft.value||running.value||busy.value)return
  const [from,to]=back?[undo,redo]:[redo,undo]
  const item=from.value.at(-1)
  if(!item)return
  to.value=[...to.value,draft.value]
  from.value=from.value.slice(0,-1)
  edit(item,false)
}
async function newLaneWorkflow() {
  const id='workflow-'+crypto.randomUUID()
  const graph:WorkflowGraph={
    version:2,id,title:t('新工作流', 'New workflow'),
    lanes:[{id:'system',label:t('系统', 'System'),binding:{kind:'system'}}],
    nodes:[
      {id:'trigger',kind:'trigger',label:t('手动触发', 'Manual trigger'),laneId:'system',y:firstLaneY,triggerMode:'manual'},
      {id:'finish',kind:'finish',label:t('完成', 'Finish'),laneId:'system',y:firstLaneY+110},
    ],
    edges:[{id:'start-finish',from:'trigger',to:'finish'}],
    limits:{maxSteps:30,maxBudget:30,maxTimeMs:3600000},
  }
  await load(layoutGraph(graph))
  selectedLaneId.value='system'
}
async function convert() {
  if(!draft.value||draft.value.version===2)return
  const converted=await post<WorkflowGraph>(base+'/convert',{graph:draft.value})
  // Conversion preserves the source ID. Save it as the next revision when editing an existing definition.
  undo.value=[...undo.value,draft.value]
  redo.value=[]
  revoke()
  draft.value=layoutGraph(converted)
  dirty.value=true
  selected.value=''
  selectedLaneId.value=converted.lanes?.[0]?.id??''
  await nextTick()
  canvas.value?.fit()
}
function addLane(){
  const current=draft.value
  if(!current?.lanes||current.lanes.length>=16)return
  const lane:WorkflowLane={id:'lane-'+crypto.randomUUID().slice(0,10),label:t('新泳道', 'New lane'),binding:{kind:'system'}}
  edit({...current,lanes:[...current.lanes,lane]})
  selectedLaneId.value=lane.id
  selected.value=''
  void nextTick(()=>canvas.value?.fit())
}
function patchLane(lane:WorkflowLane){
  const graph=draft.value
  if(graph?.lanes)edit({...graph,lanes:graph.lanes.map(item=>item.id===lane.id?lane:item)})
}
function moveLane(id:string,destination:number){
  const graph=draft.value
  const lanes=[...graph?.lanes??[]]
  const from=lanes.findIndex(lane=>lane.id===id)
  if(!graph||from<0||destination<0||destination>=lanes.length||from===destination)return
  const [lane]=lanes.splice(from,1)
  lanes.splice(destination,0,lane!)
  edit({...graph,lanes})
}
function removeLane(){
  const graph=draft.value,id=selectedLaneId.value
  if(!graph?.lanes||graph.lanes.length<=1||graph.nodes.some(node=>node.laneId===id||node.coordinator?.laneIds.includes(id)))return
  edit({...graph,lanes:graph.lanes.filter(lane=>lane.id!==id)})
  selectedLaneId.value=''
}
function selectLane(id:string){
  if(running.value)return
  selected.value=''
  selectedLaneId.value=id
}
function add(kind:WorkflowNode['kind']){
  const g=draft.value
  if(!g)return
  const labels={cli:t('电脑 CLI', 'Computer CLI'),if:t('条件判断', 'Condition'),approval:t('人工确认', 'Owner approval'),finish:t('完成', 'Finish'),agent:t('智能体', 'Agent'),trigger:t('触发', 'Trigger'),action:t('操作', 'Action'),coordinator:t('协调任务', 'Coordinator'),notify:t('通知', 'Notification')}
  const id='node-'+crypto.randomUUID().slice(0,10)
  const node:WorkflowNode={id,kind,label:labels[kind],x:160+(g.nodes.length%4)*240,y:Math.max(...g.nodes.map(n=>n.y??0))+160}
  if(kind==='cli'){node.target={tool:'codex',deviceId:'select-device',workspaceId:'select-workspace',permission:'read-only'};node.goal=t('检查当前改动', 'Review current changes')}
  if(kind==='if'){node.condition={kind:'exit-code',expected:0};node.loopLimit=2}
  if(kind==='agent')node.agentId='shiloh'
  if(kind==='action')node.goal=t('检查当前改动','Review current changes')
  if(kind==='coordinator')node.goal=t('总结项目状态','Summarize the project status')
  if(g.version===2){
    const preferred=kind==='action' ? g.lanes?.find(lane=>['cli','role','model'].includes(lane.binding.kind)) : undefined
    const context=selectedLane.value??g.lanes?.find(l=>l.id===g.nodes.find(n=>n.id===selected.value)?.laneId)
    const lane=kind==='action' && (!context || ['system','human'].includes(context.binding.kind))
      ? preferred : context??g.lanes?.[0]
    if(!lane)return
    node.laneId=lane.id
    node.x=(g.lanes?.indexOf(lane)??0)*laneWidth
    node.y=Math.max(firstLaneY-132,...g.nodes.filter(n=>n.laneId===lane.id).map(n=>n.y??firstLaneY))+132
    if(kind==='coordinator'){
      const candidates=g.lanes?.filter((item)=>item.id!==lane.id&&['cli','role','model'].includes(item.binding.kind))??[]
      node.coordinator={
        laneIds:candidates.map(item=>item.id),
        deviceIds:[...new Set(candidates.flatMap(item=>item.binding.kind==='cli'?[item.binding.target.deviceId]:item.binding.kind==='role'&&item.binding.deviceId?[item.binding.deviceId]:[]))],
        tools:[...new Set(candidates.flatMap(item=>item.binding.kind==='cli'?[item.binding.target.tool]:[]))],
        maxChildren:3,maxParallel:2,maxBudget:10,maxQuestions:2,
      }
    }
  }
  edit({...g,nodes:[...g.nodes,node]})
  selectedLaneId.value=''
  selected.value=id
  void nextTick(()=>canvas.value?.fit())
}
function project(value:string){
  const graph=draft.value
  if(!graph)return
  const {projectId:_,...rest}=graph
  const lanes=graph.lanes?.map(lane=>{
    if(lane.binding.kind!=='cli')return lane
    const {repositoryId:__,...binding}=lane.binding
    return {...lane,binding}
  })
  edit({...rest,...(lanes?{lanes}:{}),...(value?{projectId:value}:{})})
}
function remove(){
  const g=draft.value,id=selected.value
  if(!g||!id||g.nodes.some(n=>n.id===id&&n.kind==='trigger'))return
  edit({...g,nodes:g.nodes.filter(n=>n.id!==id),edges:g.edges.filter(e=>e.id!==id&&e.from!==id&&e.to!==id)})
  selected.value=''
}
function keyboard(event:KeyboardEvent) {
  if(event.key==='Escape'){canvas.value?.cancel();watchId.value='';return}
  if(running.value || event.target instanceof HTMLElement && event.target.closest('input,select,textarea,[contenteditable]'))return
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){event.preventDefault();history(!event.shiftKey)}
  if(event.key==='Delete')remove()
}
async function save(){
  await revoking
  if(!draft.value || expired) throw new Error('stale')
  if(!dirty.value && definition.value)return
  const result=await post<WorkflowDefinition>(base+'/save',{graph:draft.value,expectedRevision:definition.value?.revision??0})
  bind(result)
  draft.value=result.graph
  dirty.value=false
}
async function grant(){
  if(granted.value){revoke();await revoking;return}
  await save()
  const item=definition.value!
  const confirmed = await confirmAction({
    title: t('预授权','Preapprove'),
    message: t('允许此版本在所选电脑和工作区内自动执行写入步骤，有效期 24 小时。编辑即撤销。','Allow writes for this version on its selected computers and workspaces for 24 hours? Any edit revokes this permission.'),
    confirmText: t('预授权','Preapprove'),
    cancelText: t('取消','Cancel'),
  })
  if(!confirmed)return
  bind(await post<WorkflowDefinition>(base+'/grant',{workflowId:item.graph.id,hash:item.hash,expectedGeneration:item.grantGeneration,expiresMs:Date.now()+86400000}))
}
function configureRun(){
  if(draft.value?.version!==2){void perform(start);return}
  runMode.value=''
  runBindings.value={}
  expandedBinding.value=''
  triggerRequestId=undefined
  runDialog.value?.showModal()
}
async function start(){
  await save()
  const item=definition.value!
  triggerRequestId??=crypto.randomUUID()
  const current=await post<WorkflowRun>(base+'/trigger',{
    workflowId:item.graph.id,requestId:triggerRequestId,
    ...(item.graph.version===2?{revision:item.revision,hash:item.hash,bindings:runBindings.value,...(runMode.value?{mode:runMode.value}:{})}:{}),
  },['platform-inbox','workflow-children','projects'])
  triggerRequestId=undefined
  runDialog.value?.close()
  run.value=current
  runs.value=[current,...runs.value]
  running.value=true
  if(current.graph.version===2)await router.replace({query:{view:'workflows',runId:current.id}})
}
async function refresh(){
  const id=run.value?.id
  if(!running.value||!id||busy.value)return
  try{const current=await api<WorkflowRun>(base+'/run?runId='+encodeURIComponent(id))
    if(run.value?.id===id && !busy.value)run.value=current
  }catch(e){error.value=publicError(locale.value,e)}
}
async function decide(decision:WorkflowDecision){
  if(!run.value)return
  if(decision.action!=='answer'){
    const confirmed = await confirmAction({
      title: t('确认裁决','Confirm decision'),
      message: t('确认执行此裁决？','Confirm this decision?'),
      confirmText: t('确认','Confirm'),
      cancelText: t('取消','Cancel'),
    })
    if(!confirmed)return
  }
  const id=run.value.id
  try {
    run.value=await post<WorkflowRun>(base+'/decide',{runId:id,decision},['platform-inbox','workflow-children'])
  } catch(cause) {
    const current=await api<WorkflowRun>(base+'/run?runId='+encodeURIComponent(id)).catch(()=>undefined)
    if(current && run.value?.id===id)run.value=current
    throw cause
  }
}
watch(()=>[route.query.runId,route.query.draftId,route.query.stepId],()=>{
  if(route.query.runId!==run.value?.id || typeof route.query.draftId==='string')void perform(initialize)
  else {
    const step=run.value?.steps.find(item=>item.id===route.query.stepId)
    if(step)selected.value=step.nodeId
  }
})
function changeMode(live:boolean){
  if(live&&!run.value)return
  watchId.value=''
  running.value=live
  void nextTick(()=>canvas.value?.fit())
}
async function receive(){
  const file=input.value?.files?.[0]
  if(!file)return
  input.value!.value=''
  if(file.size>262144||!/[.](json|ya?ml)$/i.test(file.name))throw new Error('invalid')
  const imported=await post<WorkflowGraph>(base+'/import',{source:await file.text(),format:/\.json$/i.test(file.name)?'json':'yaml'})
  const existing=definitions.value.find(item=>item.graph.id===imported.id)
  await load(existing ? {...imported,id:'import-'+crypto.randomUUID()}:imported)
}
async function download(){
  const {source}=await post<{source:string}>(base+'/export',{graph:draft.value,format:format.value})
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([source],{type:'text/plain;charset=utf-8'}))
  link.download=draft.value!.id+'.'+format.value
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}
function selectTemplate(event:Event){
  const template=templates.value.find(g=>g.id===(event.target as HTMLSelectElement).value)
  if(!template)return
  const exists=definitions.value.some(d=>d.graph.id===template.id)
  const source=localizeWorkflowTemplate(template,en.value)
  void perform(()=>load(exists ? {...source,id:'workflow-'+crypto.randomUUID(),
    title:source.title+t('（副本）',' (copy)')} : source))
}
function rename(event:Event){
  const input=event.target as HTMLInputElement
  const title=input.value.trim()
  if(!graph.value || !title || new TextEncoder().encode(title).length>256){
    input.value=graph.value?.title??''
    return
  }
  editView({...graph.value,title})
}
async function copyId(){
  if(!graph.value)return
  const id=graph.value.id
  if(await copyText(id)) copiedId.value=id
}
onMounted(()=>{
  void perform(initialize)
  window.addEventListener('keydown',keyboard)
  interval=setInterval(()=>void refresh(),1500)
})
onBeforeUnmount(()=>{clearInterval(interval);window.removeEventListener('keydown',keyboard)})
</script>

<template>
  <section class="editor" data-testid="workflow-editor" :data-run-id="run?.id" :data-granted="granted" :aria-busy="busy" :class="{dark}">
    <div class="wb-toolbar editor-bar">
      <div class="domain-actions editor-workflows">
        <select data-testid="workflow-template" :aria-label="t('内置模板','Templates')" :value="templateId" :disabled="busy" @change="selectTemplate">
          <option disabled value="">{{ t('从模板新建','New from template') }}</option>
          <option v-for="g in templates" :key="g.id" :value="g.id">{{ display(g) }}</option>
        </select>
        <select v-if="definitions.length" data-testid="workflow-saved" :disabled="busy" :aria-label="t('已存工作流','Saved workflows')" :value="definition?.graph.id??''" @change="perform(async()=>{const d=definitions.find(d=>d.graph.id===($event.target as HTMLSelectElement).value);if(d)await load(d.graph,d)})">
          <option value="">{{ t('已存工作流','Saved workflows') }}</option>
          <option v-for="d in definitions" :key="d.graph.id" :value="d.graph.id">{{ display(d.graph) }}</option>
        </select>
        <div class="switch" role="group" :aria-label="t('工作流视图', 'Workflow view')">
          <button type="button" :class="{active:!running}" :aria-pressed="!running" data-testid="workflow-edit-mode" @click="changeMode(false)">{{ t('编排画布','Edit') }}</button>
          <button type="button" :class="{active:running}" :aria-pressed="running" data-testid="workflow-live-mode" :disabled="!run" @click="changeMode(true)">{{ t('运行实况','Live run') }}</button>
        </div>
      </div>
      <div class="domain-actions editor-commands">
        <button type="button" data-testid="workflow-new-lanes" :disabled="busy" @click="perform(newLaneWorkflow)">{{ t('新建泳道工作流', 'New lane workflow') }}</button>
        <button v-if="graph && graph.version!==2 && !running" type="button" data-testid="workflow-convert" :disabled="busy" @click="perform(convert)">{{ t('转换为泳道', 'Convert to lanes') }}</button>
        <button type="button" data-testid="workflow-save" :disabled="busy||running" @click="perform(save)"><Save :size="14" aria-hidden="true"/>{{ dirty?t('保存','Save'):t('已保存','Saved') }}</button>
        <button v-if="graph?.version!==2" type="button" data-testid="workflow-grant" :class="{permitted:granted}" :disabled="busy||running" @click="perform(grant)"><ShieldCheck :size="14" aria-hidden="true"/>{{ granted?t('撤销授权','Revoke'):t('预授权','Preapprove') }}</button>
        <button class="primary" type="button" data-testid="workflow-run" :disabled="busy||running" @click="configureRun()"><Play :size="14" aria-hidden="true"/>{{ t('运行','Run') }}</button>
      </div>
    </div>
    <p v-if="error" class="domain-error" role="alert">{{ error }} <button @click="perform(initialize)">{{ t('重新载入','Reload') }}</button></p>
    <div v-if="graph" class="surface">
      <div class="drawing">
        <nav ref="toolbar" class="tools" :aria-label="t('画布工具','Canvas tools')">
          <template v-if="!running">
            <template v-if="graph.version===2">
              <button data-testid="workflow-add-lane" :disabled="(graph.lanes?.length??0)>=16" @click="addLane"><Plus :size="15"/>{{ t('新增泳道', 'Add lane') }}</button>
              <button data-testid="workflow-add-action" :disabled="!graph.lanes?.some(lane=>['cli','model','role'].includes(lane.binding.kind))" @click="add('action')">{{ t('操作', 'Action') }}</button>
              <button data-testid="workflow-add-coordinator" :disabled="!graph.lanes?.some(lane=>['cli','role','model'].includes(lane.binding.kind))" @click="add('coordinator')">{{ t('协调任务', 'Coordinator') }}</button>
              <button @click="add('notify')">{{ t('通知', 'Notification') }}</button>
            </template>
            <button v-else data-testid="workflow-add-cli" @click="add('cli')"><Monitor :size="15"/>{{ t('电脑 CLI','Computer CLI') }}</button>
            <button @click="add('if')"><GitBranch :size="15"/>IF</button>
            <button @click="add('approval')"><UserRoundCheck :size="15"/>{{ t('确认','Approval') }}</button>
            <button @click="add('finish')"><CircleCheck :size="15"/>{{ t('完成','Finish') }}</button>
            <i/>
            <button data-testid="workflow-undo" :title="t('撤销','Undo')" :disabled="!undo.length" @click="history(true)"><Undo2 :size="16"/></button>
            <button data-testid="workflow-redo" :title="t('重做','Redo')" :disabled="!redo.length" @click="history(false)"><Redo2 :size="16"/></button>
            <button data-testid="workflow-layout" :title="t('自动排版','Auto arrange')" @click="canvas?.layout()"><Wand2 :size="16"/></button>
          </template>
          <select v-else :aria-label="t('运行记录','Run history')" :value="run?.id" @change="run=runs.find(item=>item.id===($event.target as HTMLSelectElement).value);watchId=''">
            <option v-for="item in runs" :key="item.id" :value="item.id">{{ new Date(item.createdMs).toLocaleString(locale) }}</option>
          </select>
          <span class="spacer"/>
          <button :title="t('缩小','Zoom out')" @click="canvas?.zoomOut()"><Minus :size="15"/></button>
          <button :title="t('放大','Zoom in')" @click="canvas?.zoomIn()"><Plus :size="15"/></button>
          <button data-testid="workflow-fit" :title="t('居中全览','Fit to view')" @click="canvas?.fit()"><Scan :size="15"/></button>
        </nav>
        <WorkflowCanvas ref="canvas" :graph="graph" :selected="selected" :running="running" :run="run" :en="en" :dark="dark"
          @change="editView" @select="selected=$event; selectedLaneId=''" @lane="selectLane" @reorder-lane="moveLane" @watch="watchId=$event"/>
        <footer>
          <input v-if="!running" :disabled="busy" class="flow-name" data-testid="workflow-title" :aria-label="t('工作流名称','Workflow name')"
            :value="graph.title" maxlength="128" @change="rename" @keydown.enter="($event.target as HTMLInputElement).blur()">
          <label v-if="graph.version===2 && !running" class="domain-row">{{ t('项目组', 'Project') }}
            <select :value="graph.projectId??''" data-testid="workflow-project" @change="project(($event.currentTarget as HTMLSelectElement).value)">
              <option value="">{{ t('未绑定', 'Unbound') }}</option>
              <option v-for="item in projects.data.value?.workspaces" :key="item.projectId" :value="item.projectId">{{ item.projectId }}</option>
            </select>
          </label>
          <span>{{ graph.nodes.length }} {{ t('个节点','nodes') }} · {{ graph.edges.length }} {{ t('条连线','connections') }}</span>
          <button v-if="definition || running" data-testid="workflow-copy-id" :title="graph.id" @click="perform(copyId)">
            <Check v-if="copiedId===graph.id" :size="13"/><Copy v-else :size="13"/>{{ copiedId===graph.id?t('已复制编号','ID copied'):t('复制编号','Copy ID') }}
          </button>
          <span class="spacer"/>
          <template v-if="!running">
            <select v-model="format" data-testid="workflow-format" :aria-label="t('文件格式','File format')"><option value="json">JSON</option><option value="yaml">YAML</option></select>
            <button data-testid="workflow-export" @click="perform(download)"><Download :size="14"/>{{ t('导出','Export') }}</button>
            <button data-testid="workflow-import" @click="input?.click()"><Upload :size="14"/>{{ t('导入','Import') }}</button>
            <input ref="input" data-testid="workflow-file" type="file" accept=".json,.yaml,.yml" hidden @change="perform(receive)">
          </template>
        </footer>
      </div>
      <WorkflowLanePanel v-if="selectedLane && !running" :lane="selectedLane" :index="laneIndex" :total="graph.lanes?.length??0"
        :count="graph.nodes.filter(node=>node.laneId===selectedLaneId).length" :en="en" :repositories="projectRepositories"
        @change="patchLane" @move="moveLane(selectedLaneId,laneIndex+$event)" @remove="removeLane" />
      <WorkflowPanel v-else :graph="graph" :selected="selected" :run="run" :running="running" :en="en" :dark="dark"
        @change="editView" @remove="remove" @watch="watchId=$event" @decide="perform(()=>decide($event))"/>
    </div>
    <WorkflowRunTree v-if="running && run?.graph.version===2" :run="run" :busy="busy" @decide="perform(()=>decide($event))" />
    <dialog ref="runDialog" class="sh-card workflow-run-dialog" data-testid="workflow-run-dialog" :aria-label="t('配置本次运行', 'Configure run')" @cancel="busy && $event.preventDefault()">
      <form class="domain-section" @submit.prevent="perform(start)">
        <h2>{{ t('配置本次运行', 'Configure run') }}</h2>
        <label class="domain-field">{{ t('本次执行权限','Run permissions') }}
          <select v-model="runMode" data-testid="workflow-run-mode" class="domain-input" @change="triggerRequestId=undefined">
            <option value="">{{t('继承全局设置','Inherit global mode')}}</option>
            <option value="review">{{t('请求审阅','Request review')}}</option>
            <option value="auto">{{t('自动判断','Automatic')}}</option>
            <option value="fast">{{t('极速模式（受全局限制）','Turbo within global limits')}}</option>
          </select>
        </label>
        <p class="domain-muted">{{ t('替换的绑定仅用于本次运行。已保存的工作流保留原绑定。', 'Apply replacement bindings to this run only. The saved workflow keeps its bindings.') }}</p>
        <p v-if="error" role="alert" class="domain-error">{{ error }}</p>
        <div v-for="lane in draft?.lanes" :key="lane.id" class="domain-details domain-stack">
          <button type="button" :aria-expanded="expandedBinding===lane.id" @click="expandedBinding=expandedBinding===lane.id?'':lane.id">{{ lane.label }}</button>
          <template v-if="expandedBinding===lane.id">
            <LaneBindingFields :binding="runBindings[lane.id]??lane.binding" :en="en" :repositories="projectRepositories"
              @change="runBindings={...runBindings,[lane.id]:$event};triggerRequestId=undefined" />
          </template>
        </div>
        <div class="domain-actions">
          <button class="primary" type="submit" data-testid="workflow-trigger-confirm" :disabled="busy"><Play :size="14"/>{{ t('保存并运行', 'Save and run') }}</button>
          <button type="button" :disabled="busy" @click="runDialog?.close()">{{ t('取消', 'Cancel') }}</button>
        </div>
      </form>
    </dialog>
    <WorkflowWatch v-if="watchId&&running&&run" :node-id="watchId" :run-id="run.id" :en="en" :dark="dark" @close="watchId=''"/>
  </section>
</template>

<style scoped>
.editor { --wf-line:var(--sh-border);--wf-ink:var(--sh-text);--wf-muted:var(--sh-text-3);--wf-soft:var(--sh-subtle);--wf-bg:var(--sh-card);--wf-blue:var(--sh-brand);display:grid;gap:12px;color:var(--wf-ink);min-width:0 }
.dark {--wf-line:var(--sh-border);--wf-ink:var(--sh-text);--wf-muted:var(--sh-text-3);--wf-soft:var(--sh-subtle);--wf-bg:var(--sh-card);--wf-blue:var(--sh-brand);color-scheme:dark}
.tools,footer,.switch,button {display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.editor-bar {padding:8px 10px;border:1px solid var(--wf-line);border-radius:var(--sh-radius-md);background:var(--wf-bg)}
.editor-workflows,.editor-commands {min-width:0;gap:6px}
.editor-bar select {min-width:0;max-width:min(220px,100%);text-overflow:ellipsis}
.editor-bar :is(button,select):focus-visible {outline:2px solid var(--wf-blue);outline-offset:2px}
button,select {border-radius:8px;min-height:32px;border:1px solid var(--wf-line);background:var(--wf-bg);padding:6px 10px;cursor:pointer;color:inherit;font:inherit;font-size:13px;font-weight:550}
button:hover:not(:disabled),select:hover {border-color:var(--wf-blue);color:var(--wf-blue)}
button:disabled {opacity:.45;cursor:default}
select {max-width:220px}
button.primary {background:var(--sh-brand-fill);color:white;border-color:transparent;padding-inline:15px}
button.primary:hover:not(:disabled){background:var(--sh-brand-fill);filter:brightness(0.92);color:white}
button.permitted {color:var(--sh-ok)}
.switch {padding:3px;border-radius:10px;background:var(--wf-soft);gap:1px}
.switch button {background:none;border:0;min-height:28px;border-radius:7px;padding:4px 12px}
.switch .active {background:var(--wf-bg);box-shadow:var(--sh-shadow);color:var(--wf-blue)}
.surface {display:grid;grid-template-columns:minmax(0,1fr) clamp(265px,23vw,324px);gap:12px;align-items:start;min-width:0}
.drawing {background:var(--wf-bg);border:1px solid var(--wf-line);border-radius:15px;overflow:hidden;min-width:0}
.tools,footer {padding:9px 11px;gap:4px}
.tools {border-bottom:1px solid var(--wf-line)}
.tools button,footer button {border-color:transparent;background:none;padding-inline:7px}
.tools button:hover:not(:disabled),footer button:hover:not(:disabled){background:var(--wf-soft)}
.tools i {height:19px;border-left:1px solid var(--wf-line);margin-inline:6px}
.spacer {flex:1}
footer {border-top:1px solid var(--wf-line);color:var(--wf-muted);font-size:12px;padding:7px 14px}
footer select {font-size:12px;min-height:26px;padding:3px 6px}
.flow-name {width:clamp(100px,15vw,182px);min-width:0;background:var(--wf-bg);color:var(--wf-ink);border:1px solid var(--wf-line);border-radius:6px;padding:6px 8px;font:inherit;text-overflow:ellipsis}
.flow-name:focus {outline:2px solid var(--wf-blue)}
@media (max-width:480px){.editor-workflows{width:100%}.editor-bar select{flex:1 1 100%;max-width:100%}}
@media (max-width:960px){.surface{grid-template-columns:1fr}.drawing :deep(.workflow-canvas){height:460px}}
 .workflow-run-dialog { width:min(490px,calc(100vw - 30px)); max-height:86dvh; overflow:auto; padding:0; color:var(--sh-text); background:var(--sh-card); border:1px solid var(--sh-border); border-radius:var(--sh-radius); }
 .workflow-run-dialog::backdrop { background:var(--sh-backdrop); }
</style>
