<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NInput, NAlert } from 'naive-ui'
import { ArrowRight, LockKeyhole } from 'lucide-vue-next'
import HesperaMark from '../components/HesperaMark.vue'
import { useRoute, useRouter } from 'vue-router'
import { api, ApiError, clearToken } from '../lib/api'
import { registerPlatformUser, validInviteCode, validPassword, validUsername } from '../lib/platformUsers'
import { useUiPreferences } from '../shared-ui/preferences'

type AuthError = 'auth.credentialsRequired' | 'auth.usernameInvalid' | 'auth.passwordInvalid' | 'auth.passwordMismatch' |
  'auth.inviteInvalid' | 'auth.inviteUnavailable' | 'auth.usernameTaken' | 'auth.ticketInvalid' | 'auth.signInFailed' |
  'public.invalid_request' | 'public.request_failed'

const { t } = useUiPreferences()
const route = useRoute()
const router = useRouter()
const props = defineProps<{ setup?: boolean; setupTicketRequired?: boolean }>()
const emit = defineEmits<{ authenticated: []; registered: [] }>()
const username = ref('')
const password = ref('')
const repeat = ref('')
const setupTicket = ref('')
const inviteCode = ref('')
const acceptingInvite = ref(false)
const busy = ref(false)
const error = ref<AuthError>()
const mode = computed(() => props.setup ? 'setup' : acceptingInvite.value ? 'register' : 'login')
const title = { setup: 'auth.setup', register: 'auth.register', login: 'auth.login' } as const
const introduction = { setup: 'auth.setupIntro', register: 'auth.registerIntro', login: 'auth.loginIntro' } as const

function chooseInvitation(enabled: boolean) {
  if (busy.value) return
  acceptingInvite.value = enabled
  error.value = undefined
  password.value = ''
  repeat.value = ''
  inviteCode.value = ''
}

watch(() => route.query.invite, (invite) => {
  if (invite === undefined) return
  const { invite: _, ...query } = route.query
  void router.replace({ path: route.path, query, hash: route.hash })
  if (props.setup || busy.value) return
  chooseInvitation(true)
  if (typeof invite === 'string' && validInviteCode(invite)) inviteCode.value = invite
  else error.value = 'auth.inviteInvalid'
}, { immediate: true })

function authFailure(cause: unknown, action: typeof mode.value): AuthError {
  if (cause instanceof ApiError) {
    if (action === 'register' && cause.status === 403) return 'auth.inviteUnavailable'
    if (action === 'register' && cause.status === 409) return 'auth.usernameTaken'
    if (action === 'login' && (cause.status === 401 || cause.status === 403)) return 'auth.signInFailed'
    if (cause.status === 400) return 'public.invalid_request'
  }
  return 'public.request_failed'
}

async function submit() {
  if (busy.value) return
  error.value = undefined
  const action = mode.value
  const name = username.value.trim()
  const secret = password.value
  const code = inviteCode.value.trim()
  const ticket = setupTicket.value.trim()
  if (!name || !secret) {
    error.value = 'auth.credentialsRequired'
  } else if (action !== 'login') {
    if (!validUsername(name)) error.value = 'auth.usernameInvalid'
    else if (!validPassword(secret)) error.value = 'auth.passwordInvalid'
    else if (secret !== repeat.value) error.value = 'auth.passwordMismatch'
    else if (action === 'register' && !validInviteCode(code)) error.value = 'auth.inviteInvalid'
    else if (action === 'setup' && props.setupTicketRequired && !validInviteCode(ticket)) error.value = 'auth.ticketInvalid'
  }
  setupTicket.value = ''
  if (error.value) return
  busy.value = true
  try {
    if (action !== 'setup') clearToken()
    const credentials = { username: name, password: secret }
    if (action === 'register') await registerPlatformUser({ ...credentials, code })
    else await api(`/api/auth/${action}`, {
      method: 'POST',
      ...(action === 'setup' && props.setupTicketRequired ? { headers: { 'x-shiloh-setup-ticket': ticket } } : {}),
      body: JSON.stringify(credentials)
    })
    if (action === 'setup') clearToken()
    password.value = ''
    repeat.value = ''
    inviteCode.value = ''
    if (action === 'register') emit('registered')
    else emit('authenticated')
  } catch (cause) {
    error.value = authFailure(cause, action)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <main class="auth-page">
    <section class="auth-intro">
      <div class="auth-brand"><span class="auth-brand-mark" aria-hidden="true"><HesperaMark /></span>Shiloh Hub</div>
      <div>
        <h1>{{ t('auth.headline') }}</h1>
        <p>{{ t('auth.intro') }}</p>
      </div>
      <span class="muted">{{ t('auth.brand') }}</span>
    </section>
    <section class="auth-card">
      <div class="auth-icon"><LockKeyhole :size="22" /></div>
      <h2>{{ t(title[mode]) }}</h2>
      <p class="muted">{{ t(introduction[mode]) }}</p>
      <form @submit.prevent="submit">
        <label v-if="mode === 'register'" class="form-field">
          <span>{{ t('members.inviteCode') }}</span>
          <NInput v-model:value="inviteCode" type="password" autocomplete="off" :maxlength="43" :disabled="busy" />
        </label>
        <label class="form-field">
          <span>{{ t('auth.username') }}</span>
          <NInput v-model:value="username" autocomplete="username" :disabled="busy" />
        </label>
        <label class="form-field">
          <span>{{ t('auth.password') }}</span>
          <NInput
            v-model:value="password"
            type="password"
            show-password-on="click"
            :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
            :disabled="busy"
          />
        </label>
        <label v-if="mode !== 'login'" class="form-field">
          <span>{{ t('auth.repeatPassword') }}</span>
          <NInput v-model:value="repeat" type="password" autocomplete="new-password" :disabled="busy" />
        </label>
        <label v-if="mode === 'setup' && setupTicketRequired" class="form-field">
          <span>{{ t('auth.ticket') }}</span>
          <NInput v-model:value="setupTicket" type="password" autocomplete="off" :maxlength="43" :disabled="busy" />
        </label>
        <NAlert v-if="error" type="error" :show-icon="false" role="alert">{{ t(error) }}</NAlert>
        <NButton type="primary" attr-type="submit" block size="large" :loading="busy" :disabled="busy">
          {{ t(mode === 'login' ? 'auth.signIn' : 'members.create') }}
          <template #icon><ArrowRight :size="17" /></template>
        </NButton>
        <NButton v-if="mode !== 'setup'" text block :disabled="busy" @click="chooseInvitation(mode === 'login')">
          {{ t(mode === 'login' ? 'auth.register' : 'auth.signIn') }}
        </NButton>
        <p v-if="mode === 'login'" class="token-hint">{{ t('auth.tokenHint', { example: '?token=…' }) }}</p>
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
</style>
