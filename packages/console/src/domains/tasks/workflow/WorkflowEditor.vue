<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useRoute } from 'vue-router'
import { Play, Workflow, Monitor, ShieldCheck, Save, Undo2, Redo2, Scan, Wand2, Upload, Download, Plus, Minus, GitBranch, UserRoundCheck, CircleCheck, Copy, Check } from 'lucide-vue-next'
import type { WorkflowDefinition, WorkflowGraph, WorkflowDecision, WorkflowNode, WorkflowRun } from '../../../../../core/contracts/workflows.js'
import { useUiPreferences } from '../../../shared-ui'
import { api } from '../../../lib/api'
import { post, publicError } from '../../resource'
import WorkflowCanvas from './WorkflowCanvas.vue'
import WorkflowPanel from './WorkflowPanel.vue'
import WorkflowWatch from './WorkflowWatch.vue'
import { localizeWorkflowTemplate } from './templateLocale'
import { layoutGraph } from './canvasGeometry'

const { locale, theme } = useUiPreferences()
const en = computed(()=>locale.value==='en-US')
const dark = computed(()=>theme.value==='dark')
const t = (zh:string, english:string) => en.value ? english : zh
const route=useRoute()
const base='/api/workflows'
const draft=shallowRef<WorkflowGraph>()
const definition=shallowRef<WorkflowDefinition>()
const definitions=shallowRef<WorkflowDefinition[]>([])
const templates=shallowRef<WorkflowGraph[]>([])
const selected=ref('')
const running=ref(false)
const run=shallowRef<WorkflowRun>()
const runs=shallowRef<WorkflowRun[]>([])
const graph=computed(()=>{
  const source=running.value && run.value ? run.value.graph : draft.value
  return source && localizeWorkflowTemplate(source,en.value)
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
  selected.value=g.nodes.find(n=>n.kind==='cli')?.id??''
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
  const requested=route.query.runId
  if(typeof requested==='string'){
    const current=await api<WorkflowRun>(base+'/run?runId='+encodeURIComponent(requested))
    await load(current.graph,result.definitions.find(item=>item.graph.id===current.workflowId))
    run.value=current
    running.value=true
    return
  }
  const saved=result.definitions[0]
  await load(saved?.graph??templates.value[0]!,saved)
}
function revoke() {
  const item=definition.value
  if (!item || expired) return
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
function add(kind:WorkflowNode['kind']){
  const g=draft.value
  if(!g)return
  const labels={cli:t('电脑 CLI','Computer CLI'),if:t('条件判断','Condition'),approval:t('人工确认','Owner approval'),finish:t('汇总完成','Finish'),agent:t('智能体','Agent'),trigger:t('触发起点','Trigger')}
  const id='node-'+crypto.randomUUID().slice(0,10)
  const node:WorkflowNode={id,kind,label:labels[kind],x:160+(g.nodes.length%4)*240,y:Math.max(...g.nodes.map(n=>n.y??0))+160}
  if(kind==='cli'){node.target={tool:'codex',deviceId:'select-device',workspaceId:'select-workspace',permission:'read-only'};node.goal=t('检查当前改动','Review current changes')}
  if(kind==='if'){node.condition={kind:'exit-code',expected:0};node.loopLimit=2}
  if(kind==='agent') node.agentId='shiloh'
  edit({...g,nodes:[...g.nodes,node]})
  selected.value=id
  void nextTick(()=>canvas.value?.fit())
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
  if(!window.confirm(t('允许此版本在所选电脑和工作区内自动执行写入步骤，有效期 24 小时。编辑即撤销。','Allow writes for this version on its selected computers and workspaces for 24 hours? Any edit revokes this permission.')))return
  bind(await post<WorkflowDefinition>(base+'/grant',{workflowId:item.graph.id,hash:item.hash,expectedGeneration:item.grantGeneration,expiresMs:Date.now()+86400000}))
}
async function start(){
  await save()
  const current=await post<WorkflowRun>(base+'/trigger',{workflowId:draft.value!.id,requestId:crypto.randomUUID()})
  run.value=current
  runs.value=[current,...runs.value]
  running.value=true
}
async function refresh(){
  const id=run.value?.id
  if(!running.value||!id||busy.value)return
  try{const current=await api<WorkflowRun>(base+'/run?runId='+encodeURIComponent(id))
    if(run.value?.id===id && !busy.value)run.value=current
  }catch(e){error.value=publicError(locale.value,e)}
}
async function decide(decision:WorkflowDecision){
  if(!run.value||!window.confirm(t('确认执行此裁决？','Confirm this decision?')))return
  run.value=await post<WorkflowRun>(base+'/decide',{runId:run.value.id,decision})
}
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
  await navigator.clipboard.writeText(id)
  copiedId.value=id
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
    <div class="editor-bar">
      <span class="brand"><Workflow :size="18" /></span>
      <select data-testid="workflow-template" :aria-label="t('内置模板','Templates')" :value="templateId" :disabled="busy" @change="selectTemplate">
        <option disabled value="">{{ t('从模板新建','New from template') }}</option>
        <option v-for="g in templates" :key="g.id" :value="g.id">{{ display(g) }}</option>
      </select>
      <select v-if="definitions.length" data-testid="workflow-saved" :disabled="busy" :aria-label="t('已存工作流','Saved workflows')" :value="definition?.graph.id??''" @change="perform(async()=>{const d=definitions.find(d=>d.graph.id===($event.target as HTMLSelectElement).value);if(d)await load(d.graph,d)})">
        <option value="">{{ t('已存工作流','Saved workflows') }}</option>
        <option v-for="d in definitions" :key="d.graph.id" :value="d.graph.id">{{ display(d.graph) }}</option>
      </select>
      <div class="switch">
        <button :class="{active:!running}" data-testid="workflow-edit-mode" @click="changeMode(false)">{{ t('编排画布','Edit') }}</button>
        <button :class="{active:running}" data-testid="workflow-live-mode" :disabled="!run" @click="changeMode(true)">{{ t('运行实况','Live run') }}</button>
      </div>
      <span class="spacer"/>
      <button data-testid="workflow-save" :disabled="busy||running" @click="perform(save)"><Save :size="14"/>{{ dirty?t('保存','Save'):t('已保存','Saved') }}</button>
      <button data-testid="workflow-grant" :class="{permitted:granted}" :disabled="busy||running" @click="perform(grant)"><ShieldCheck :size="14"/>{{ granted?t('撤销授权','Revoke'):t('预授权','Preapprove') }}</button>
      <button class="primary" data-testid="workflow-run" :disabled="busy||running" @click="perform(start)"><Play :size="14"/>{{ t('运行','Run') }}</button>
    </div>
    <p v-if="error" class="domain-error" role="alert">{{ error }} <button @click="perform(initialize)">{{ t('重新载入','Reload') }}</button></p>
    <div v-if="graph" class="surface">
      <div class="drawing">
        <nav ref="toolbar" class="tools" :aria-label="t('画布工具','Canvas tools')">
          <template v-if="!running">
            <button data-testid="workflow-add-cli" @click="add('cli')"><Monitor :size="15"/>{{ t('电脑 CLI','Computer CLI') }}</button>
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
          @change="editView" @select="selected=$event" @watch="watchId=$event"/>
        <footer>
          <input v-if="!running" :disabled="busy" class="flow-name" data-testid="workflow-title" :aria-label="t('工作流名称','Workflow name')"
            :value="graph.title" maxlength="128" @change="rename" @keydown.enter="($event.target as HTMLInputElement).blur()">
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
      <WorkflowPanel :graph="graph" :selected="selected" :run="run" :running="running" :en="en" :dark="dark"
        @change="editView" @remove="remove" @watch="watchId=$event" @decide="perform(()=>decide($event))"/>
    </div>
    <WorkflowWatch v-if="watchId&&running&&run" :node-id="watchId" :run-id="run.id" :en="en" :dark="dark" @close="watchId=''"/>
  </section>
</template>

<style scoped>
.editor { --wf-line:#dfe5ee;--wf-ink:#1d2b42;--wf-muted:#5c6d86;--wf-soft:#edf2f9;--wf-bg:#fff;--wf-blue:#2259cd;display:grid;gap:12px;color:var(--wf-ink);min-width:0 }
.dark {--wf-line:#343b52;--wf-ink:#edf1ff;--wf-muted:#adbad3;--wf-soft:#202840;--wf-bg:#151826;--wf-blue:#91baff;color-scheme:dark}
.editor-bar,.tools,footer,.switch,button {display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.editor-bar {gap:10px}
.brand {color:var(--wf-blue);display:inline-flex}
button,select {border-radius:8px;min-height:32px;border:1px solid var(--wf-line);background:var(--wf-bg);padding:6px 10px;cursor:pointer;color:inherit;font:inherit;font-size:13px;font-weight:550}
button:hover:not(:disabled),select:hover {border-color:var(--wf-blue);color:var(--wf-blue)}
button:disabled {opacity:.45;cursor:default}
select {max-width:220px}
button.primary {background:#2259cd;color:white;border-color:transparent;padding-inline:15px}
button.primary:hover:not(:disabled){background:#1847ac;color:white}
button.permitted {color:#158054}
.switch {padding:3px;border-radius:10px;background:var(--wf-soft);gap:1px}
.switch button {background:none;border:0;min-height:28px;border-radius:7px;padding:4px 12px}
.switch .active {background:var(--wf-bg);box-shadow:0 1px 3px #131e3321;color:var(--wf-blue)}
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
@media (max-width:960px){.surface{grid-template-columns:1fr}.drawing :deep(.workflow-canvas){height:460px}}
</style>
