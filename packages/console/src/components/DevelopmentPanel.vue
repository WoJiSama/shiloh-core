<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NAlert,NButton,NCard,NEmpty,NTag,useDialog } from 'naive-ui'
import { api } from '../lib/api'

interface Project {
 workspaceId:string;repositoryId:string;deviceId:string;write:boolean;supportsWorktree:boolean;modelComments:boolean
 trees:{worktreeId:string;taskId:string}[];targets:{remoteId:string;ref:string}[]
}
interface BlobView { kind:string;size:number;text?:string }
interface Patch {baseStart:number;headStart:number;removed:string[];added:string[]}
interface ChangeFile {path:string;head?:BlobView;base?:BlobView;patch?:Patch;workingPatch?:Patch;committedPatch?:Patch;stagedPatch?:Patch}
interface Version { head:string;snapshot:string }
interface Snapshot { version:Version;snapshot:{snapshotId:string;files:ChangeFile[];baseRevision:string;nextOffset?:number} }
interface Directory { path:string;entries:{name:string;path:string;kind:string}[];nextOffset?:number }
interface Thread {
 threadId:string;status:string;body:string;blocking:boolean;outdated:boolean
 anchor:{path:string;side:string;threadVersion:number;startLine:number;endLine:number;quote:string}
 suggestions:{body:string}[]
}
const emit=defineEmits<{ change:[] }>()
const dialog=useDialog()
const controller=new AbortController()
const url='/api/development'
const opts={cache:'no-store',redirect:'error',signal:controller.signal} as const
const projects=ref<Project[]>([])
const workspaceId=ref('')
const project=computed(()=>projects.value.find(p=>p.workspaceId===workspaceId.value))
const worktreeId=ref('main')
const busy=ref(false),notice=ref(''),problem=ref('')
const directory=ref<Directory>(), file=ref<BlobView & {path:string}>()
const snapshot=ref<Snapshot>(),threads=ref<Thread[]>([]), base=ref('')
const selected=ref<string[]>([]),message=ref(''),editor=ref(''),editing=ref('')
const sessionId=ref('default'),toModel=ref(false)
const draft=ref({path:'',side:'head',startLine:1,endLine:1,body:'',blocking:false})
const remote=ref(0),expectedRemote=ref('')
const drafts=computed(()=>threads.value.filter(t=>t.status==='Draft'&&!t.outdated))
const target=computed(()=>project.value?.targets[remote.value])
const blocks=computed(()=>threads.value.some(t=>t.status!=='Resolved'&&t.blocking))
function request<T>(action:string,data:unknown={}){
 return api<T>(url,{...opts,method:'POST',body:JSON.stringify({workspaceId:workspaceId.value,worktreeId:worktreeId.value,action,data})})
}
async function act(fn:()=>Promise<void>){
 if(busy.value)return
 busy.value=true;problem.value='';notice.value=''
 try{await fn()}catch{problem.value='操作未确认。请核对工作区版本、权限、阻断评论及任务回执，保留本地编辑。'}finally{busy.value=false}
}
async function loadProjects(){
 projects.value=await api<Project[]>(url,opts)
 if(!project.value)workspaceId.value=projects.value[0]?.workspaceId??''
}
async function loadThreads(){ threads.value=await request<Thread[]>('threads') }
function reset(){
 snapshot.value=undefined;file.value=undefined;directory.value=undefined;threads.value=[];selected.value=[]
 draft.value.path='';draft.value.body='';toModel.value=false;editing.value='';editor.value='';message.value='';base.value=''
 expectedRemote.value='';remote.value=0
}
function capture(offset=0){return act(async()=>{
 const result=await request<Snapshot>('snapshot',{...(base.value.trim()?{baseRevision:base.value.trim()}:{}),offset})
 snapshot.value=result;selected.value=[];draft.value.path='';editing.value='';editor.value=''
 await loadThreads()
})}
function browse(path='',offset=0){return act(async()=>{
 directory.value=await request<Directory>('browse',{path,offset});file.value=undefined
})}
function preview(path:string){return act(async()=>{file.value=await request<BlobView & {path:string}>('preview',{path})})}
function pick(path:string,side:'base'|'head',line:number){
 const previous=draft.value
 if(previous.path===path && previous.side===side && line>=previous.startLine && line<previous.startLine+50){
 previous.endLine=line
 }else draft.value={path,side,startLine:line,endLine:line,body:'',blocking:false}
}
function save(){return act(async()=>{
 await request('draft',{...draft.value,snapshotId:snapshot.value!.snapshot.snapshotId})
 draft.value.path='';draft.value.body='';await loadThreads()
})}
function publish(){return act(async()=>{
 const result=await request<{queued:boolean}>('publish',{threadIds:drafts.value.map(t=>t.threadId),sessionId:sessionId.value,toModel:toModel.value})
 notice.value=result.queued?'已排队。请在 5 分钟内使用指定的 Web 会话发送下一条消息。':'评论已在本地发布。'
 toModel.value=false
 await loadThreads()
})}
function resolve(thread:Thread){return act(async()=>{
 await request('resolve',{threadId:thread.threadId,threadVersion:thread.anchor.threadVersion})
 await loadThreads()
})}
const warnings:Record<string,string>={process_unverified:'无法确认进程状态',working_changes:'存在未保存的本地内容',local_commits:'存在本地提交',current_worktree:'当前工作树正在使用',worktree_unverified:'工作树状态不明'}
function mutate(kind:string,details:Record<string,unknown>={}){return act(async()=>{
 const expected=snapshot.value?.version
 if(!expected || !project.value?.write)return
 if(kind==='cleanup'){
 const preview=await request<{eligible:boolean;reason:string}>('previewCleanup')
 if(!preview.eligible){ problem.value=warnings[preview.reason]??'无法确认安全回收条件';return }
 }
 const payload=JSON.parse(JSON.stringify({expected,change:{kind,...details}}))
 const {approvalId,taskId}=await request<{approvalId:string;taskId:string}>('prepare',payload)
 if(controller.signal.aborted)return
 const names:Record<string,string>={commit:'提交已选路径',edit:'保存编辑',push:'推送到指定分支',create:'创建隔离工作树',cleanup:'移除已验证的干净工作树'}
 const allowed=await new Promise<boolean>(done=>{
 dialog.warning({title:'L2 审批 · '+names[kind],content:[project.value?.repositoryId,workspaceId.value,worktreeId.value,'任务 '+taskId,'HEAD '+expected.head,'快照 '+expected.snapshot,JSON.stringify(details)].join(' · '),
 positiveText:'确认本次操作',negativeText:'放弃',maskClosable:false,closable:false,closeOnEsc:false,onPositiveClick:()=>{done(true)},onNegativeClick:()=>{done(false)}})
 })
 if(!allowed){await request('discard',{approvalId});return}
 const result=await request<{executionId:string;result?:{worktreeId?:string}}>('approve',{...payload,approvalId})
 notice.value='回执已确认 · Run ID '+result.executionId
 if(kind==='cleanup')worktreeId.value='main'
 if(kind==='create'&&result.result?.worktreeId)worktreeId.value=result.result.worktreeId
 reset();emit('change');await loadProjects()
})}
onMounted(()=>act(loadProjects))
onUnmounted(()=>controller.abort())
</script>
<template>
 <div class="development" aria-label="工作区评审">
 <NAlert v-if="problem" type="warning">{{problem}}</NAlert>
 <NAlert v-else-if="notice" type="success">{{notice}}</NAlert>
 <NEmpty v-if="!busy && !projects.length" description="暂无获准的本机工作区。请在主机配置中指定可供评审的目录。" />
 <fieldset v-if="project" :disabled="busy">
 <div class="bar">
 <label>工作区 <select v-model="workspaceId" @change="worktreeId='main';reset()"><option v-for="p in projects" :key="p.workspaceId" :value="p.workspaceId">{{p.repositoryId}} · {{p.workspaceId}} · {{p.deviceId}}</option></select></label>
 <label>工作树 <select v-model="worktreeId" @change="reset"><option value="main">当前检出</option><option v-for="t in project.trees" :key="t.worktreeId" :value="t.worktreeId">{{t.worktreeId}}</option></select></label>
 <NTag size="small">{{project.write?'变更须审批':'只读'}}</NTag>
 </div>
 <div class="bar">
 <input v-model="base" placeholder="基准提交 SHA，默认 HEAD" aria-label="基准提交" />
 <NButton type="primary" :loading="busy" @click="capture()">查看变更</NButton>
 <NButton @click="browse()">浏览目录</NButton>
 <NButton @click="act(loadThreads)">刷新评论</NButton>
 </div>
 <NCard v-if="directory" size="small" title="只读目录">
 <div class="bar">
 <button v-if="directory.path" @click="browse(directory.path.split('/').slice(0,-1).join('/'))">上一级</button>
 <span>{{ directory.path || '/' }}</span>
 <button v-for="entry in directory.entries" :key="entry.path" @click="entry.kind==='directory'?browse(entry.path):preview(entry.path)">{{entry.name}}{{entry.kind==='directory'?'/':''}}</button>
 <button v-if="directory.nextOffset!==undefined" @click="browse(directory.path,directory.nextOffset)">下一页</button>
 </div>
 <template v-if="file"><strong>{{file.path}} · {{file.size}} B</strong><pre>{{file.text??'仅元数据 · '+file.kind}}</pre></template>
 </NCard>
 <template v-if="snapshot">
 <small>快照 {{snapshot.snapshot.snapshotId}} · 基准 {{snapshot.snapshot.baseRevision}} · HEAD {{snapshot.version.head}}</small>
 <p v-if="!snapshot.snapshot.files.length">此页无可显示的变更。</p>
 <NCard v-for="item in snapshot.snapshot.files" :key="item.path" size="small">
 <div class="bar">
 <strong>{{item.path}}</strong>
 <template v-if="project.write && item.head?.kind==='text'">
 <label><input v-model="selected" type="checkbox" :value="item.path" /> 纳入提交</label>
 <button @click="editing=item.path;editor=item.head.text??''">编辑</button>
 </template>
 </div>
 <template v-if="item.patch">
 <small>选择一行开始评论，再选同侧末行可标注范围。</small>
 <div class="patch">
 <button class="removed" v-for="(line,i) in item.patch.removed" :key="'r'+i" @click="pick(item.path,'base',item.patch.baseStart+i)"><span>− {{item.patch.baseStart+i}}</span>{{line}}</button>
 <button class="added" v-for="(line,i) in item.patch.added" :key="'a'+i" @click="pick(item.path,'head',item.patch.headStart+i)"><span>+ {{item.patch.headStart+i}}</span>{{line}}</button>
 </div>
 </template>
 <small v-else>{{item.head?.kind??item.base?.kind}} · {{item.head?.size??item.base?.size}} B</small>
 <template v-for="(patch,name) in {已提交:item.committedPatch,暂存:item.stagedPatch,未暂存:item.workingPatch}" :key="name">
 <details v-if="patch"><summary>{{name}}</summary><pre>{{[...patch.removed.map(l=>'- '+l),...patch.added.map(l=>'+ '+l)].join('\n')}}</pre></details>
 </template>
 <div v-if="editing===item.path">
 <textarea v-model="editor" rows="7" aria-label="编辑内容" />
 <NButton @click="mutate('edit',{path:item.path,content:editor})">申请保存</NButton></div>
 <div v-if="draft.path===item.path">
 <p>{{draft.side}} · {{draft.startLine}}–{{draft.endLine}}</p>
 <textarea v-model="draft.body" rows="3" aria-label="评审意见" />
 <div class="bar"><label><input type="checkbox" v-model="draft.blocking"/> 阻断提交</label>
 <NButton :disabled="!draft.body.trim()" @click="save">存为草稿</NButton>
 <button @click="draft.path=''">取消选择</button></div>
 </div>
 </NCard>
 <NButton v-if="snapshot.snapshot.nextOffset!==undefined" @click="capture(snapshot.snapshot.nextOffset)">下一页变更</NButton>
 <div class="bar" v-if="project.write">
 <input v-model="message" aria-label="提交说明" placeholder="提交说明" />
 <NButton :disabled="blocks || !selected.length || !message.trim()" @click="mutate('commit',{paths:selected,message})">申请提交</NButton>
 <NButton v-if="project.supportsWorktree && worktreeId==='main'" @click="mutate('create')">申请创建工作树</NButton>
 <NButton v-if="worktreeId!=='main'" @click="mutate('cleanup')">预览回收</NButton>
 </div>
 <div v-if="project.write && target" class="bar">
 <select v-model="remote" aria-label="推送目标"><option v-for="(t,i) in project.targets" :key="i" :value="i">{{t.remoteId}} · {{t.ref}}</option></select>
 <input v-model="expectedRemote" aria-label="预期远端提交" placeholder="预期远端 SHA，空值仅限新分支" />
 <NButton :disabled="blocks" @click="mutate('push',{...target,expectedRemote:expectedRemote||null})">申请推送</NButton>
 </div>
 </template>
 <NCard v-if="threads.length" title="评审评论" size="small">
 <article v-for="thread in threads" :key="thread.threadId">
 <strong>{{thread.anchor.path}} · {{thread.anchor.startLine}}–{{thread.anchor.endLine}}</strong>
 <span> {{thread.status}} · v{{thread.anchor.threadVersion}} </span>
 <NTag type="warning" v-if="thread.outdated">Outdated</NTag>
 <NTag type="error" v-if="thread.blocking">阻断</NTag>
 <pre>{{thread.anchor.quote}}</pre>
 <p>{{thread.body}}</p>
 <p v-for="(reply,i) in thread.suggestions" :key="i">建议 · {{reply.body}}</p>
 <button v-if="thread.status!=='Resolved'" @click="resolve(thread)">主人解决</button>
 </article>
 <div v-if="drafts.length" class="bar">
 <template v-if="project.modelComments">
 <label><input type="checkbox" v-model="toModel" /> 同意将本批评论与引用行发给外部模型</label>
 <input v-if="toModel" v-model="sessionId" aria-label="Web 会话 ID" />
 </template>
 <NButton :disabled="drafts.length>20" @click="publish">{{toModel?'发往指定会话':'本地发布'}}（{{drafts.length}}）</NButton>
 </div></NCard>
 </fieldset>
 </div>
</template>
<style scoped>
.development,fieldset{display:grid;min-width:0;gap:14px;overflow-wrap:anywhere}
fieldset{border:0;padding:0;margin:0}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
button,input,select,textarea{max-width:100%;min-width:0;border:1px solid var(--line,#8886);border-radius:6px;padding:6px 9px;color:inherit;background:transparent;font:inherit}
textarea,pre,.patch{width:100%;box-sizing:border-box;white-space:pre-wrap;font:13px/1.55 ui-monospace,monospace;overflow-wrap:anywhere}
button,summary{cursor:pointer}
article{padding:12px 0;border-bottom:1px solid #8884}
pre{padding:10px;background:#8881}
.patch{margin:10px 0}
.patch button{display:block;text-align:left;width:100%;white-space:pre-wrap;border:0;border-radius:0;overflow-wrap:anywhere}
.patch button:hover{outline:1px solid currentColor}
.patch button span{display:inline-block;width:60px;opacity:.75}
.added{background:#14a46d24}
.removed{background:#db425224}
</style>
