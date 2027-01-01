<script setup lang="ts">
import { ref, shallowRef } from 'vue'
import { ApiError } from '../../lib/api'
import { formatDate, useUiPreferences } from '../../shared-ui'
import { post, publicError } from '../resource'
import { accountPoolPath, accountPoolTag, type PrivateModelChange, type PrivateModelChannel } from './platformAccounts'
import { poolTag } from './pool'

defineProps<{ channels: readonly PrivateModelChannel[] }>()
const { locale, t } = useUiPreferences()
const draft = ref<{ previous?: PrivateModelChannel; baseUrl: string; model: string; apiKey: string; enabled: boolean }>()
const pendingRemoval = ref<PrivateModelChannel>()
const busy = ref(false)
const invalid = ref(false)
const error = shallowRef<unknown>()
const success = ref<'privateModels.saved' | 'privateModels.removed' | 'privateModels.testPassed'>()
const probeFailed = ref(false)
const failureReasons = ['unauthorized', 'arrears', 'banned', 'rate_limited', 'unavailable'] as const

function reasonLabel(reason: string | undefined) {
  const key = failureReasons.find(candidate => candidate === reason)
  return key ? t(`privateModels.${key}`) : ''
}

function reset() {
  draft.value = undefined
  pendingRemoval.value = undefined
  invalid.value = false
  error.value = undefined
  success.value = undefined
  probeFailed.value = false
}

function edit(channel?: PrivateModelChannel) {
  reset()
  draft.value = { ...(channel ? { previous: channel } : {}),
    baseUrl: channel?.baseUrl ?? '', model: channel?.model ?? '', apiKey: '', enabled: channel?.enabled ?? true }
}

function confirmRemoval(channel: PrivateModelChannel) {
  reset()
  pendingRemoval.value = channel
}

async function submit(change: PrivateModelChange) {
  if (busy.value) return
  busy.value = true
  error.value = undefined
  probeFailed.value = false
  try {
    const result = await post<{ privateChannels: PrivateModelChannel[] }>(accountPoolPath, change, [accountPoolTag, poolTag])
    reset()
    if (change.action === 'private-test') {
      if (result.privateChannels.find(channel => channel.channelId === change.channelId)?.credentialState === 'active') {
        success.value = 'privateModels.testPassed'
      } else probeFailed.value = true
    } else success.value = change.action === 'private-delete' ? 'privateModels.removed' : 'privateModels.saved'
  } catch (cause) {
    if (change.action === 'private-save' && cause instanceof ApiError && cause.details.error === 'invalid_request') invalid.value = true
    else error.value = cause
  } finally { busy.value = false }
}

async function save() {
  const input = draft.value
  if (!input || busy.value) return
  const { previous, baseUrl, model, enabled, apiKey } = input
  invalid.value = !/^https:\/\//iu.test(baseUrl) || !model || (!apiKey && !previous?.credentialConfigured) ||
    (!!apiKey && !/^[\x21-\x7e]{1,8192}$/u.test(apiKey))
  if (invalid.value) return
  input.apiKey = ''
  await submit({ action: 'private-save', ...(previous ? { channelId: previous.channelId } : {}),
    baseUrl, model, enabled, ...(apiKey ? { apiKey } : {}), expectedRevision: previous?.revision ?? 0 })
}

async function remove() {
  const channel = pendingRemoval.value
  if (channel) await submit({ action: 'private-delete', channelId: channel.channelId, expectedRevision: channel.revision })
}

function test(channel: PrivateModelChannel) {
  return submit({ action: 'private-test', channelId: channel.channelId, expectedRevision: channel.revision })
}
</script>

<template>
  <section class="domain-stack" aria-labelledby="private-models-heading">
    <div class="domain-row domain-split">
      <h3 id="private-models-heading">{{ t('privateModels.title') }}</h3>
      <button v-if="!draft" class="domain-button" type="button" :disabled="busy" @click="edit()">{{ t('privateModels.add') }}</button>
    </div>
    <p v-if="!channels.length && !draft" class="domain-muted">{{ t('privateModels.empty') }}</p>
    <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
    <p v-if="probeFailed" class="domain-error" role="alert">{{ t('privateModels.testFailed') }}</p>
    <p v-if="success" class="domain-muted" role="status">{{ t(success) }}</p>
    <div v-for="channel in channels" :key="channel.channelId" class="private-channel domain-stack">
      <div class="domain-row domain-split">
        <div class="domain-wrap private-channel-address">
          <strong>{{ channel.model }}</strong>
          <p class="domain-muted">{{ channel.baseUrl }}</p>
          <p v-if="channel.credentialState" class="domain-muted">{{ t(`privateModels.${channel.credentialState}`) }}</p>
          <p v-else-if="channel.credentialConfigured" class="domain-muted">{{ t('privateModels.keySaved') }}</p>
          <p v-if="reasonLabel(channel.reason)" class="domain-muted">{{ reasonLabel(channel.reason) }}</p>
          <p v-if="channel.cooldownUntil && channel.cooldownUntil > Date.now()" class="domain-muted">
            {{ t('models.remoteCooldown', { time: formatDate(locale, channel.cooldownUntil) }) }}
          </p>
        </div>
        <div class="domain-actions">
          <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">{{ t(channel.enabled ? 'common.on' : 'common.off') }}</span>
          <button v-if="channel.credentialConfigured" class="domain-button" type="button" :disabled="busy" @click="test(channel)">{{ t('privateModels.test') }}</button>
          <button class="domain-button" type="button" :disabled="busy" @click="edit(channel)">{{ t('privateModels.edit') }}</button>
          <button class="domain-button" type="button" :disabled="busy" @click="confirmRemoval(channel)">{{ t('privateModels.remove') }}</button>
        </div>
      </div>
      <div v-if="pendingRemoval?.channelId === channel.channelId" class="domain-row domain-split">
        <p>{{ t('privateModels.confirmRemove') }}</p>
        <div class="domain-actions">
          <button class="domain-button" data-tone="danger" type="button" :disabled="busy" @click="remove">{{ t('privateModels.remove') }}</button>
          <button class="domain-button" type="button" :disabled="busy" @click="reset">{{ t('common.cancel') }}</button>
        </div>
      </div>
    </div>
    <form v-if="draft" class="private-channel private-form" @submit.prevent="save">
      <label>{{ t('privateModels.endpoint') }}
        <input v-model.trim="draft.baseUrl" name="baseUrl" type="url" class="domain-input" autocomplete="off" maxlength="2048"
          aria-describedby="private-model-endpoint-help" required :disabled="busy" />
      </label>
      <p id="private-model-endpoint-help" class="domain-muted">{{ t('privateModels.endpointHelp') }}</p>
      <label>{{ t('models.model') }}
        <input v-model.trim="draft.model" name="model" class="domain-input" autocomplete="off" maxlength="128" required :disabled="busy" />
      </label>
      <label>{{ t('privateModels.apiKey') }}
        <input v-model="draft.apiKey" name="apiKey" type="password" class="domain-input" autocomplete="new-password" maxlength="8192"
          :required="!draft.previous?.credentialConfigured" :aria-describedby="draft.previous?.credentialConfigured ? 'private-model-key-help' : undefined"
          :disabled="busy" />
      </label>
      <p v-if="draft.previous?.credentialConfigured" id="private-model-key-help" class="domain-muted">{{ t('privateModels.keepKey') }}</p>
      <label class="private-enabled"><input v-model="draft.enabled" name="enabled" type="checkbox" :disabled="busy" />{{ t('privateModels.enabled') }}</label>
      <p v-if="invalid" class="domain-error" role="alert">{{ t('privateModels.invalid') }}</p>
      <div class="domain-actions">
        <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
        <button class="domain-button" type="button" :disabled="busy" @click="reset">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.private-channel { border: 1px solid var(--sh-border); border-radius: var(--sh-radius-control); padding: 12px; }
.private-channel-address { min-width: 0; overflow-wrap: anywhere; }
.private-form { display: grid; gap: 10px; }
.private-form label { display: grid; gap: 6px; font-size: 13px; }
.private-form .private-enabled { display: flex; align-items: center; }
</style>
