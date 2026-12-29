// Preload only in the dedicated rehearsal Hub. Prevent calls to imported model providers.
const send = globalThis.fetch
const gateway = 'http://127.0.0.1:38711/outbound'
globalThis.fetch = async (resource, init) => {
  const url = new URL(resource instanceof Request ? resource.url : resource)
  if (!process.env.SHILOH_CHANNEL_NODES || url.href !== gateway || init?.method !== 'POST') {
    throw new Error('External HTTP disabled in rehearsal')
  }
  return send(resource, { ...init, redirect: 'error' })
}
const { REHEARSAL_QQ_ACCOUNT_ID: accountId, REHEARSAL_QQ_OWNER_ID: senderId } = process.env
if (accountId || senderId) {
  if (![accountId, senderId].every(id => typeof id === 'string' && /^[1-9][0-9]{0,19}$/u.test(id)) ||
      accountId === senderId || !process.env.REHEARSAL_QQ_SIGNING_KEY) throw new Error('Invalid rehearsal channel')
  process.env.SHILOH_CHANNEL_NODES = JSON.stringify([{ nodeId: 'qq-rehearsal', endpoint: gateway,
    signingKeyEnv: 'REHEARSAL_QQ_SIGNING_KEY', accountId, conversationId: senderId, senderId,
    supportsQuotedReplies: true }])
}
