import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleContext } from '../../../packages/core/contracts/agentConsole.js'
import { createProviderProbe } from '../modules/models/application/aiProviderProbe.js'
import { createAgentSearchTool, observedSearchFailure } from '../modules/tools/infrastructure/agentWebTools.js'
import { modelSlots, type ConsoleModelSlot, type ConsoleModelView } from './standaloneModelSlots.js'

const TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 512 * 1024

async function responseText(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  try {
    if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('probe_response_limit')
    const decoder = new TextDecoder()
    let bytes = 0, text = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('probe_response_limit')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export function createStandaloneAgentConsoleProviderProbe(env: NodeJS.ProcessEnv, executionSignal: AbortSignal) {
  let pending = false
  return async (model: ConsoleModelView, name: string, context: AgentConsoleContext, ensure: () => void, storedKey?: string, slot: ConsoleModelSlot = 'model') => {
    ensure()
    if (pending) throw new AgentConsoleError('conflict')
    const key = model.apiKeyConfigured ? (model.keyStored ? storedKey : env[model.apiKeyEnv]?.trim()) : undefined
    if (!key) return { results: [{ name, ok: false, ms: 0, message: {code:'not_configured',params:{},retryable:false}, detail: '该渠道的服务器凭据尚未配置' }] }
    const deadline = AbortSignal.timeout(TIMEOUT_MS)
    const signal = AbortSignal.any([context.signal, executionSignal, deadline])
    const { probeProvider } = createProviderProbe(async (url, request) => {
      ensure()
      const response = await fetch(url, { ...request, signal, redirect: 'error' })
      return { status: response.status, ok: response.ok, text: () => responseText(response) }
    })
    pending = true
    try {
      const { kind, protocol } = modelSlots[slot]
      if (kind === 'search') {
        const started = Date.now()
        const search = createAgentSearchTool({ name, baseUrl: model.baseUrl, apiKey: key, webSearch: model.webSearch ?? 'auto' })
        const result = await search.execute({ query: '请检索 Node.js 官方网站，仅返回官网链接。' }, {
          signal, isCurrent: () => !signal.aborted, async ensureCurrent() { ensure() },
        })
        ensure()
        const failure = observedSearchFailure(result)
        const ok = result.status === 'succeeded'
        const detail = ok ? '搜索服务已返回结果' : deadline.aborted ? '搜索请求超时' :
          failure?.code === 'search_balance_insufficient' ? '搜索渠道余额不足或资源包不可用，请充值或更换可用渠道' :
            failure?.httpStatus && failure.httpStatus >= 400 ? 'HTTP ' + failure.httpStatus : '搜索服务未返回有效结果'
        return { results: [{ name, ok, ms: Date.now() - started, detail, message:{code:ok?'probe_ok':'probe_failed',params:{},retryable:!ok} }] }
      }
      const outcome = await probeProvider({ apiUrl: model.baseUrl, model: name, name, apiKey: key }, protocol === 'openai' ? 'chat' : protocol, { timeoutMs: TIMEOUT_MS })
      ensure()
      const status = outcome.detail.match(/^HTTP [1-5]\d\d/u)?.[0]
      const detail = outcome.ok ? '模型已响应' : deadline.aborted ? '模型请求超时' : status || '模型未返回有效响应'
      return { results: [{ name, ok: outcome.ok, ms: outcome.ms, message:{code:outcome.ok?'probe_ok':'probe_failed',params:{},retryable:!outcome.ok}, detail }] }
    } finally {
      pending = false
    }
  }
}
