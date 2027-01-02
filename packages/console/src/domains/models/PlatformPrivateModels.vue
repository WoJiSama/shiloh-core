<script setup lang="ts">
import { ref, shallowRef } from 'vue'
import { Plus } from 'lucide-vue-next'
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
  const key = failureReasons.find((candidate) => candidate === reason)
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
  draft.value = {
    ...(channel ? { previous: channel } : {}),
    baseUrl: channel?.baseUrl ?? '',
    model: channel?.model ?? '',
    apiKey: '',
    enabled: channel?.enabled ?? true,
  }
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
      if (result.privateChannels.find((channel) => channel.channelId === change.channelId)?.credentialState === 'active') {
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
  await submit({
    action: 'private-save',
    ...(previous ? { channelId: previous.channelId } : {}),
    baseUrl,
    model,
    enabled,
    ...(apiKey ? { apiKey } : {}),
    expectedRevision: previous?.revision ?? 0,
  })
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
    <div class="wb-toolbar">
      <h3 id="private-models-heading" class="wb-section-title">{{ t('privateModels.title') }}</h3>
      <button v-if="!draft" class="domain-button" data-tone="brand" type="button" :disabled="busy" @click="edit()">
        <Plus :size="14" aria-hidden="true" />{{ t('privateModels.add') }}
      </button>
    </div>
    <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
    <p v-if="probeFailed" class="domain-error" role="alert">{{ t('privateModels.testFailed') }}</p>
    <p v-if="success" class="domain-notice" role="status">{{ t(success) }}</p>

    <form v-if="draft" class="sh-card domain-section private-form" @submit.prevent="save">
      <label class="domain-field">{{ t('privateModels.endpoint') }}
        <input v-model.trim="draft.baseUrl" name="baseUrl" type="url" class="domain-input" autocomplete="off" maxlength="2048"
          aria-describedby="private-model-endpoint-help" required :disabled="busy" />
      </label>
      <p id="private-model-endpoint-help" class="domain-muted">{{ t('privateModels.endpointHelp') }}</p>
      <label class="domain-field">{{ t('models.model') }}
        <input v-model.trim="draft.model" name="model" class="domain-input" autocomplete="off" maxlength="128" required :disabled="busy" />
      </label>
      <label class="domain-field">{{ t('privateModels.apiKey') }}
        <input v-model="draft.apiKey" name="apiKey" type="password" class="domain-input" autocomplete="new-password" maxlength="8192"
          :required="!draft.previous?.credentialConfigured" :aria-describedby="draft.previous?.credentialConfigured ? 'private-model-key-help' : undefined"
          :disabled="busy" />
      </label>
      <p v-if="draft.previous?.credentialConfigured" id="private-model-key-help" class="domain-muted">{{ t('privateModels.keepKey') }}</p>
      <label class="private-enabled"><input v-model="draft.enabled" name="enabled" type="checkbox" :disabled="busy" /> {{ t('privateModels.enabled') }}</label>
      <p v-if="invalid" class="domain-error" role="alert">{{ t('privateModels.invalid') }}</p>
      <div class="domain-actions">
        <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
        <button class="domain-button" type="button" :disabled="busy" @click="reset">{{ t('common.cancel') }}</button>
      </div>
    </form>

    <div v-if="!channels.length && !draft" class="domain-empty-box">
      <p>{{ t('privateModels.empty') }}</p>
      <button class="domain-button" data-tone="brand" type="button" :disabled="busy" @click="edit()">
        <Plus :size="14" aria-hidden="true" />{{ t('privateModels.add') }}
      </button>
    </div>

    <div v-else-if="channels.length" class="wb-card-grid-wide">
      <article v-for="channel in channels" :key="channel.channelId" class="wb-tile">
        <div class="wb-tile-head">
          <div class="wb-tile-title">
            <span class="wb-dot" :data-tone="channel.enabled && channel.credentialState !== 'disabled' ? 'ok' : 'warn'" aria-hidden="true" />
            <span class="domain-truncate">{{ channel.model }}</span>
          </div>
          <span class="domain-badge" :data-tone="channel.enabled ? 'ok' : undefined">{{ t(channel.enabled ? 'common.on' : 'common.off') }}</span>
        </div>
        <div class="wb-tile-body">
          <span class="domain-wrap">{{ channel.baseUrl }}</span>
          <span v-if="channel.credentialState">{{ t(`privateModels.${channel.credentialState}`) }}</span>
          <span v-else-if="channel.credentialConfigured">{{ t('privateModels.keySaved') }}</span>
          <span v-if="reasonLabel(channel.reason)" class="private-warn">{{ reasonLabel(channel.reason) }}</span>
          <span v-if="channel.cooldownUntil && channel.cooldownUntil > Date.now()">
            {{ t('models.remoteCooldown', { time: formatDate(locale, channel.cooldownUntil) }) }}
          </span>
        </div>
        <div class="wb-tile-foot">
          <div class="domain-actions">
            <button v-if="channel.credentialConfigured" class="wb-ghost-btn" data-tone="brand" type="button" :disabled="busy" @click="test(channel)">{{ t('privateModels.test') }}</button>
            <button class="wb-ghost-btn" type="button" :disabled="busy" @click="edit(channel)">{{ t('privateModels.edit') }}</button>
          </div>
          <button class="wb-ghost-btn" data-tone="err" type="button" :disabled="busy || pendingRemoval?.channelId === channel.channelId" @click="confirmRemoval(channel)">{{ t('privateModels.remove') }}</button>
        </div>
        <div v-if="pendingRemoval?.channelId === channel.channelId" class="private-confirm">
          <p>{{ t('privateModels.confirmRemove') }}</p>
          <div class="domain-actions">
            <button class="domain-button" data-tone="err" type="button" :disabled="busy" @click="remove">{{ t('privateModels.remove') }}</button>
            <button class="domain-button" type="button" :disabled="busy" @click="reset">{{ t('common.cancel') }}</button>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.private-form { max-width: 640px; }
.private-enabled { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
.private-warn { color: var(--sh-warn); }
.private-confirm { display: grid; gap: 8px; padding-top: 8px; border-top: 1px solid var(--sh-border); font-size: 12.5px; }
</style>
