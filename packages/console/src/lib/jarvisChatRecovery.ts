import { onScopeDispose, ref, watch, type Ref } from 'vue'
import { fetchJarvisTurnStatus, jarvisChatErrorMessage, type JarvisChatTurnStatus } from './jarvisApi'
import type { jarvisChatWorkspace } from './jarvisChatState'
import type { PendingChatTurn } from './jarvisChatStorage'

interface SavedChatTurn extends PendingChatTurn {
  status?: JarvisChatTurnStatus
  checking?: boolean
  unavailable?: boolean
}

export function useSavedJarvisTurns(
  chat: ReturnType<typeof jarvisChatWorkspace>,
  supported: Readonly<Ref<boolean>>,
  onComplete: (id: string) => void,
  hasInMemoryRecovery: (turn: PendingChatTurn) => boolean
) {
  const turns = ref<SavedChatTurn[]>(chat.pendingTurns())
  const requests = new AbortController()
  const signal = AbortSignal.any([requests.signal, chat.signal])
  function finish(clientTurnId: string) {
    chat.finishTurn(clientTurnId)
    turns.value = turns.value.filter((item) => item.clientTurnId !== clientTurnId)
  }
  async function check(turn: SavedChatTurn) {
    if (signal.aborted || !supported.value || turn.checking || hasInMemoryRecovery(turn)) return
    turn.checking = true
    turn.unavailable = false
    try {
      const { sessionId, clientTurnId } = turn
      const status = await fetchJarvisTurnStatus(sessionId, clientTurnId, { signal })
      if (signal.aborted) return
      if (status.clientTurnId !== clientTurnId) {
        turn.unavailable = true
        return
      }
      turn.status = status
      if (status.state === 'complete') {
        finish(clientTurnId)
        chat.rememberAvailableSession(sessionId)
        onComplete(sessionId)
      }
    } catch {
      if (!signal.aborted) turn.unavailable = true
    } finally {
      turn.checking = false
    }
  }
  watch(supported, (available) => {
    if (available) for (const turn of turns.value) void check(turn)
  }, { immediate: true })
  chat.signal.addEventListener('abort', () => { turns.value = [] }, { once: true, signal: requests.signal })
  onScopeDispose(() => requests.abort())
  return { turns, check, finish }
}

export function savedChatTurnMessage(turn: SavedChatTurn, locale: string) {
  const tr = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  if (turn.checking) return tr('正在查询上一条消息的发送状态。', 'Checking the previous turn’s status.')
  if (turn.unavailable) return tr('无法查询对话状态，请稍后再查。', 'Turn status is unavailable. Check again shortly.')
  const status = turn.status
  if (status?.state === 'missing') return tr('暂未找到上一条消息的发送记录，请稍后再查。', 'The previous turn has no receipt yet. Check again shortly.')
  if (status?.errorCode || status?.state === 'inflight' || status?.state === 'unknown') {
    return jarvisChatErrorMessage(locale, status.errorCode ?? (status.state === 'unknown' ? 'turn_unknown' : 'turn_inflight'),
      tr('上一条消息的发送结果尚未确认。', 'Delivery of the previous turn is unconfirmed.'))
  }
  if (status?.state === 'failed' || status?.state === 'cancelled') {
    return tr('上一条消息未完成。可以重新撰写消息。', 'The previous turn ended before completing. You can compose a new message.')
  }
  return tr('上一条消息的发送结果尚未确认。', 'Delivery of the previous turn is unconfirmed.')
}
