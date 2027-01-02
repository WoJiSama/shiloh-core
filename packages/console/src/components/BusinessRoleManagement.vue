<script setup lang="ts">
import { computed, reactive, ref, shallowRef } from 'vue'
import { X } from 'lucide-vue-next'
import { publicError } from '../domains/resource'
import { confirmAction } from '../lib/confirmDialog'
import {
  canGrantTaskPermission, changeBusinessRole, fetchBusinessRoles, taskPermissionLabels,
  useManagementDirectory, type BusinessRole, type TaskPermission,
} from '../lib/platformUsersUi'
import { useUiPreferences } from '../shared-ui'

const emit = defineEmits<{ changed: [] }>()
const { locale, t } = useUiPreferences()
const editing = shallowRef<BusinessRole | 'new'>()
const form = reactive({ name: '', permissions: [] as TaskPermission[] })
const memberId = ref('')
const roleIds = ref<string[]>([])
const { directory, loading, loadError, actionError, busy, perform, refresh } = useManagementDirectory(fetchBusinessRoles, clear)
const member = computed(() => directory.value?.users.find(user => user.userId === memberId.value))
const rolesChanged = computed(() => {
  const existing = member.value?.roleIds ?? []
  return existing.length !== roleIds.value.length || existing.some(roleId => !roleIds.value.includes(roleId))
})

function canChange(role: BusinessRole) {
  return role.permissions.every(canGrantTaskPermission)
}
function roleName(role: BusinessRole) {
  if (role.roleId === 'builtin:admin') return t('members.builtinAdmin')
  if (role.roleId === 'builtin:member') return t('members.builtinMember')
  return role.name
}
function clear() {
  editing.value = undefined
  memberId.value = ''
  roleIds.value = []
}
function edit(role: BusinessRole | 'new') {
  actionError.value = undefined
  editing.value = role
  Object.assign(form, role === 'new' ? { name: '', permissions: [] } :
    { name: role.name, permissions: [...role.permissions] })
}
function selectMember() {
  actionError.value = undefined
  roleIds.value = [...(member.value?.roleIds ?? [])]
}
function saveRole() {
  const current = editing.value
  if (!current || !form.name.trim()) return
  return perform(async signal => {
    const fields = { name: form.name.trim(), permissions: [...form.permissions] }
    await changeBusinessRole(current === 'new' ? { action: 'create', ...fields } :
      { action: 'update', roleId: current.roleId, expectedRevision: current.revision, ...fields }, signal)
    if (signal.aborted) return
    clear()
    await refresh()
    if (!signal.aborted) emit('changed')
  })
}
function deleteRole(role: BusinessRole) {
  return perform(async signal => {
    const confirmed = await confirmAction({
      message: t('members.deleteRoleConfirm', { name: roleName(role) }), danger: true,
      confirmText: t('members.deleteRole'), cancelText: t('common.cancel'),
    })
    if (!confirmed || signal.aborted) return
    await changeBusinessRole({ action: 'delete', roleId: role.roleId, expectedRevision: role.revision }, signal)
    if (signal.aborted) return
    clear()
    await refresh()
    if (!signal.aborted) emit('changed')
  })
}
function assignRoles() {
  const current = member.value
  if (!current || !rolesChanged.value) return
  return perform(async signal => {
    await changeBusinessRole({ action: 'assign', userId: current.userId, expectedRevision: current.revision,
      roleIds: [...roleIds.value] }, signal)
    if (signal.aborted) return
    await refresh()
    if (!signal.aborted) {
      selectMember()
      emit('changed')
    }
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

    <template v-if="directory">
      <div v-if="editing" class="wb-drawer-backdrop" @click.self="editing = undefined">
        <aside class="wb-drawer" role="dialog" :aria-label="t(editing === 'new' ? 'members.createRole' : 'members.editRole')">
          <header class="wb-drawer-header">
            <h2>{{ t(editing === 'new' ? 'members.createRole' : 'members.editRole') }}</h2>
            <button type="button" class="wb-ghost-btn" :aria-label="t('common.cancel')" @click="editing = undefined"><X :size="16" /></button>
          </header>
          <div class="wb-drawer-body">
            <form class="domain-stack" @submit.prevent="saveRole">
              <fieldset class="domain-stack management-fields" :disabled="busy || loading">
                <label class="domain-field">{{ t('members.roleName') }}
                  <input v-model="form.name" class="domain-input" required maxlength="100" />
                </label>
                <fieldset class="management-options">
                  <legend>{{ t('members.businessPermissions') }}</legend>
                  <label v-for="(label, permission) in taskPermissionLabels" :key="permission">
                    <input v-model="form.permissions" type="checkbox" :value="permission" :disabled="!canGrantTaskPermission(permission)" />
                    {{ t(label) }}
                  </label>
                </fieldset>
                <div class="domain-actions">
                  <button class="domain-button" type="submit" data-tone="brand">{{ t('common.save') }}</button>
                  <button class="domain-button" type="button" @click="editing = undefined">{{ t('common.cancel') }}</button>
                </div>
              </fieldset>
            </form>
          </div>
        </aside>
      </div>

      <div class="wb-bento">
        <section class="domain-stack">
          <div class="wb-section-head">
            <h2 class="wb-section-title">{{ t('members.businessRoles') }}</h2>
            <button class="domain-button" data-tone="brand" type="button" :disabled="busy || loading || !!loadError" @click="edit('new')">
              {{ t('members.createRole') }}
            </button>
          </div>
          <div class="wb-table-wrap">
            <table class="wb-table">
              <thead>
                <tr>
                  <th>{{ t('members.roleName') }}</th>
                  <th>{{ t('members.businessPermissions') }}</th>
                  <th class="col-actions">{{ t('members.editRole') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="role in directory.roles" :key="role.roleId">
                  <td><strong class="domain-wrap">{{ roleName(role) }}</strong></td>
                  <td>
                    <div class="domain-actions">
                      <span v-for="permission in role.permissions" :key="permission" class="domain-badge">
                        {{ t(taskPermissionLabels[permission]) }}
                      </span>
                      <span v-if="!role.permissions.length" class="domain-muted">{{ t('members.noPermissions') }}</span>
                    </div>
                  </td>
                  <td class="col-actions">
                    <template v-if="!role.builtIn">
                      <button class="wb-ghost-btn" data-tone="brand" type="button" :disabled="busy || loading || !canChange(role)" @click="edit(role)">
                        {{ t('members.editRole') }}
                      </button>
                      <button class="wb-ghost-btn" data-tone="err" type="button" :disabled="busy || loading || !canChange(role)" @click="deleteRole(role)">
                        {{ t('members.deleteRole') }}
                      </button>
                    </template>
                    <span v-else class="domain-muted">{{ t('members.builtin') }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <article class="sh-card domain-section">
          <h2>{{ t('members.assignRoles') }}</h2>
          <form class="domain-stack" @submit.prevent="assignRoles">
            <fieldset class="domain-stack management-fields" :disabled="busy || loading || !!loadError">
              <label class="domain-field">{{ t('members.selectMember') }}
                <select v-model="memberId" class="domain-input" @change="selectMember">
                  <option value="">{{ t('members.selectMember') }}</option>
                  <option v-for="user in directory.users" :key="user.userId" :value="user.userId">{{ user.username }}</option>
                </select>
              </label>
              <fieldset v-if="member" class="management-options">
                <legend>{{ t('members.businessRoles') }}</legend>
                <label v-for="role in directory.roles" :key="role.roleId">
                  <input v-model="roleIds" type="checkbox" :value="role.roleId" :disabled="!canChange(role)" />
                  {{ roleName(role) }}
                </label>
              </fieldset>
              <div><button class="domain-button" type="submit" data-tone="brand" :disabled="!member || !rolesChanged">{{ t('common.save') }}</button></div>
            </fieldset>
          </form>
        </article>
      </div>
    </template>
  </div>
</template>

<style src="./memberManagement.css"></style>
