<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, NInput, NAlert } from 'naive-ui'
import { MessagesSquare, ArrowRight, LockKeyhole } from 'lucide-vue-next'
import { api, clearToken } from '../lib/api'
import { useUiPreferences } from '../shared-ui/preferences'
const { locale } = useUiPreferences()
const ticketText = computed(() => locale.value === 'zh-CN'
  ? {label:'一次性设置票据',invalid:'请输入有效的一次性设置票据。'}
  : {label:'One-time setup ticket',invalid:'Enter a valid one-time setup ticket.'})
const props = defineProps<{ setup?: boolean; setupTicketRequired?: boolean }>()
const emit = defineEmits<{ authenticated: [] }>()
const username = ref(''),
  password = ref(''),
  repeat = ref(''),
  setupTicket = ref(''),
  busy = ref(false),
  error = ref('')
async function submit() {
  if (busy.value) return
  error.value = ''
  if (!username.value.trim() || !password.value) {
    error.value = '请填写用户名和密码'
    return
  }
  if (props.setup && (password.value.length < 8 || password.value !== repeat.value)) {
    error.value = '密码至少 8 位，且两次输入需一致'
    return
  }
  busy.value = true
  const ticket = setupTicket.value.trim()
  setupTicket.value = ''
  if (props.setup && props.setupTicketRequired && !/^[A-Za-z0-9_-]{43}$/u.test(ticket)) {
    error.value = ticketText.value.invalid
    busy.value = false
    return
  }
  try {
    if (!props.setup) clearToken()
    await api(`/api/auth/${props.setup ? 'setup' : 'login'}`, {
      method: 'POST',
      ...(props.setup && props.setupTicketRequired ? { headers: { 'x-shiloh-setup-ticket': ticket } } : {}),
      body: JSON.stringify({ username: username.value.trim(), password: password.value })
    })
    if (props.setup) clearToken()
    password.value = ''
    repeat.value = ''
    emit('authenticated')
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <main class="auth-page">
    <section class="auth-intro">
      <div class="auth-brand"><MessagesSquare :size="30" />Shiloh Hub</div>
      <div>
        <div class="eyebrow">SHILOH HUB · GLOBAL CONTROL PLANE</div>
        <h1>全局中枢，一切井然有序。</h1>
        <p>统一编排多场景人设、跨设备节点、长期记忆与消息渠道。</p>
      </div>
      <span class="muted">Shiloh Hub · 全局控制中枢</span>
    </section>
    <section class="auth-card">
      <div class="auth-icon"><LockKeyhole :size="22" /></div>
      <h2>{{ setup ? '设置管理员' : '欢迎回来' }}</h2>
      <p class="muted">
        {{
          setup
            ? '创建管理员账号，初始化你的 Shiloh Hub 控制中枢。'
            : '登录 Shiloh Hub，管理人设、设备与渠道。'
        }}
      </p>
      <form @submit.prevent="submit">
        <label class="form-field"
          ><span>用户名</span
          ><NInput
            v-model:value="username"
            autocomplete="username"
            placeholder="输入用户名" /></label
        ><label class="form-field"
          ><span>密码</span
          ><NInput
            v-model:value="password"
            type="password"
            show-password-on="click"
            :autocomplete="setup ? 'new-password' : 'current-password'"
            :placeholder="setup ? '至少 8 位' : '输入密码'" /></label
        ><label v-if="setup" class="form-field"
          ><span>确认密码</span
          ><NInput
            v-model:value="repeat"
            type="password"
            autocomplete="new-password"
            placeholder="再次输入密码" /></label
        ><label v-if="setup && setupTicketRequired" class="form-field">
          <span>{{ ticketText.label }}</span>
          <NInput v-model:value="setupTicket" type="password" autocomplete="off" :maxlength="43" />
        </label><NAlert v-if="error" type="error" :show-icon="false" role="alert">{{ error }}</NAlert
        ><NButton type="primary" attr-type="submit" block size="large" :loading="busy"
          >{{ setup ? '创建账号' : '登录控制台'
          }}<template #icon><ArrowRight :size="17" /></template
        ></NButton>
        <p v-if="!setupTicketRequired" class="token-hint">
          没有账号？支持令牌直入：在本页地址末尾加
          <code>?token=访问令牌</code> 即可进入（令牌见服务器 config/console.json）。
        </p>
      </form>
    </section>
  </main>
</template>

<style scoped>
.token-hint {
  margin-top: 14px;
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
}
.token-hint code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.14);
}
</style>
