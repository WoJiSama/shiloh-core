<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, useId, watch, watchEffect } from 'vue'
import { NAlert, NButton, NCard, NCheckbox, NInput, NTag } from 'naive-ui'
import { errorText } from '../lib/operations'
import {
  getSessionKey,
  readTaskSession,
  type SessionMessage,
  type TaskAction,
  type TaskSession
} from '../lib/taskCenterApi'

const sessionId = useId()
const props = defineProps<{ session: TaskSession; busy: boolean; selfDeviceId: string }>()
const emit = defineEmits<{ action: [action: TaskAction] }>()
const key = computed(() => getSessionKey(props.session))
const permission = reactive({ content: false, model: false, hours: 1 })
const prompt = ref('')
const localCodex = computed(
  () => props.session.provider === 'codex' && props.session.deviceId === props.selfDeviceId
)
const modelAuthorized = ref(false)
const canResume = computed(
  () => localCodex.value && props.session.nativeVerified === true && modelAuthorized.value
)
watchEffect((onCleanup) => {
  const expiresAt = props.session.modelGrantedUntil ?? 0
  function checkExpiry() {
    const remaining = expiresAt - Date.now()
    modelAuthorized.value = remaining > 0
    return remaining
  }
  const remaining = checkExpiry()
  if (remaining > 0) {
    const timer = setTimeout(checkExpiry, remaining)
    onCleanup(() => clearTimeout(timer))
  }
})
const messages = ref<SessionMessage[] | null>(null)
const readError = ref('')
const reading = ref(false)
let readRequest: AbortController | undefined

function closeContent() {
  readRequest?.abort()
  readRequest = undefined
  reading.value = false
  messages.value = null
  readError.value = ''
}

watch(
  () => props.session.content,
  (content) => {
    if (!content) closeContent()
  }
)
onUnmounted(closeContent)

async function readContent() {
  closeContent()
  const request = new AbortController()
  readRequest = request
  reading.value = true
  try {
    const result = await readTaskSession(key.value, request.signal)
    if (readRequest === request) messages.value = result.messages
  } catch (cause) {
    if (readRequest === request) readError.value = errorText(cause)
  } finally {
    if (readRequest === request) reading.value = false
  }
}

function grant() {
  emit('action', {
    action: 'grant',
    key: key.value,
    content: permission.content,
    model: permission.model,
    expiresAt: Date.now() + permission.hours * 3600000
  })
}

function revoke() {
  closeContent()
  emit('action', { action: 'revoke', key: key.value })
}

function resume() {
  if (
    canResume.value &&
    (props.session.modelGrantedUntil ?? 0) > Date.now() &&
    prompt.value.trim()
  ) {
    emit('action', {
      action: 'submit',
      key: key.value,
      capability: 'cli.resume',
      prompt: prompt.value.trim()
    })
  }
}
</script>

<template>
  <NCard size="small" class="session-card">
    <div class="session-heading">
      <div>
        <strong>{{ session.sessionId }}</strong>
        <small>{{ session.workspaceId }} · {{ session.deviceId }} · {{ session.profileId }}</small>
      </div>
      <div class="actions">
        <NTag size="small">{{ session.provider }}</NTag>
        <NTag size="small">{{ session.deviceId === selfDeviceId ? '本机' : '其他设备' }}</NTag>
        <NTag v-if="session.archived" size="small">已归档</NTag>
        <NTag v-if="session.briefing" size="small" type="info">已加入简报</NTag>
      </div>
    </div>
    <p class="metadata">
      {{ session.count }} 条记录 · {{ new Date(session.updatedAt).toLocaleString('zh-CN') }} ·
      {{ session.content ? '已归集详细内容' : '索引记录' }}
    </p>
    <p v-if="session.summary" class="summary">{{ session.summary }}</p>
    <details>
      <summary>会话操作</summary>
      <div class="controls">
        <div class="actions">
          <NButton
            size="small"
            :disabled="busy"
            @click="
              emit('action', {
                action: 'display',
                key,
                archived: !session.archived,
                briefing: session.briefing
              })
            "
          >
            {{ session.archived ? '取消归档' : '归档' }}
          </NButton>
          <NButton
            size="small"
            :disabled="busy"
            @click="
              emit('action', {
                action: 'display',
                key,
                archived: session.archived,
                briefing: !session.briefing
              })
            "
          >
            {{ session.briefing ? '移出简报' : '加入简报' }}
          </NButton>
          <NButton
            size="small"
            :disabled="busy"
            @click="emit('action', { action: 'submit', key, capability: 'session.collect' })"
            >申请归集内容</NButton
          >
          <NButton
            v-if="session.content"
            size="small"
            :disabled="busy"
            :loading="reading"
            @click="messages ? closeContent() : readContent()"
          >
            {{ messages ? '关闭详细内容' : '读取详细内容' }}
          </NButton>
        </div>
        <NAlert v-if="readError" type="error">{{ readError }}</NAlert>
        <div v-if="messages" class="transcript" aria-label="会话内容" tabindex="0">
          <p v-if="!messages.length">暂无消息</p>
          <article v-for="(message, index) in messages" :key="index">
            <strong>{{ message.role }}</strong>
            <p v-if="message.summary">{{ message.summary }}</p>
            <pre v-for="(block, blockIndex) in message.blocks" :key="blockIndex">{{
              block.text
            }}</pre>
          </article>
        </div>
        <fieldset>
          <legend>限时授权</legend>
          <div class="actions">
            <NCheckbox v-model:checked="permission.content" :disabled="busy"
              >允许归集和读取内容</NCheckbox
            >
            <NCheckbox v-model:checked="permission.model" :disabled="busy"
              >允许发送到外部模型</NCheckbox
            >
            <label
              >有效期
              <select v-model="permission.hours" :disabled="busy">
                <option :value="1">1 小时</option>
                <option :value="8">8 小时</option>
                <option :value="24">24 小时</option>
              </select>
            </label>
            <NButton
              size="small"
              :disabled="busy || (!permission.content && !permission.model)"
              @click="grant"
              >保存授权</NButton
            >
            <NButton size="small" :disabled="busy" @click="revoke">撤销授权</NButton>
          </div>
        </fieldset>
        <small v-if="localCodex && !canResume">
          本机续接需要先通过原生只读核验，并获得发送到外部模型的授权。
        </small>
        <form v-if="canResume" class="controls" @submit.prevent="resume">
          <label :for="'resume-' + sessionId">Codex CLI 续接提示词</label>
          <NInput
            v-model:value="prompt"
            type="textarea"
            :disabled="busy"
            :input-props="{ id: 'resume-' + sessionId }"
          />
          <small>续接会发送内容到模型，需要模型授权和任务审批。</small>
          <div>
            <NButton size="small" attr-type="submit" :disabled="busy || !prompt.trim()"
              >提交续接申请</NButton
            >
          </div>
        </form>
      </div>
    </details>
  </NCard>
</template>

<script lang="ts">
let nextSessionId = 0
</script>
<style scoped>
.session-card {
  min-width: 0;
  overflow-wrap: anywhere;
}
.session-heading {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.session-heading small,
form small {
  display: block;
  opacity: 0.72;
}
.metadata {
  margin: 8px 0;
  opacity: 0.72;
  font-size: 0.85em;
}
.summary {
  white-space: pre-wrap;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.controls {
  display: grid;
  gap: 12px;
  margin-top: 8px;
}
details > summary {
  cursor: pointer;
}
fieldset {
  min-width: 0;
  border: 1px solid var(--n-border-color);
  border-radius: 6px;
}
select {
  font: inherit;
}
.transcript {
  max-height: 26rem;
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--n-border-color);
  border-radius: 6px;
}
.transcript article + article {
  border-top: 1px solid var(--n-border-color);
  padding-top: 12px;
}
.transcript p,
.transcript pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
