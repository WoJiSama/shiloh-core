<script setup lang="ts">
import { computed, reactive, ref, shallowRef } from 'vue'
import { X } from 'lucide-vue-next'
import { publicError } from '../domains/resource'
import { authState } from '../lib/api'
import { confirmAction } from '../lib/confirmDialog'
import { copyText } from '../lib/copyText'
import {
  canGrantTaskPermission, changeExternalClient, externalPermissions, fetchExternalClients,
  taskPermissionLabels, useManagementDirectory, type ExternalClient, type TaskPermission,
} from '../lib/platformUsersUi'
import { useUiPreferences } from '../shared-ui'

const { locale, t } = useUiPreferences()
const editing = shallowRef<ExternalClient | 'new'>()
const secret = ref('')
const copyFeedback = ref<'members.copied' | 'members.copyFailed'>()
const form = reactive({ name: '', defaultSubmitterUserId: '', baselineIds: '', permissions: ['tasks.submit'] as TaskPermission[], disabled: false })
const { directory, loading, loadError, actionError, busy, perform, refresh } = useManagementDirectory(fetchExternalClients, clear)
const users = computed(() => directory.value?.users.filter(user => canUseSubmitter(user.userId)) ?? [])
const canSave = computed(() => form.name.trim() && (form.disabled ? form.defaultSubmitterUserId || !form.baselineIds.trim() :
  users.value.some(user => user.userId === form.defaultSubmitterUserId && !user.disabled)))
const canChooseBaselines = computed(() => {
  const identity = authState.value?.identity
  return !identity || canGrantTaskPermission('*') || identity.userId === form.defaultSubmitterUserId
})

function canUseSubmitter(userId: string) {
  const identity = authState.value?.identity
  return !identity || !userId || userId === identity.userId || canGrantTaskPermission('tasks.submit.as_any')
}
function canGrantOwnRead(userId: string) {
  const identity = authState.value?.identity
  return !identity || !userId || identity.userId === userId || canGrantTaskPermission('tasks.read.all')
}
function canChange(client: ExternalClient) {
  const identity = authState.value?.identity
  return canUseSubmitter(client.defaultSubmitterUserId) && client.permissions.every(canGrantTaskPermission) &&
    (!client.permissions.includes('tasks.read.own') || canGrantOwnRead(client.defaultSubmitterUserId)) &&
    (!identity || !client.baselineIds.length || canGrantTaskPermission('*') || client.defaultSubmitterUserId === identity.userId)
}
function submitterName(client: ExternalClient) {
  return directory.value?.users.find(user => user.userId === client.defaultSubmitterUserId)?.username ??
    (client.defaultSubmitterUserId || t('members.noSubmitter'))
}
function hideSecret() {
  secret.value = ''
  copyFeedback.value = undefined
}
function clear() {
  editing.value = undefined
  hideSecret()
}
function edit(client: ExternalClient | 'new') {
  hideSecret()
  actionError.value = undefined
  editing.value = client
  const defaultUser = users.value.find(user => !user.disabled && user.userId === authState.value?.identity?.userId)
  Object.assign(form, client === 'new' ? {
    name: '', defaultSubmitterUserId: defaultUser?.userId ?? '', baselineIds: '', permissions: ['tasks.submit'], disabled: false,
  } : { name: client.name, defaultSubmitterUserId: client.defaultSubmitterUserId, baselineIds: client.baselineIds.join('\n'),
    permissions: [...client.permissions], disabled: client.disabled })
}
function updateSubmitter() {
  form.baselineIds = ''
  if (!canGrantOwnRead(form.defaultSubmitterUserId)) form.permissions = form.permissions.filter(item => item !== 'tasks.read.own')
}
async function copySecret() {
  const current = secret.value
  const copied = await copyText(current)
  if (current && current === secret.value) copyFeedback.value = copied ? 'members.copied' : 'members.copyFailed'
}
function save() {
  const current = editing.value
  if (!current || !canSave.value) return
  return perform(async signal => {
    const fields = { name: form.name.trim(), defaultSubmitterUserId: form.defaultSubmitterUserId,
      baselineIds: [...new Set(form.baselineIds.split('\n').map(id => id.trim()).filter(Boolean))],
      permissions: [...form.permissions] }
    const result = await changeExternalClient(current === 'new' ? { action: 'create', ...fields } :
      { action: 'update', clientId: current.clientId, expectedRevision: current.revision, disabled: form.disabled, ...fields }, signal)
    if (signal.aborted) return
    editing.value = undefined
    secret.value = result.secret ?? ''
    await refresh()
  })
}
function rotate(client: ExternalClient) {
  hideSecret()
  editing.value = undefined
  return perform(async signal => {
    const confirmed = await confirmAction({
      message: t('members.rotateClientConfirm', { name: client.name }), danger: true,
      confirmText: t('members.rotateClient'), cancelText: t('common.cancel'),
    })
    if (!confirmed || signal.aborted) return
    const result = await changeExternalClient({ action: 'rotate', clientId: client.clientId, expectedRevision: client.revision }, signal)
    if (signal.aborted) return
    secret.value = result.secret ?? ''
    await refresh()
  })
}
</script>

<template>
  <div class="domain-stack" :aria-busy="loading || busy">
    <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <div v-if="loadError" class="sh-card domain-section">
      <p class="domain-error" role="alert">{{ publicError(locale, loadError) }}</p>
      <div><button class="domain-button" type="button" @click="refresh">{{ t('common.retry') }}</button></div>
    </div>
    <p v-else-if="loading && !directory" class="domain-muted" role="status">{{ t('common.loading') }}</p>
    <article v-if="secret" class="sh-card domain-section">
      <div class="domain-row domain-split">
        <h2>{{ t('members.clientKey') }}</h2>
        <button class="domain-button" type="button" @click="hideSecret">{{ t('common.close') }}</button>
      </div>
      <p class="domain-muted">{{ t('members.clientKeyOnce') }}</p>
      <label class="domain-field">{{ t('members.clientKey') }}
        <input :value="secret" class="domain-input" readonly autocomplete="off" spellcheck="false" />
      </label>
      <div><button class="domain-button" type="button" @click="copySecret">{{ t('members.copyKey') }}</button></div>
      <p v-if="copyFeedback" class="domain-muted" role="status">{{ t(copyFeedback) }}</p>
    </article>

    <section v-if="directory" class="domain-stack">
      <div class="wb-section-head">
        <h2 class="wb-section-title">{{ t('members.externalClients') }}</h2>
        <button class="domain-button" data-tone="brand" type="button" :disabled="busy || loading || !!loadError || !canGrantTaskPermission('tasks.submit')" @click="edit('new')">
          {{ t('members.createClient') }}
        </button>
      </div>
      <p v-if="!directory.clients.length" class="domain-empty-box">{{ t('common.empty') }}</p>
      <div v-else class="wb-table-wrap">
        <table class="wb-table">
          <thead>
            <tr>
              <th>{{ t('members.clientName') }}</th>
              <th>{{ t('members.businessPermissions') }}</th>
              <th>{{ t('members.active') }}</th>
              <th class="col-actions">{{ t('members.editClient') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="client in directory.clients" :key="client.clientId">
              <td>
                <span class="wb-cell-title domain-wrap">{{ client.name }}</span>
                <span class="wb-cell-sub">{{ t('members.submitterSummary', { username: submitterName(client) }) }}</span>
              </td>
              <td>
                <div class="domain-actions">
                  <span v-for="permission in client.permissions" :key="permission" class="domain-badge">{{ t(taskPermissionLabels[permission]) }}</span>
                </div>
              </td>
              <td>
                <span class="domain-badge" :data-tone="client.disabled ? 'warn' : 'ok'">{{ t(client.disabled ? 'members.disabled' : 'members.active') }}</span>
              </td>
              <td class="col-actions">
                <button class="wb-ghost-btn" data-tone="brand" type="button" :disabled="busy || loading || !canChange(client)" @click="edit(client)">{{ t('members.editClient') }}</button>
                <button class="wb-ghost-btn" type="button" :disabled="busy || loading || client.disabled || !canChange(client)" @click="rotate(client)">{{ t('members.rotateClient') }}</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div v-if="editing" class="wb-drawer-backdrop" @click.self="clear">
      <aside class="wb-drawer" role="dialog" :aria-label="t(editing === 'new' ? 'members.createClient' : 'members.editClient')">
        <header class="wb-drawer-header">
          <h2>{{ t(editing === 'new' ? 'members.createClient' : 'members.editClient') }}</h2>
          <button type="button" class="wb-ghost-btn" :aria-label="t('common.cancel')" @click="clear"><X :size="16" /></button>
        </header>
        <div class="wb-drawer-body">
          <form class="domain-stack" @submit.prevent="save">
            <fieldset class="domain-stack management-fields" :disabled="busy || loading">
              <label class="domain-field">{{ t('members.clientName') }}
                <input v-model="form.name" class="domain-input" required maxlength="100" />
              </label>
              <label v-if="editing !== 'new'" class="management-check">
                <input v-model="form.disabled" type="checkbox" />{{ t('members.disableClient') }}
              </label>
              <label class="domain-field">{{ t('members.defaultSubmitter') }}
                <select v-model="form.defaultSubmitterUserId" class="domain-input" :required="!form.disabled" @change="updateSubmitter">
                  <option value="" :disabled="!form.disabled">{{ t(form.disabled ? 'members.noSubmitter' : 'members.selectMember') }}</option>
                  <option v-for="user in users" :key="user.userId" :value="user.userId" :disabled="!form.disabled && user.disabled">{{ user.username }}</option>
                </select>
              </label>
              <label class="domain-field">{{ t('members.allowedBaselines') }}
                <textarea v-model="form.baselineIds" class="domain-input" rows="3" :disabled="!form.defaultSubmitterUserId || !canChooseBaselines" />
                <span class="domain-muted">{{ t('members.baselineHint') }}</span>
              </label>
              <fieldset class="management-options">
                <legend>{{ t('members.businessPermissions') }}</legend>
                <label v-for="permission in externalPermissions" :key="permission">
                  <input v-model="form.permissions" type="checkbox" :value="permission"
                    :disabled="permission === 'tasks.submit' || !canGrantTaskPermission(permission) ||
                      (permission === 'tasks.read.own' && !canGrantOwnRead(form.defaultSubmitterUserId))" />
                  {{ t(taskPermissionLabels[permission]) }}
                </label>
              </fieldset>
              <div class="domain-actions">
                <button class="domain-button" type="submit" data-tone="brand" :disabled="!canSave">{{ t('common.save') }}</button>
                <button class="domain-button" type="button" @click="clear">{{ t('common.cancel') }}</button>
              </div>
            </fieldset>
          </form>
        </div>
      </aside>
    </div>
  </div>
</template>

<style src="./memberManagement.css"></style>
