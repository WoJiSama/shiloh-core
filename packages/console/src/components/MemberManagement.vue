<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { Link, UserPlus, X } from 'lucide-vue-next'
import { publicError } from '../domains/resource'
import { ApiError, authState } from '../lib/api'
import { workspace } from '../lib/workspace'
import { confirmAction } from '../lib/confirmDialog'
import BusinessRoleManagement from './BusinessRoleManagement.vue'
import ExternalClientManagement from './ExternalClientManagement.vue'
import { copyText } from '../lib/copyText'
import {
  changePlatformUser, fetchPlatformUsers, invitePlatformUser, memberInviteLink, validInviteCode, validPassword,
  validUsername, type PlatformUser, type PlatformUserChange, type PlatformUserDirectory, type PlatformUserInvite
} from '../lib/platformUsers'
import { formatDate, useUiPreferences } from '../shared-ui'
import '../domains/domain.css'

type Editor = { kind: 'create' } | { kind: 'edit' | 'reset'; user: PlatformUser }
type FormError = 'auth.usernameInvalid' | 'auth.usernameTaken' | 'auth.passwordInvalid' | 'auth.passwordMismatch' | 'members.lastOwner'
type Feedback = 'members.created' | 'members.saved' | 'members.passwordReset' | 'members.changed' | 'members.deleted'

const emit = defineEmits<{ changed: [] }>()
const { locale, t } = useUiPreferences()
const canManageUsers = computed(() => authState.value ? authState.value.identity?.role === 'owner' : true)
const canManageRoles = computed(() => workspace.data.value?.capabilities.some(item =>
  item.operation === 'platform.roles.read' && item.status === 'available') === true)
const canManageClients = computed(() => workspace.data.value?.capabilities.some(item =>
  item.operation === 'platform.clients.read' && item.status === 'available') === true)
type ManagementPage = 'users' | 'roles' | 'clients'
const pages = computed(() => ([
  { id: 'users', label: 'members.list', available: canManageUsers.value },
  { id: 'roles', label: 'members.businessRoles', available: canManageRoles.value },
  { id: 'clients', label: 'members.externalClients', available: canManageClients.value },
] as const).filter(page => page.available))
const selectedPage = ref<ManagementPage>('users')
const page = computed(() => pages.value.find(item => item.id === selectedPage.value)?.id ?? pages.value[0]?.id)
const capabilities = {
  'personal.devices': 'members.cap.personalDevices',
  'personal.models': 'members.cap.personalModels',
  'host.workspace': 'members.cap.workspace',
  'host.workspace_scan': 'members.cap.workspaceScan',
  'host.ssh': 'members.cap.ssh',
  'host.manage': 'members.cap.hostManage',
} as const
const devicePermissions = {
  read: 'members.device.read', execute: 'members.device.execute', administer: 'members.device.administer',
} as const

const directory = shallowRef<PlatformUserDirectory>()
const editor = shallowRef<Editor>()
const invite = shallowRef<PlatformUserInvite>()
const fetchError = shallowRef<unknown>()
const actionError = shallowRef<unknown>()
const formError = ref<FormError>()
const feedback = ref<Feedback>()
const copyFeedback = ref<'members.copied' | 'members.copyFailed'>()
const editorForm = ref<HTMLFormElement>()
const loading = ref(true)
const busy = ref(false)
const form = reactive({ username: '', password: '', repeat: '', role: 'member' as PlatformUser['role'], disabled: false,
  capabilities: [] as string[], deviceAcl: {} as Record<string, string[]> })
const inviteUrl = computed(() => invite.value ? memberInviteLink(invite.value.code) : '')
const lastActiveOwner = computed(() => {
  if (editor.value?.kind !== 'edit') return false
  const selected = editor.value.user
  return selected.role === 'owner' && !selected.disabled &&
    !directory.value?.users.some(user => user.userId !== selected.userId && user.role === 'owner' && !user.disabled)
})

let query: AbortController | undefined
let mutation: AbortController | undefined
let inviteTimer: ReturnType<typeof setTimeout> | undefined

async function refresh() {
  if (page.value !== 'users') return
  query?.abort()
  const request = new AbortController()
  query = request
  loading.value = true
  fetchError.value = undefined
  try {
    const snapshot = await fetchPlatformUsers(request.signal)
    if (!request.signal.aborted) directory.value = snapshot
  } catch (cause) {
    if (!request.signal.aborted) fetchError.value = cause
  } finally {
    if (!request.signal.aborted) {
      query = undefined
      loading.value = false
    }
  }
}

function hideInvite() {
  clearTimeout(inviteTimer)
  invite.value = undefined
  copyFeedback.value = undefined
}

function closeEditor() {
  editor.value = undefined
  form.password = ''
  form.repeat = ''
  formError.value = undefined
}

function openEditor(next: Editor) {
  hideInvite()
  closeEditor()
  feedback.value = undefined
  actionError.value = undefined
  const user = next.kind === 'create' ? undefined : next.user
  const deviceAcl = user?.deviceAcl ?? {}
  const deviceIds = [...new Set([...(directory.value?.devices ?? []), ...Object.keys(deviceAcl)])].sort()
  Object.assign(form, { username: user?.username ?? '', role: user?.role ?? 'member', disabled: !!user?.disabled,
    capabilities: [...(user?.capabilities ?? [])],
    deviceAcl: Object.fromEntries(deviceIds.map(id => [id, Object.hasOwn(deviceAcl, id) ? [...deviceAcl[id]] : []])) })
  editor.value = next
  void nextTick(() => editorForm.value?.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled)')?.focus())
}

function clearRequests() {
  query?.abort()
  mutation?.abort()
  hideInvite()
  closeEditor()
}

watch(page, current => {
  clearRequests()
  if (current === 'users') void refresh()
})
onMounted(refresh)
onActivated(() => { if (!query || query.signal.aborted) void refresh() })
onDeactivated(clearRequests)
onBeforeUnmount(clearRequests)

async function perform(work: (signal: AbortSignal) => Promise<void>) {
  if (busy.value || loading.value) return
  const request = new AbortController()
  mutation = request
  busy.value = true
  actionError.value = undefined
  feedback.value = undefined
  try { await work(request.signal) }
  catch (cause) { if (!request.signal.aborted) actionError.value = cause }
  finally {
    if (mutation === request) {
      mutation = undefined
      busy.value = false
    }
  }
}

function issueInvite() {
  closeEditor()
  hideInvite()
  return perform(async signal => {
    const issued = await invitePlatformUser(signal)
    if (signal.aborted) return
    if (!validInviteCode(issued.code) || !Number.isFinite(issued.expiresMs) || issued.expiresMs <= Date.now()) {
      throw new Error('invalid_invitation')
    }
    invite.value = issued
    inviteTimer = setTimeout(hideInvite, Math.min(issued.expiresMs - Date.now(), 86_400_000))
  })
}

async function copyInvitation(text: string) {
  const current = invite.value
  const copied = await copyText(text)
  if (invite.value === current) copyFeedback.value = copied ? 'members.copied' : 'members.copyFailed'
}

function canDelete(user: PlatformUser) {
  return user.userId !== directory.value?.rootUserId && user.userId !== authState.value?.identity?.userId &&
    (user.role !== 'owner' || user.disabled ||
      directory.value?.users.some(other => other.userId !== user.userId && other.role === 'owner' && !other.disabled))
}

function deleteMember(user: PlatformUser) {
  if (!canDelete(user)) return
  closeEditor()
  hideInvite()
  return perform(async signal => {
    const confirmed = await confirmAction({ message: t('members.deleteConfirm', { username: user.username }), danger: true,
      confirmText: t('members.delete'), cancelText: t('common.cancel') })
    if (!confirmed || signal.aborted) return
    await changePlatformUser({ action: 'delete', userId: user.userId, expectedRevision: user.revision }, signal)
    if (signal.aborted) return
    feedback.value = 'members.deleted'
    await refresh()
    if (!signal.aborted) emit('changed')
  })
}

function saveEditor() {
  const current = editor.value
  if (!current || busy.value || loading.value) return
  formError.value = undefined
  const name = form.username.trim()
  if (current.kind === 'create' && !validUsername(name)) formError.value = 'auth.usernameInvalid'
  else if (current.kind !== 'edit' && !validPassword(form.password)) formError.value = 'auth.passwordInvalid'
  else if (current.kind !== 'edit' && form.password !== form.repeat) formError.value = 'auth.passwordMismatch'
  else if (lastActiveOwner.value && (form.role !== 'owner' || form.disabled)) formError.value = 'members.lastOwner'
  if (formError.value) return

  let change: PlatformUserChange
  if (current.kind === 'create') change = { action: 'create', username: name, password: form.password }
  else {
    const target = { userId: current.user.userId, expectedRevision: current.user.revision }
    change = current.kind === 'reset' ? { ...target, action: 'reset', password: form.password } :
      { ...target, action: 'update', role: form.role, disabled: form.disabled, capabilities: [...form.capabilities],
        deviceAcl: Object.fromEntries(Object.entries(form.deviceAcl).filter(([, permissions]) => permissions.length)) }
  }
  return perform(async signal => {
    try { await changePlatformUser(change, signal) }
    catch (cause) {
      if (signal.aborted) return
      if (!(cause instanceof ApiError) || cause.status !== 409) throw cause
      if (change.action === 'create') {
        formError.value = 'auth.usernameTaken'
        return
      }
      closeEditor()
      feedback.value = 'members.changed'
      await refresh()
      return
    }
    if (signal.aborted) return
    closeEditor()
    feedback.value = change.action === 'create' ? 'members.created' : change.action === 'reset' ? 'members.passwordReset' : 'members.saved'
    await refresh()
    if (!signal.aborted) emit('changed')
  })
}
</script>

<template>
  <section class="domain" :aria-busy="page === 'users' && (loading || busy)">
    <header class="domain-header">
      <h1>{{ t('members.title') }}</h1>
      <div v-if="page === 'users'" class="domain-actions">
        <button type="button" class="domain-button" :disabled="loading || busy || !directory" @click="openEditor({ kind: 'create' })">
          <UserPlus :size="15" aria-hidden="true" />{{ t('members.create') }}
        </button>
        <button type="button" class="domain-button" data-tone="brand" :disabled="loading || busy || !directory" @click="issueInvite">
          <Link :size="15" aria-hidden="true" />{{ t('members.invite') }}
        </button>
      </div>
    </header>
    <nav v-if="pages.length > 1" class="wb-tabs" role="tablist" :aria-label="t('members.title')">
      <button
        v-for="item in pages"
        :key="item.id"
        class="wb-tab"
        type="button"
        role="tab"
        :aria-selected="page === item.id"
        :aria-pressed="page === item.id"
        @click="selectedPage = item.id"
      >
        {{ t(item.label) }}
      </button>
    </nav>

    <BusinessRoleManagement v-if="page === 'roles'" @changed="emit('changed')" />
    <ExternalClientManagement v-else-if="page === 'clients'" />
    <template v-else-if="page === 'users'">
      <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
      <p v-if="feedback" class="domain-notice" role="status">{{ t(feedback) }}</p>

      <article v-if="invite" class="sh-card domain-section member-invite-card">
        <div class="domain-row domain-split">
          <h2>{{ t('members.invitation') }}</h2>
          <button type="button" class="domain-button" @click="hideInvite">{{ t('common.close') }}</button>
        </div>
        <p class="domain-muted">{{ t('members.expires', { time: formatDate(locale, invite.expiresMs) }) }}</p>
        <div class="invite-field">
          <label class="domain-field">{{ t('members.inviteCode') }}
            <input :value="invite.code" class="domain-input" autocomplete="off" readonly />
          </label>
          <button type="button" class="domain-button" @click="copyInvitation(invite.code)">{{ t('members.copyCode') }}</button>
        </div>
        <div class="invite-field">
          <label class="domain-field">{{ t('members.inviteLink') }}
            <input :value="inviteUrl" class="domain-input" autocomplete="off" readonly />
          </label>
          <button type="button" class="domain-button" @click="copyInvitation(inviteUrl)">{{ t('members.copyLink') }}</button>
        </div>
        <p v-if="copyFeedback" class="domain-muted" role="status">{{ t(copyFeedback) }}</p>
      </article>

      <section class="domain-stack">
        <div class="wb-section-head">
          <h2 class="wb-section-title">{{ t('members.list') }}</h2>
          <span v-if="directory?.users.length" class="domain-muted domain-numeric">{{ directory.users.length }}</span>
        </div>
        <div v-if="fetchError" class="sh-card domain-section">
          <p class="domain-error" role="alert">{{ publicError(locale, fetchError) }}</p>
          <div><button type="button" class="domain-button" @click="refresh">{{ t('common.retry') }}</button></div>
        </div>
        <p v-else-if="loading && !directory" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="!directory?.users.length" class="domain-empty-box">{{ t('common.empty') }}</p>
        <div v-if="directory?.users.length" class="wb-table-wrap">
          <table class="wb-table">
            <thead>
              <tr>
                <th>{{ t('auth.username') }}</th>
                <th>{{ t('members.role') }}</th>
                <th>{{ t('members.active') }}</th>
                <th class="col-actions">{{ t('members.edit') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="user in directory.users" :key="user.userId">
                <td><strong class="domain-wrap">{{ user.username }}</strong></td>
                <td>
                  <span class="domain-badge" :data-tone="user.role === 'owner' ? 'brand' : undefined">
                    {{ t(user.role === 'owner' ? 'members.owner' : 'members.member') }}
                  </span>
                </td>
                <td>
                  <span class="domain-badge" :data-tone="user.disabled ? 'warn' : 'ok'">
                    {{ t(user.disabled ? 'members.disabled' : 'members.active') }}
                  </span>
                </td>
                <td class="col-actions">
                  <button
                    type="button"
                    class="wb-ghost-btn"
                    data-tone="brand"
                    :disabled="loading || busy || !!fetchError"
                    :aria-label="t('members.editFor', { username: user.username })"
                    @click="openEditor({ kind: 'edit', user })"
                  >
                    {{ t('members.edit') }}
                  </button>
                  <button
                    type="button"
                    class="wb-ghost-btn"
                    :disabled="loading || busy || !!fetchError"
                    :aria-label="t('members.resetFor', { username: user.username })"
                    @click="openEditor({ kind: 'reset', user })"
                  >
                    {{ t('members.reset') }}
                  </button>
                  <button
                    v-if="canDelete(user)"
                    type="button"
                    class="wb-ghost-btn"
                    data-tone="err"
                    :disabled="loading || busy || !!fetchError"
                    :aria-label="t('members.deleteFor', { username: user.username })"
                    @click="deleteMember(user)"
                  >
                    {{ t('members.delete') }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div v-if="editor" class="wb-drawer-backdrop" @click.self="closeEditor">
        <aside class="wb-drawer" role="dialog" :aria-label="editor.kind === 'edit' ? t('members.editFor', { username: editor.user.username }) : editor.kind === 'reset' ? t('members.resetFor', { username: editor.user.username }) : t('members.create')">
          <header class="wb-drawer-header">
            <div>
              <h2 v-if="editor.kind === 'edit'">{{ t('members.editFor', { username: editor.user.username }) }}</h2>
              <h2 v-else-if="editor.kind === 'reset'">{{ t('members.resetFor', { username: editor.user.username }) }}</h2>
              <h2 v-else>{{ t('members.create') }}</h2>
            </div>
            <button type="button" class="wb-ghost-btn" :aria-label="t('common.cancel')" @click="closeEditor">
              <X :size="16" />
            </button>
          </header>
          <div class="wb-drawer-body">
            <form ref="editorForm" class="domain-stack" @submit.prevent="saveEditor">
              <fieldset :disabled="busy || loading" class="member-fields">
                <label v-if="editor.kind === 'create'" class="domain-field">{{ t('auth.username') }}
                  <input v-model="form.username" class="domain-input" autocomplete="off" maxlength="32" required />
                </label>
                <template v-if="editor.kind !== 'edit'">
                  <label class="domain-field">{{ t(editor.kind === 'reset' ? 'members.newPassword' : 'auth.password') }}
                    <input v-model="form.password" class="domain-input" type="password" autocomplete="new-password" maxlength="1024" required />
                  </label>
                  <label class="domain-field">{{ t('auth.repeatPassword') }}
                    <input v-model="form.repeat" class="domain-input" type="password" autocomplete="new-password" maxlength="1024" required />
                  </label>
                </template>
                <template v-else>
                  <label class="domain-field">{{ t('members.role') }}
                    <select v-model="form.role" class="domain-input" :disabled="lastActiveOwner">
                      <option value="owner">{{ t('members.owner') }}</option>
                      <option value="member">{{ t('members.member') }}</option>
                    </select>
                  </label>
                  <label class="member-check"><input v-model="form.disabled" type="checkbox" :disabled="lastActiveOwner" />{{ t('members.disable') }}</label>
                  <p v-if="lastActiveOwner" class="domain-muted">{{ t('members.lastOwner') }}</p>
                  <fieldset class="permission-group">
                    <legend>{{ t('members.capabilities') }}</legend>
                    <div class="permission-options">
                      <label v-for="(label, capability) in capabilities" :key="capability" class="member-check">
                        <input v-model="form.capabilities" type="checkbox" :value="capability" />{{ t(label) }}
                      </label>
                    </div>
                  </fieldset>
                  <fieldset class="permission-group">
                    <legend>{{ t('members.devices') }}</legend>
                    <p v-if="Object.keys(form.deviceAcl).length === 0" class="domain-muted">{{ t('members.noDevices') }}</p>
                    <fieldset v-for="(_, deviceId) in form.deviceAcl" :key="deviceId" class="device-permissions">
                      <legend class="domain-wrap">{{ deviceId }}</legend>
                      <div class="domain-actions">
                        <label v-for="(label, permission) in devicePermissions" :key="permission" class="member-check">
                          <input v-model="form.deviceAcl[deviceId]" type="checkbox" :value="permission" />{{ t(label) }}
                        </label>
                      </div>
                    </fieldset>
                  </fieldset>
                </template>
              </fieldset>
              <p v-if="formError" class="domain-error" role="alert">{{ t(formError) }}</p>
              <div class="domain-actions">
                <button type="submit" class="domain-button" data-tone="brand" :disabled="loading || busy">
                  {{ t(editor.kind === 'create' ? 'members.create' : editor.kind === 'reset' ? 'members.reset' : 'common.save') }}
                </button>
                <button type="button" class="domain-button" :disabled="busy" @click="closeEditor">{{ t('common.cancel') }}</button>
              </div>
            </form>
          </div>
        </aside>
      </div>
    </template>
  </section>
</template>

<style scoped>
.member-invite-card { border-color: var(--sh-brand-border); background: color-mix(in srgb, var(--sh-brand-soft) 35%, var(--sh-card)); }
.member-fields, .device-permissions { min-width: 0; padding: 0; margin: 0; border: 0; }
.member-fields { display: grid; gap: 12px; }
.permission-group { display: grid; gap: 8px; min-width: 0; margin: 0; padding: 10px; border: 1px solid var(--sh-border); border-radius: 8px; }
.permission-group > legend, .device-permissions > legend { padding: 0 4px; font-weight: 600; font-size: 12.5px; }
.device-permissions > legend { padding: 0; margin-bottom: 5px; }
.device-permissions + .device-permissions { margin-top: 6px; }
.permission-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 8px; }
.member-check { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.member-check input { accent-color: var(--sh-brand); }
.invite-field { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: end; }
</style>
