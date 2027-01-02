import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { useDialog } from 'naive-ui'
import { api } from './api'
import { containerLabel } from './identities'
import { translatePublicMessage } from '../shared-ui/i18n'
import { useUiPreferences } from '../shared-ui/preferences'

export interface Account {
  container: string
  account: string
  nickname?: string
  status: string
  running: boolean
  loginState: string
  qrAvailable: boolean
  memory?: string
  exitIp?: string | null
  sidecar?: string | null
  webui?: string | null
  fingerprint?: { stable: boolean; changes: number; firstSeen: string } | null
}
export interface Traffic {
  recv: number
  send: number
  fail: number
}
export interface OverviewStats {
  total: Traffic
  week: Array<Traffic & { day: string }>
  todayGroups: Record<string, { recv: number; send: number }>
}
export interface AccountResult {
  container: string
  ok: boolean
  error?: string
  note?: string
}
export interface Group {
  id: string
  name?: string
  whitelisted: boolean
  today: { recv: number; send: number }
  bots: string[]
  groupAdmin?: {
    groupGuard: boolean
    groupModeration: boolean
    groupNotice: boolean
    customized: boolean
  }
}
export interface PersonaLibrary {
  revision?: string
  personas: Array<{ id: string; name: string; [key: string]: unknown }>
  accountBindings: Record<string, string>
  groupBindings: Record<string, string>
  privateBinding: string | null
}

export function accountStatus(account: Account) {
  if (!account.running)
    return { label: account.status === 'created' ? '待启动' : '已停止', type: 'default' as const }
  if (account.loginState === '已登录') return { label: '在线', type: 'success' as const }
  if (account.loginState === '待扫码') return { label: '待扫码', type: 'warning' as const }
  if (account.loginState === '掉线') return { label: '已掉线', type: 'error' as const }
  return { label: '状态检测中', type: 'warning' as const }
}
const apiErrorMessages = new Map([
  ['invalid_request', '请求参数无效，请检查填写的内容。'],
  ['version_conflict', '数据已更新，请重新加载后再保存。'],
  ['conflict', '当前状态与操作冲突，请刷新后重试。'],
  ['forbidden_text', '内容未通过安全检查，请修改后重试。'],
  ['forbidden', '当前账号无权执行此操作。'],
  ['permission_denied', '当前账号无权执行此操作。'],
  ['unauthorized', '登录状态已失效，请重新登录。'],
  ['session_expired', '登录状态已过期，请重新登录。'],
  ['not_found', '找不到所请求的记录或功能。'],
  ['method_not_allowed', '当前接口不支持此操作。'],
  ['unavailable', '服务暂不可用，请稍后重试。'],
  ['service_unavailable', '服务暂不可用，请稍后重试。'],
  ['bad_gateway', '服务网关响应异常，请稍后重试。'],
  ['gateway_timeout', '服务响应超时，请稍后重试。'],
  ['internal_error', '服务内部出现异常，请稍后重试。'],
  ['rate_limited', '操作过于频繁，请稍后再试。'],
  ['too_many_requests', '操作过于频繁，请稍后再试。'],
  ['timeout', '请求超时，请检查网络连接后重试。'],
  ['request_timeout', '请求超时，请检查网络连接后重试。'],
  ['network_error', '网络连接失败，请检查服务是否在线后重试。'],
  ['body_too_large', '提交的内容过大，请缩减后重试。'],
  ['request_failed', '请求失败，请稍后重试。'],
  ['commit_outcome_unknown', '无法确认保存结果，请重新加载并核对当前状态。'],
  ['candidate_stale', '待提交的配置已过期，请重新生成后再提交。'],
  ['configuration_recovery_required', '配置需要恢复。请完成恢复后再试。']
])

const networkErrorPattern =
  /\b(?:failed to fetch|networkerror|load failed|fetch failed|econnrefused|err_network|err_internet_disconnected|network request failed)\b/i
const timeoutErrorPattern =
  /\b(?:aborterror|timeouterror|timed?\s*out|request timeout|the operation was aborted|the user aborted a request)\b/i
const rawCodePattern = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
const rawStackOrTypeErrorPattern = /^(?:(?:Type|Syntax|Reference|Range|URI|Eval)Error:|[\s\S]*\n\s+at\s+)/
const httpStatusPattern = /^(?:HTTP\s*)?([45]\d{2})(?:\s+[A-Za-z][A-Za-z\s-]*)?$/

export function errorText(error: unknown) {
  const name = error instanceof Error ? error.name : ''
  const message = (error instanceof Error ? error.message : String(error ?? '')).trim()
  if (useUiPreferences().locale.value === 'en-US') {
    if (name === 'AbortError' || name === 'TimeoutError' || timeoutErrorPattern.test(message)) {
      return 'The request timed out. Check the connection and try again.'
    }
    if (networkErrorPattern.test(message)) return 'Could not connect to the service. Check your connection and try again.'
    const status = httpStatusPattern.exec(message)?.[1]
    if (status) return translatePublicMessage('en-US', { code: 'status', params: { status } })
    const alternateCodes: Record<string, string> = {
      permission_denied: 'forbidden', session_expired: 'unauthorized', version_conflict: 'conflict',
      service_unavailable: 'unavailable', forbidden_text: 'validation_error',
    }
    return translatePublicMessage('en-US', { code: Object.hasOwn(alternateCodes, message) ? alternateCodes[message]! : message })
  }
  if (!message) {
    if (name === 'AbortError' || name === 'TimeoutError') return '请求超时，请检查网络连接后重试。'
    return '操作未完成，请稍后重试。'
  }
  const mapped = apiErrorMessages.get(message)
  if (mapped) return mapped
  if (name === 'AbortError' || name === 'TimeoutError' || timeoutErrorPattern.test(message)) {
    return '请求超时，请检查网络连接后重试。'
  }
  if (networkErrorPattern.test(message)) {
    return '网络连接失败，请检查服务是否在线后重试。'
  }
  const httpMatch = httpStatusPattern.exec(message)
  if (httpMatch) {
    return `请求未完成（状态码 ${httpMatch[1]}），请稍后重试。`
  }
  if (rawCodePattern.test(message)) {
    return '操作未完成，请刷新状态或稍后重试。'
  }
  if (rawStackOrTypeErrorPattern.test(message)) {
    return '操作遇到异常，请刷新页面或稍后重试。'
  }
  return message
}
export function count(value: number | undefined) {
  return (value ?? 0).toLocaleString('zh-CN')
}

/** Each module owns its request and polling lifecycle; refresh never touches local drafts. */
export function useOpsResource<T>(fetcher: (signal: AbortSignal) => Promise<T>, intervalMs = 0) {
  const data = shallowRef<T | null>(null)
  const loading = ref(false)
  const failure = shallowRef<unknown>()
  const error = computed(() => failure.value === undefined ? '' : errorText(failure.value))
  const updatedAt = ref('')
  let mounted = false
  let active = true
  let controller: AbortController | null = null
  let interval: ReturnType<typeof setInterval> | undefined
  let sequence = 0
  async function refresh() {
    if (!mounted || !active || document.hidden || loading.value) return
    const ticket = ++sequence
    controller = new AbortController()
    loading.value = true
    try {
      const result = await fetcher(controller.signal)
      if (!mounted || !active || ticket !== sequence) return
      data.value = result
      failure.value = undefined
      updatedAt.value = new Date().toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit'
      })
    } catch (cause) {
      if (mounted && active && ticket === sequence && !controller?.signal.aborted)
        failure.value = cause ?? null
    } finally {
      if (mounted && active && ticket === sequence) loading.value = false
    }
  }
  function cancel() {
    ++sequence
    controller?.abort()
    loading.value = false
  }
  function visibility() {
    if (document.hidden) cancel()
    else void refresh()
  }
  onMounted(() => {
    mounted = true
    void refresh()
    document.addEventListener('visibilitychange', visibility)
    if (intervalMs)
      interval = setInterval(() => {
        if (!document.hidden) void refresh()
      }, intervalMs)
  })
  onActivated(() => {
    active = true
    if (mounted) void refresh()
  })
  onDeactivated(() => {
    active = false
    cancel()
  })
  onUnmounted(() => {
    mounted = false
    cancel()
    clearInterval(interval)
    document.removeEventListener('visibilitychange', visibility)
  })
  function reset() {
    cancel()
    data.value = null
    failure.value = undefined
    updatedAt.value = ''
    void refresh()
  }
  return { data, loading, error, updatedAt, refresh, reset }
}

export function useAccountActions(
  afterAction: () => Promise<unknown>,
  accounts: () => Account[] = () => []
) {
  const dialog = useDialog()
  const busy = ref(false)
  const results = ref<AccountResult[]>([])
  const error = ref('')
  let active = true
  const refreshTimers = new Set<ReturnType<typeof setTimeout>>()
  onUnmounted(() => {
    active = false
    refreshTimers.forEach(clearTimeout)
    refreshTimers.clear()
  })
  const hasFailures = computed(() => results.value.some((result) => !result.ok))
  function confirmAction(containers: string[], action: 'start' | 'stop' | 'restart') {
    if (busy.value) return
    if (!containers.length) {
      error.value = '没有符合条件的机器人。'
      return
    }
    if (containers.length > 10) {
      error.value = '一次最多操作 10 个机器人，请缩小选择范围。'
      return
    }
    const label = { start: '启动', stop: '停止', restart: '重启' }[action]
    dialog.warning({
      title: `确认${label} ${containers.length} 个机器人`,
      content: `${containers.map((container) => containerLabel(container, accounts())).join('、')}。${action === 'stop' ? '停止后将暂停这些账号的消息服务，并停止对应出口服务。' : action === 'restart' ? '操作期间消息服务会短暂中断，部分账号可能需要重新扫码。' : '启动后请关注登录状态，需要时扫码登录。'}`,
      positiveText: `确认${label}`,
      negativeText: '取消',
      onPositiveClick: async () => {
        if (!active || busy.value) return
        busy.value = true
        error.value = ''
        results.value = []
        try {
          const result = await api<{ results: AccountResult[] }>('/api/accounts/action', {
            method: 'POST',
            body: JSON.stringify({ containers, action })
          })
          if (!active) return
          results.value = result.results || []
          await afterAction()
          if (action === 'start')
            for (const delay of [4000, 10000]) {
              const timer = setTimeout(() => {
                refreshTimers.delete(timer)
                if (active) void afterAction()
              }, delay)
              refreshTimers.add(timer)
            }
        } catch (cause) {
          if (active) error.value = errorText(cause)
        } finally {
          if (active) busy.value = false
        }
      }
    })
  }
  return { busy, results, error, hasFailures, confirmAction }
}
