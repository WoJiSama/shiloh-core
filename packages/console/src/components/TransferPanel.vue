<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId } from 'vue'
import { Clipboard, FileDown, Files, X } from 'lucide-vue-next'
import { NPopconfirm } from 'naive-ui'
import { publicError } from '../domains/resource'
import { api, downloadTransfer } from '../lib/api'
import { randomUuid, sha256Hex } from '../lib/browserCrypto'
import { copyText } from '../lib/copyText'
import { useShilohText } from '../lib/shilohI18n'

const { s, locale, isEn, fmt, formatCount, formatDateTime } = useShilohText()
const labels = computed(() => isEn.value ? {
  title: 'Device transfers',
  files: 'Files',
  clipboard: 'Clipboard',
  reset: 'Close and clear view',
  filesHelp: 'Files are shared with authorized devices on your account. Each file can be up to 50 MiB and stays available for 7 days. Verify the source before opening it.',
  upload: 'Choose a file to upload',
  noFiles: 'No files to receive.',
  fileMetadata: '{size} bytes · Expires {time}',
  download: 'Verify and download',
  delete: 'Delete file',
  deleteQuestion: 'Delete this file from the shared list on all devices?',
  clipboardHelp: 'Manually shared text stays available for 7 days and is excluded from AI requests. Keep passwords and access tokens out of shared text.',
  paste: 'Text to send',
  publish: 'Send text',
  copy: 'Copy text',
  remove: 'Remove entry',
  removeQuestion: 'Delete this entry from synced devices?',
  more: 'This is the first page. View all entries on a connected device.',
  uploaded: 'File uploaded. It stays available for 7 days.',
  copied: 'Copied to this device.',
  tooLarge: 'Choose a file of 50 MiB or less.',
  corrupt: 'Integrity verification failed. Download stopped.',
  copyFailed: 'Select and copy the text manually.',
} : {
  title: '设备互传',
  files: '文件',
  clipboard: '剪贴板',
  reset: '收起并清空视图',
  filesHelp: '文件仅与当前账号下已授权的设备共享。每个文件最多 50 MiB，保留 7 天。请先确认来源再打开。',
  upload: '选择要上传的文件',
  noFiles: '没有待接收的文件。',
  fileMetadata: '{size} 字节 · {time} 到期',
  download: '校验并下载',
  delete: '删除文件',
  deleteQuestion: '从所有设备的共享列表移除并删除此文件？',
  clipboardHelp: '手动共享的文本保留 7 天，且不会用于 AI 请求。请勿共享密码或访问令牌。',
  paste: '要发送的文本',
  publish: '发送文本',
  copy: '复制文本',
  remove: '移除条目',
  removeQuestion: '在已同步的设备中删除这条记录？',
  more: '当前只展示第一批内容，完整列表可在设备端查看。',
  uploaded: '上传完成，文件保留 7 天。',
  copied: '已复制到当前设备。',
  tooLarge: '单个文件不能超过 50 MiB。',
  corrupt: '文件校验失败，下载已停止。',
  copyFailed: '复制失败，请手动复制文本。',
})

type FileRow = { objectId:string; name:string; sha256:string; size:number; expiresAt:number }
type Clip = { entryId:string; text:string; sourceApp:string; deviceId:string; createdAt:number }
type Ticket = { ticket:string; objectId:string }
type LocalFailure = 'tooLarge' | 'corrupt' | 'copyFailed'
class TransferError extends Error {
  constructor(readonly kind: LocalFailure) { super(kind) }
}
const id = useId()
const files=ref<FileRow[]>([])
const clips=ref<Clip[]>([])
const text=ref('')
const view=ref<'files'|'clipboard'>()
const busy=ref(false)
const error=ref('')
const notice=ref<'more' | 'uploaded' | 'copied'>()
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
  notice.value=undefined
  try { await work() }
  catch (reason) {
    if (!controller.signal.aborted) error.value = reason instanceof TransferError ? labels.value[reason.kind] : publicError(locale.value, reason)
  }
  finally {busy.value=false}
}
function reset() {
  controller.abort()
  controller=new AbortController()
  files.value=[]
  clips.value=[]
  text.value=''
  view.value=undefined
  notice.value=undefined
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
    if (result.more) notice.value='more'
  }
}
function upload() {
  const file=input.value?.files?.[0]
  if (!file || !input.value) return
  input.value.value=''
  void perform(async()=>{
    if (file.size>50*1024*1024) throw new TransferError('tooLarge')
    const sha256=await sha256Hex(await file.arrayBuffer())
    const {objectId,ticket}=await query<Ticket>('files/ticket',{operation:'upload',name:file.name,size:file.size,sha256})
    await query('files/'+objectId,undefined,{method:'PUT',body:file,headers:{'content-type':'application/octet-stream','x-shiloh-ticket':ticket}})
    await refresh('files')
    notice.value='uploaded'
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
  if (bytes.byteLength!==row.size || await sha256Hex(bytes)!==row.sha256) throw new TransferError('corrupt')
  const anchor=document.createElement('a')
  anchor.href=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}))
  anchor.download=row.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/gu,'_').replace(/^\.+/u,'')||'download'
  anchor.click()
  const url=anchor.href
  setTimeout(()=>URL.revokeObjectURL(url),30_000)
}
async function publish() {
  if (!text.value.trim()) return
  await query('clipboard',{action:'publish',entryId:randomUuid(),mode:'manual',sourceApp:'Hespera Console',text:text.value})
  text.value=''
  await refresh('clipboard')
}
async function removeClip(entry:Clip) {
  await query('clipboard',{action:'delete',entryId:entry.entryId})
  await refresh('clipboard')
}
async function copy(entry:Clip) {
  const copied = await copyText(entry.text)
  if (!copied) throw new TransferError('copyFailed')
  notice.value='copied'
}
</script>
<template>
  <section class="sh-card domain-section transfer" :aria-labelledby="`${id}-heading`" :aria-busy="busy">
    <div class="wb-section-head">
      <h2 :id="`${id}-heading`" class="wb-section-title">{{ labels.title }}</h2>
      <button v-if="view" class="wb-ghost-btn" type="button" :disabled="busy" @click="reset">
        <X :size="14" aria-hidden="true" />{{ labels.reset }}
      </button>
    </div>
    <div class="wb-pills">
      <button class="wb-pill transfer-view" type="button" :disabled="busy" :aria-pressed="view === 'files'" @click="perform(() => refresh('files'))">
        <Files :size="14" aria-hidden="true" />{{ labels.files }}
      </button>
      <button class="wb-pill transfer-view" type="button" :disabled="busy" :aria-pressed="view === 'clipboard'" @click="perform(() => refresh('clipboard'))">
        <Clipboard :size="14" aria-hidden="true" />{{ labels.clipboard }}
      </button>
    </div>
    <p v-if="error" class="domain-error" role="alert">{{ error }}</p>
    <p v-if="notice" :class="notice === 'more' ? 'domain-muted' : 'domain-notice'" role="status">{{ labels[notice] }}</p>
    <p v-if="busy" class="domain-muted" role="status">{{ s.common.loading }}</p>
    <template v-if="view==='files'">
      <p :id="`${id}-files-help`" class="domain-muted">{{ labels.filesHelp }}</p>
      <input ref="input" class="domain-input transfer-file" type="file" :aria-label="labels.upload" :aria-describedby="`${id}-files-help`" :disabled="busy" @change="upload" />
      <p v-if="!files.length && !busy" class="domain-empty">{{ labels.noFiles }}</p>
      <div v-if="files.length" class="transfer-list">
        <article v-for="row in files" :key="row.objectId" class="transfer-row">
          <div class="transfer-item">
            <strong>{{ row.name }}</strong>
            <small class="domain-muted">{{ fmt(labels.fileMetadata, { size: formatCount(row.size), time: formatDateTime(row.expiresAt) }) }}</small>
          </div>
          <div class="domain-actions">
            <button type="button" class="wb-ghost-btn" data-tone="brand" :disabled="busy" @click="perform(() => fileAction(row, 'download'))">
              <FileDown :size="14" aria-hidden="true" />{{ labels.download }}
            </button>
            <NPopconfirm :positive-text="labels.delete" :negative-text="s.common.cancel" @positive-click="perform(() => fileAction(row, 'delete'))">
              <template #trigger><button type="button" class="wb-ghost-btn" data-tone="err" :disabled="busy">{{ labels.delete }}</button></template>
              {{ labels.deleteQuestion }}
            </NPopconfirm>
          </div>
        </article>
      </div>
    </template>
    <template v-if="view==='clipboard'">
      <p :id="`${id}-clipboard-help`" class="domain-muted">{{ labels.clipboardHelp }}</p>
      <form class="domain-stack transfer-publish" @submit.prevent="perform(publish)">
        <label class="domain-field">
          {{ labels.paste }}
          <textarea v-model="text" class="domain-input" rows="3" :aria-describedby="`${id}-clipboard-help`" :disabled="busy" />
        </label>
        <div class="domain-actions">
          <button class="domain-button" data-tone="brand" type="submit" :disabled="busy || !text.trim()">{{ labels.publish }}</button>
        </div>
      </form>
      <div v-if="clips.length" class="transfer-list">
        <article v-for="entry in clips" :key="entry.entryId" class="transfer-row">
          <div class="transfer-item">
            <small class="domain-muted">{{ entry.sourceApp }} · {{ entry.deviceId }} · {{ formatDateTime(entry.createdAt) }}</small>
            <pre>{{ entry.text }}</pre>
          </div>
          <div class="domain-actions">
            <button class="wb-ghost-btn" type="button" :disabled="busy" @click="perform(() => copy(entry))">{{ labels.copy }}</button>
            <NPopconfirm :positive-text="labels.remove" :negative-text="s.common.cancel" @positive-click="perform(() => removeClip(entry))">
              <template #trigger><button type="button" class="wb-ghost-btn" data-tone="err" :disabled="busy">{{ labels.remove }}</button></template>
              {{ labels.removeQuestion }}
            </NPopconfirm>
          </div>
        </article>
      </div>
    </template>
  </section>
</template>
<style scoped>
.transfer { overflow-wrap: anywhere; min-width: 0; }
.transfer h2 { margin: 0; }
.transfer-view:disabled { opacity: 0.55; cursor: default; }
.transfer-file { width: min(100%, 390px); }
.transfer-file::file-selector-button {
  margin-inline-end: 8px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--sh-radius-sm);
  background: var(--sh-subtle);
  color: var(--sh-text-2);
  font: inherit;
}
.transfer-publish { width: min(100%, 600px); }
.transfer-publish label { display: grid; gap: 4px; font-size: 12.5px; color: var(--sh-text-2); }
.transfer-list {
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius-control);
}
.transfer-row {
  display: flex;
  justify-content: space-between;
  align-items: start;
  gap: 8px 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
}
.transfer-row + .transfer-row { border-top: 1px solid var(--sh-border); }
.transfer-item { display: grid; gap: 2px; flex: 1 1 210px; min-width: 0; }
.transfer-item strong { font-size: 13px; }
.transfer-item pre {
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: var(--sh-radius-sm);
  background: var(--sh-subtle);
  color: var(--sh-text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 11em;
  overflow: auto;
}
</style>
