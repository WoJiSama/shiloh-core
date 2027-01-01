<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { ImagePlus, Search } from 'lucide-vue-next'
import { post, publicError } from '../domains/resource'
import { RawContent, useUiPreferences } from '../shared-ui'
import '../domains/domain.css'

type Tool = 'tools.search' | 'tools.images.generation' | 'tools.images.edit'
interface ToolResult { text?: string; image?: string }
const { locale, t } = useUiPreferences()
const say = (zh:string,en:string) => locale.value === 'zh-CN' ? zh : en
const dialog=ref<HTMLDialogElement>()
const tool=ref<Tool>('tools.search')
const prompt=ref('')
const upload=shallowRef<File>()
const confirmed=ref(false)
const busy=ref(false)
const result=shallowRef<ToolResult>()
const error=shallowRef<unknown>()
const image= computed(() => {
  const source=result.value?.image
  return source && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u.test(source) ? source : undefined
})
const modes = computed(() => [
  { id:'tools.search', label:say('搜索','Search'), icon:Search },
  { id:'tools.images.generation', label:say('生成图像','Generate image'), icon:ImagePlus },
  { id:'tools.images.edit', label:say('编辑图像','Edit image'), icon:ImagePlus },
] as const)

function open(command:Tool, text=''){
  tool.value=command
  prompt.value=text
  upload.value=undefined
  confirmed.value=false
  result.value=undefined
  error.value=undefined
  dialog.value?.showModal()
}
function select(event:Event){
  const file=(event.currentTarget as HTMLInputElement).files?.[0]
  upload.value=file
  confirmed.value=false
}
async function encode(file:File){
  if(file.type!=='image/png'||!/\.png$/iu.test(file.name) || file.size>4*1024*1024)throw {code:'invalid_request'}
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>{
      const result=String(reader.result)
      const separator=result.indexOf(',')
      if(separator>=0)resolve(result.slice(separator+1))
      else reject({code:'invalid_request'})
    }
    reader.onerror=()=>reject(reader.error)
    reader.readAsDataURL(file)
  })
}
async function execute(){
  if(busy.value||!confirmed.value||!prompt.value.trim())return
  busy.value=true
  error.value=undefined
  result.value=undefined
  try {
    const file=upload.value
    const attachment=tool.value==='tools.images.edit'&&file?{name:file.name,base64:await encode(file)}:undefined
    result.value=await post<ToolResult>('/api/platform/tools',{
      tool:tool.value,prompt:prompt.value.trim(),confirm:true,...(attachment?{image:attachment}:{}),
    })
    confirmed.value=false
  } catch(cause){error.value=cause}
  finally{busy.value=false}
}
defineExpose({open})
</script>

<template>
  <dialog ref="dialog" class="sh-card tool-dialog" data-testid="platform-tool-dialog" :aria-label="say('运行工具','Run a tool')" @cancel="busy && $event.preventDefault()">
    <form class="domain-section" @submit.prevent="execute">
      <h2>{{ say('运行工具','Run a tool') }}</h2>
      <nav class="domain-actions" :aria-label="say('选择工具','Choose a tool')">
        <button v-for="item in modes" :key="item.id" type="button" class="domain-button" :data-tone="tool===item.id?'brand':undefined"
          :aria-pressed="tool===item.id" :disabled="busy" @click="tool=item.id;confirmed=false;result=undefined;error=undefined">
          <component :is="item.icon" :size="15" />{{ item.label }}
        </button>
      </nav>
      <label class="domain-field">{{ say('输入内容','Prompt') }}
        <textarea v-model="prompt" data-testid="platform-tool-prompt" class="domain-input" rows="4" maxlength="4000" required :disabled="busy" @input="confirmed=false" />
      </label>
      <label v-if="tool==='tools.images.edit'" class="domain-field">{{ say('选择 PNG 图像（最大 4 MB）','Choose a PNG image (up to 4 MB)') }}
        <input type="file" class="domain-input" accept="image/png,.png" required :disabled="busy" @change="select" />
      </label>
      <label><input v-model="confirmed" type="checkbox" required :disabled="busy" /> {{ say('确认将此次输入发送给工具', 'Send this input to the tool') }}</label>
      <div class="domain-actions">
        <button class="domain-button" data-tone="brand" type="submit" :disabled="busy||!confirmed||!prompt.trim()">{{ busy?t('common.loading'):say('运行','Run tool') }}</button>
        <button class="domain-button" type="button" :disabled="busy" @click="dialog?.close()">{{ t('common.close') }}</button>
      </div>
      <p v-if="error" class="domain-error" role="alert">{{ publicError(locale,error) }}</p>
      <div v-if="result" class="domain-stack tool-result" role="status">
        <RawContent v-if="result.text" :text="result.text" />
        <img v-if="image" :src="image" :alt="say('工具生成的图像','Image returned by the tool')" />
        <a v-if="image" :href="image" download="hespera-image.png" class="domain-button">{{ say('下载图像','Download image') }}</a>
        <p v-if="!result.text&&!image" class="domain-empty">{{ t('common.empty') }}</p>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.tool-dialog { width:min(560px,calc(100vw - 32px)); padding:0; color:var(--sh-text); max-height:90dvh; }
.tool-dialog::backdrop { background:rgb(15 23 42 / 55%); }
.tool-result img { display:block; width:100%; max-height:60dvh; object-fit:contain; border-radius:8px; }
</style>
