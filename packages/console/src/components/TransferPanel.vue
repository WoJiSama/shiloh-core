<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { NAlert, NButton, NCard, NEmpty, NInput, NPopconfirm, NSpace } from 'naive-ui'
import { api, downloadTransfer } from '../lib/api'

type FileRow = { objectId:string; name:string; sha256:string; size:number; expiresAt:number }
type Clip = { entryId:string; text:string; sourceApp:string; deviceId:string; createdAt:number }
type Ticket = { ticket:string; objectId:string }
const files=ref<FileRow[]>([])
const clips=ref<Clip[]>([])
const text=ref('')
const view=ref<'files'|'clipboard'>()
const busy=ref(false)
const error=ref('')
const notice=ref('')
const input=ref<HTMLInputElement>()
let controller=new AbortController()
function query<T>(path:string, body?:unknown, init:RequestInit={}) {
  return api<T>('/api/transfers/'+path,{
    signal:controller.signal,cache:'no-store',redirect:'error',
    ...(body===undefined ? {} : {method:'POST',body:JSON.stringify(body)}),
    ...init,headers:{'x-shiloh-transfer':'1',...init.headers}
  })
}
async function perform(work:()=>Promise<void>) {
  if (busy.value) return
  busy.value=true
  error.value=''
  notice.value=''
  try { await work() }
  catch (reason) { if (!controller.signal.aborted) error.value=reason instanceof Error?reason.message:'传输失败，请稍后重试' }
  finally {busy.value=false}
}
function reset() {
  controller.abort()
  controller=new AbortController()
  files.value=[]
  clips.value=[]
  text.value=''
  view.value=undefined
  notice.value=''
  error.value=''
}
onBeforeUnmount(()=>controller.abort())
async function refresh(tab:'files'|'clipboard') {
  files.value=[]
  clips.value=[]
  view.value=tab
  if (tab==='files') {
    const result=await query<{objects:FileRow[]}>('files')
    files.value=result.objects.sort((a,b)=>b.expiresAt-a.expiresAt)
  } else {
    const result=await query<{entries:Clip[];more:boolean;cursor:number}>('clipboard',{action:'pull',cursor:0})
    clips.value=result.entries.reverse()
    if (result.more) notice.value='当前只展示第一批内容，完整列表可在设备端查看。'
  }
}
async function digest(bytes:ArrayBuffer) {
  if (!globalThis.crypto?.subtle) throw new Error('当前为明文 HTTP 连接，浏览器已禁用安全校验接口；请改用 HTTPS 或通过 SSH 隧道打开 http://127.0.0.1:8787 后再试。')
  const hash=await crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('')
}
function upload() {
  const file=input.value?.files?.[0]
  if (!file || !input.value) return
  input.value.value=''
  void perform(async()=>{
    if (file.size>50*1024*1024) throw new Error('单个文件不能超过 50 MiB')
    const sha256=await digest(await file.arrayBuffer())
    const {objectId,ticket}=await query<Ticket>('files/ticket',{operation:'upload',name:file.name,size:file.size,sha256})
    await query('files/'+objectId,undefined,{method:'PUT',body:file,headers:{'content-type':'application/octet-stream','x-shiloh-ticket':ticket}})
    await refresh('files')
    notice.value='上传完成，文件保留 7 天。'
  })
}
async function fileAction(row:FileRow,operation:'delete'|'download') {
  const {objectId}=row
  const {ticket}=await query<Ticket>('files/ticket',{operation,objectId})
  if (operation==='delete') {
    await query('files/'+objectId,undefined,{method:'DELETE',headers:{'x-shiloh-ticket':ticket}})
    return refresh('files')
  }
  const bytes=await downloadTransfer(objectId,ticket,controller.signal)
  if (bytes.byteLength!==row.size || await digest(bytes)!==row.sha256) throw new Error('文件校验失败，下载已停止')
  const anchor=document.createElement('a')
  anchor.href=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}))
  anchor.download=row.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/gu,'_').replace(/^\.+/u,'')||'download'
  anchor.click()
  const url=anchor.href
  setTimeout(()=>URL.revokeObjectURL(url),30_000)
}
async function publish() {
  if (!text.value.trim()) return
  if (!globalThis.crypto?.randomUUID) throw new Error('当前为明文 HTTP 连接，浏览器已禁用安全接口；请改用 HTTPS 或通过 SSH 隧道打开 http://127.0.0.1:8787 后再试。')
  await query('clipboard',{action:'publish',entryId:crypto.randomUUID(),mode:'manual',sourceApp:'Shiloh Console',text:text.value})
  text.value=''
  await refresh('clipboard')
}
async function removeClip(entry:Clip) {
  await query('clipboard',{action:'delete',entryId:entry.entryId})
  await refresh('clipboard')
}
async function copy(entry:Clip) {
  await navigator.clipboard.writeText(entry.text)
  notice.value='已复制到当前设备'
}
</script>
<template>
  <NCard class="transfer" title="设备互传" size="small">
    <NSpace>
      <NButton :disabled="busy" @click="perform(()=>refresh('files'))">查看文件</NButton>
      <NButton :disabled="busy" @click="perform(()=>refresh('clipboard'))">查看剪贴栏</NButton>
      <NButton v-if="view" :disabled="busy" @click="reset">收起并清空视图</NButton>
    </NSpace>
    <NAlert v-if="error" type="error">{{ error }}</NAlert>
    <NAlert v-if="notice" type="success">{{ notice }}</NAlert>
    <template v-if="view==='files'">
      <p>仅同一主人已授权的设备可用。每个文件最多 50 MiB，保留 7 天。请先确认来源再打开。</p>
      <input ref="input" type="file" aria-label="选择要上传的文件" :disabled="busy" @change="upload" />
      <NEmpty v-if="!files.length&&!busy" description="没有待接收的文件" />
      <article v-for="row in files" :key="row.objectId">
        <div><strong>{{ row.name }}</strong><br /><small>{{ row.size.toLocaleString() }} 字节 · {{ new Date(row.expiresAt).toLocaleString() }} 到期</small></div>
        <NSpace>
          <NButton :disabled="busy" size="small" @click="perform(()=>fileAction(row,'download'))">校验并下载</NButton>
          <NPopconfirm @positive-click="perform(()=>fileAction(row,'delete'))">
            <template #trigger><NButton :disabled="busy" size="small">删除文件</NButton></template>
            从所有设备的共享列表移除并删除此文件？
          </NPopconfirm>
        </NSpace>
      </article>
    </template>
    <template v-if="view==='clipboard'">
      <p>只同步手动发送的文本，保留 7 天。不会交给 AI。过滤器可能漏掉敏感信息，请勿发送密码或令牌。</p>
      <NInput v-model:value="text" type="textarea" placeholder="在此粘贴要发送的文本" :disabled="busy" />
      <NButton :disabled="busy||!text.trim()" @click="perform(publish)">发送文本</NButton>
      <article v-for="entry in clips" :key="entry.entryId">
        <div><small>{{ entry.sourceApp }} · {{ entry.deviceId }} · {{ new Date(entry.createdAt).toLocaleString() }}</small>
          <pre>{{ entry.text }}</pre>
        </div>
        <NSpace>
          <NButton :disabled="busy" size="small" @click="perform(()=>copy(entry))">复制文本</NButton>
          <NPopconfirm @positive-click="perform(()=>removeClip(entry))">
            <template #trigger><NButton :disabled="busy" size="small">移除条目</NButton></template>
            在已同步的设备中删除这条记录？
          </NPopconfirm>
        </NSpace>
      </article>
    </template>
  </NCard>
</template>
<style scoped>
.transfer {overflow-wrap:anywhere;min-width:0}
article {display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;border-top:1px solid var(--n-border-color);padding-block:12px}
article > div {min-width:0;max-width:100%}
pre {white-space:pre-wrap;max-height:11em;overflow:auto}
input {max-width:100%}
:deep(.n-card__content) {display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
</style>
